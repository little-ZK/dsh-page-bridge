// DSH Page Bridge — MV3 service worker：保持到本地桥的 WebSocket，执行打开/抓取/只读动作。
const DEFAULT_WS = 'ws://127.0.0.1:8765/extension';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let ws = null;
let reconnectTimer = null;
let backoff = 1000;
let updateWaiter = null; // { id, resolve }
const pendingConfirms = new Map(); // id -> { resolve, title, detail, allowLabel, denyLabel, windowId }

// ─────────────────────────── config / connection ───────────────────────────

async function getCfg() {
  return chrome.storage.local.get({ token: '', wsUrl: DEFAULT_WS });
}

function setBadge(text) {
  try { chrome.action.setBadgeText({ text }); } catch {}
}

async function connect() {
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;
  const cfg = await getCfg();
  if (!cfg.token) { setBadge('?'); return; }
  const base = String(cfg.wsUrl || DEFAULT_WS).trim();
  const url = base + (base.includes('?') ? '&' : '?') + 'token=' + encodeURIComponent(cfg.token);
  try {
    ws = new WebSocket(url);
  } catch {
    scheduleReconnect();
    return;
  }
  ws.onopen = () => { backoff = 1000; setBadge(''); };
  ws.onmessage = (ev) => {
    let msg;
    try { msg = JSON.parse(ev.data); } catch { return; }
    if (msg && msg.type === 'request') runRequest(msg.requestId, msg.action, msg.payload || {});
    else if (msg && msg.type === 'requests') storeRequests(msg.requests || []);
    else if (msg && msg.type === 'update_result') {
      if (updateWaiter && updateWaiter.id === msg.requestId) {
        const w = updateWaiter;
        updateWaiter = null;
        w.resolve(msg);
      }
    }
  };
  ws.onclose = () => { ws = null; setBadge('!'); scheduleReconnect(); };
  ws.onerror = () => { try { if (ws) ws.close(); } catch {} };
}

function scheduleReconnect() {
  if (reconnectTimer) return;
  reconnectTimer = setTimeout(() => { reconnectTimer = null; connect(); }, backoff);
  backoff = Math.min(backoff * 2, 15000);
}

function sendResult(requestId, ok, data, error) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({ type: 'result', requestId, ok, data, error }));
  }
}

async function storeRequests(list) {
  await chrome.storage.local.set({ requests: list });
  const pending = list.filter((r) => r && r.status === 'pending').length;
  try { chrome.action.setBadgeText({ text: pending ? String(pending) : '' }); } catch {}
}

// ─────────────────────────── tabs / content ───────────────────────────

async function getActiveTab() {
  let [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (!tab) [tab] = await chrome.tabs.query({ active: true });
  return tab || null;
}

async function waitTabComplete(tabId, timeoutMs = 25000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    let tab;
    try { tab = await chrome.tabs.get(tabId); } catch { throw new Error('标签页已关闭'); }
    if (tab.status === 'complete') { await sleep(500); return tab; }
    await sleep(400);
  }
  throw new Error('页面加载超时');
}

async function ensureContent(tabId) {
  try {
    await chrome.scripting.executeScript({ target: { tabId }, files: ['content.js'] });
  } catch (e) {
    throw new Error('无法注入页面（可能是浏览器内置页、扩展页或受限页）：' + String(e && e.message || e));
  }
}

async function sendToTab(tabId, msg) {
  try {
    const r = await chrome.tabs.sendMessage(tabId, msg);
    if (r && typeof r === 'object') return r;
  } catch {}
  await ensureContent(tabId);
  return chrome.tabs.sendMessage(tabId, msg);
}

async function extractTab(tabId) {
  await waitTabComplete(tabId);
  await ensureContent(tabId);
  const r = await chrome.tabs.sendMessage(tabId, { __dsh: true, op: 'extract' });
  if (!r || !r.ok) throw new Error((r && r.error) || '页面提取失败');
  return r.snapshot;
}

// ─────────────────────────── confirmation popup ───────────────────────────

function askConfirm({ title, detail, allowLabel = '允许一次', denyLabel = '拒绝' }) {
  return new Promise((resolve) => {
    const id = crypto.randomUUID();
    const entry = { resolve, title, detail, allowLabel, denyLabel, windowId: null };
    pendingConfirms.set(id, entry);
    chrome.windows.create({
      url: chrome.runtime.getURL('confirm.html') + '?id=' + encodeURIComponent(id),
      type: 'popup', width: 470, height: 330, focused: true,
    }).then((w) => { entry.windowId = w.id; }).catch(() => { pendingConfirms.delete(id); resolve(false); });
    setTimeout(() => {
      if (pendingConfirms.has(id)) { pendingConfirms.delete(id); resolve(false); }
    }, 120000);
  });
}

chrome.windows.onRemoved.addListener((winId) => {
  for (const [id, e] of pendingConfirms) {
    if (e.windowId === winId) { pendingConfirms.delete(id); e.resolve(false); }
  }
});

// ─────────────────────────── bridge requests ───────────────────────────

async function runRequest(requestId, action, payload) {
  try {
    let data;
    if (action === 'open') data = await handleOpen(payload);
    else if (action === 'act') data = await handleAct(payload);
    else if (action === 'capture') data = await handleCapture(payload);
    else throw new Error('未知指令：' + action);
    sendResult(requestId, true, data);
  } catch (e) {
    sendResult(requestId, false, null, String(e && e.message || e));
  }
}

async function handleCapture(payload) {
  let tab = null;
  if (payload && payload.tabId != null) { try { tab = await chrome.tabs.get(payload.tabId); } catch {} }
  if (!tab) tab = await getActiveTab();
  if (!tab || tab.id == null) throw new Error('没有活动标签页');
  const page = await extractTab(tab.id);
  return { tabId: tab.id, snapshot: page };
}

async function handleOpen(payload) {
  const urls = (payload.urls || []).slice(0, Number(payload.maxTabs) || 3);
  const allowed = payload.allowedOrigins || [payload.origin].filter(Boolean);
  const pages = [];
  for (const url of urls) {
    let origin = '';
    try { origin = new URL(url).origin; } catch { pages.push({ url, error: '无效链接' }); continue; }
    if (!allowed.includes(origin)) {
      const allow = await askConfirm({
        title: '跨域访问确认',
        detail: 'DSH 请求打开另一个站点的页面：\n' + url + '\n\n当前任务允许的站点：' + (allowed.join(', ') || '-'),
        allowLabel: '允许打开', denyLabel: '拒绝',
      });
      if (!allow) { pages.push({ url, error: '用户拒绝跨域访问' }); continue; }
    }
    try {
      const tab = await chrome.tabs.create({ url, active: false });
      const page = await extractTab(tab.id);
      pages.push({ tabId: tab.id, snapshot: page });
    } catch (e) {
      pages.push({ url, error: String(e && e.message || e) });
    }
  }
  return { pages };
}

async function handleAct(payload) {
  const { tabId, action, i, dir } = payload;
  let tab = null;
  if (tabId != null) { try { tab = await chrome.tabs.get(tabId); } catch {} }
  if (!tab) tab = await getActiveTab();
  if (!tab || tab.id == null) throw new Error('没有可用标签页：请先打开页面');
  const id = tab.id;

  await ensureContent(id);
  const pre = await chrome.tabs.sendMessage(id, { __dsh: true, op: 'act', cmd: { action, i, dir, preflight: true } });
  if (!pre || !pre.ok) throw new Error((pre && pre.error) || '操作预检失败');
  const d = pre.detail || {};

  if (d.needConfirm) {
    const cross = !!d.crossOrigin;
    const allow = await askConfirm({
      title: cross ? '跨域跳转确认' : '写操作确认',
      detail: cross
        ? 'DSH 请求点击跨域链接：\n' + (d.href || d.text || '(无文字)') + '\n\n页面内容仍按只读处理，仅本次允许跳转。'
        : 'DSH 请求执行可能修改网站数据的操作：\n' + (d.text || d.href || '(无文字)') + '\n\n仅本次允许。',
      allowLabel: '允许一次', denyLabel: '拒绝',
    });
    if (!allow) return { ok: false, denied: true, error: '用户拒绝了该操作（' + (d.reason || '需确认') + '）' };
  }

  const res = await chrome.tabs.sendMessage(id, { __dsh: true, op: 'act', cmd: { action, i, dir, force: true } });
  if (!res || !res.ok) throw new Error((res && res.error) || '操作失败');
  if (res.navigated) {
    const snap = await extractTab(id);
    return { ok: true, tabId: id, navigated: true, snapshot: snap };
  }
  return { ok: true, tabId: id, navigated: false, snapshot: res.snapshot };
}

// ─────────────────────────── popup / confirm messages ───────────────────────────

async function captureHandoff() {
  const tab = await getActiveTab();
  if (!tab || tab.id == null) throw new Error('没有活动标签页');
  if (!/^https?:/i.test(tab.url || '')) throw new Error('当前页不是 http/https 页面');
  const page = await extractTab(tab.id);
  if (!ws || ws.readyState !== WebSocket.OPEN) throw new Error('扩展尚未连接 DSH：请确认已填入 token 并点了「保存并连接」');
  ws.send(JSON.stringify({ type: 'snapshot', handoff: true, tabId: tab.id, page }));
  const summary = {
    url: page.url, title: page.title, chars: page.textLength,
    links: page.links.length, tables: page.tables.length, at: page.capturedAt,
  };
  await chrome.storage.local.set({ lastSummary: summary });
  return { ok: true, summary };
}

async function fulfillRequest(requestId) {
  const tab = await getActiveTab();
  if (!tab || tab.id == null) throw new Error('没有活动标签页');
  if (!/^https?:/i.test(tab.url || '')) throw new Error('当前页不是 http/https 页面');
  const page = await extractTab(tab.id);
  if (!ws || ws.readyState !== WebSocket.OPEN) throw new Error('扩展尚未连接 DSH：请确认已连接');
  ws.send(JSON.stringify({ type: 'fulfill', requestId, tabId: tab.id, page }));
  const summary = {
    url: page.url, title: page.title, chars: page.textLength,
    links: page.links.length, tables: page.tables.length, at: page.capturedAt,
  };
  await chrome.storage.local.set({ lastSummary: summary });
  return { ok: true, summary };
}

async function statusPayload() {
  const cfg = await getCfg();
  const { lastSummary } = await chrome.storage.local.get({ lastSummary: null });
  return {
    ok: true,
    connected: !!(ws && ws.readyState === WebSocket.OPEN),
    tokenSet: !!cfg.token,
    wsUrl: cfg.wsUrl || DEFAULT_WS,
    lastSummary,
  };
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || !msg.kind) return;
  (async () => {
    switch (msg.kind) {
      case 'capture_handoff': return captureHandoff();
      case 'fulfill_request': return fulfillRequest(msg.requestId);
      case 'update': {
        if (!ws || ws.readyState !== WebSocket.OPEN) {
          return { ok: false, error: '未连接 DSH 桥接：请先启动 DSH 并点「重新连接」' };
        }
        const id = crypto.randomUUID();
        const result = await new Promise((resolve) => {
          updateWaiter = { id, resolve };
          try { ws.send(JSON.stringify({ type: 'update', requestId: id })); }
          catch (e) { updateWaiter = null; resolve({ ok: false, error: String(e && e.message || e) }); return; }
          setTimeout(() => {
            if (updateWaiter && updateWaiter.id === id) {
              updateWaiter = null;
              resolve({ ok: false, error: '等待更新超时（60 秒）' });
            }
          }, 60000);
        });
        return result;
      }
      case 'requests': {
        const { requests } = await chrome.storage.local.get({ requests: [] });
        return { ok: true, requests };
      }
      case 'status': return statusPayload();
      case 'save_config': {
        const cur = await getCfg();
        const token = String(msg.token || '').trim() || cur.token;
        await chrome.storage.local.set({ token, wsUrl: String(msg.wsUrl || DEFAULT_WS).trim() });
        try { if (ws) ws.close(); } catch {}
        ws = null;
        if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
        backoff = 1000;
        await connect();
        return { ok: true };
      }
      case 'reconnect': { try { if (ws) ws.close(); } catch {} ws = null; await connect(); return { ok: true }; }
      case 'confirm_detail': {
        const e = pendingConfirms.get(msg.id);
        if (!e) return { ok: false, error: '请求已过期' };
        return { ok: true, title: e.title, detail: e.detail, allowLabel: e.allowLabel, denyLabel: e.denyLabel };
      }
      case 'confirm_answer': {
        const e = pendingConfirms.get(msg.id);
        if (!e) return { ok: false, error: '请求已过期' };
        pendingConfirms.delete(msg.id);
        e.resolve(!!msg.allow);
        if (e.windowId != null) chrome.windows.remove(e.windowId).catch(() => {});
        return { ok: true };
      }
      default: return { ok: false, error: 'unknown message' };
    }
  })().then(sendResponse).catch((e) => sendResponse({ ok: false, error: String(e && e.message || e) }));
  return true;
});

// ─────────────────────────── lifecycle ───────────────────────────

chrome.runtime.onInstalled.addListener(() => {
  chrome.alarms.create('keepalive', { periodInMinutes: 0.5 });
  connect();
});
chrome.runtime.onStartup.addListener(() => {
  chrome.alarms.create('keepalive', { periodInMinutes: 0.5 });
  connect();
});
chrome.alarms.onAlarm.addListener((a) => { if (a.name === 'keepalive') connect(); });
connect();
