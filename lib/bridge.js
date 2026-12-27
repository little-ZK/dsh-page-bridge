// DSH Page Bridge —— 桥接服务：本地 HTTP + WebSocket，任务管理，快照存储。
// 监听 127.0.0.1；HTTP 用 x-dsh-token 校验，WS 用 ?token= 校验。
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID, randomBytes, timingSafeEqual } from 'node:crypto';
import { attachWebSocket } from './ws.js';
import { selfUpdate } from './updater.js';

export const VERSION = '0.1.0';
const HOST = '127.0.0.1';
const DEFAULT_MAX_PAGES = 30;
const DEFAULT_MAX_TABS = 3;
const MAX_BODY = 16 * 1024 * 1024;

function normUrl(u) {
  try {
    const x = new URL(u);
    x.hash = '';
    return x.toString();
  } catch { return String(u || ''); }
}

function originOf(u) {
  try { return new URL(u).origin; } catch { return ''; }
}

export class PageBridge {
  constructor({ port = 8765, dataDir, rootDir }) {
    this.port = Number(port) || 8765;
    this.dataDir = dataDir;
    this.rootDir = rootDir || path.join(dataDir || '.', '..');
    this.server = null;
    this.token = '';
    this.clients = new Set();
    this.latest = null;
    this.pendingStart = null;
    this.tasks = new Map();
    this.waiters = new Map();
    this.infoRequests = new Map();
    this.started = false;
  }

  // ---------- lifecycle ----------

  async start() {
    if (this.started) return this;
    fs.mkdirSync(this.dataDir, { recursive: true });
    fs.mkdirSync(path.join(this.dataDir, 'tasks'), { recursive: true });
    this.token = this._loadToken();

    const server = http.createServer((req, res) => this._onRequest(req, res));
    this.server = server;
    attachWebSocket(server, {
      path: '/extension',
      verify: (req, url) => this._checkToken(url.searchParams.get('token') || ''),
      onConnection: (conn) => this._onClient(conn),
    });

    await new Promise((resolve, reject) => {
      server.once('error', (err) => {
        if (err && err.code === 'EADDRINUSE') {
          reject(new Error(`端口 ${this.port} 已被占用：请关掉占用该端口的程序，或在插件配置里换一个 port。`));
        } else reject(err);
      });
      server.listen(this.port, HOST, () => resolve());
    });
    this.started = true;
    return this;
  }

  async stop() {
    for (const c of this.clients) { try { c.close(); } catch {} }
    this.clients.clear();
    for (const [, w] of this.waiters) { try { w.reject(new Error('桥接服务已停止')); } catch {} }
    this.waiters.clear();
    if (this.server) {
      await new Promise((r) => { try { this.server.close(() => r()); } catch { r(); } });
    }
    this.server = null;
    this.started = false;
  }

  _loadToken() {
    const file = path.join(this.dataDir, 'token.txt');
    try {
      const t = fs.readFileSync(file, 'utf8').trim();
      if (t.length >= 16) return t;
    } catch {}
    const t = randomBytes(18).toString('hex');
    fs.writeFileSync(file, t, 'utf8');
    return t;
  }

  _checkToken(candidate) {
    const a = Buffer.from(String(candidate || ''), 'utf8');
    const b = Buffer.from(this.token, 'utf8');
    if (a.length !== b.length) return false;
    try { return timingSafeEqual(a, b); } catch { return false; }
  }

  // ---------- HTTP ----------

  _onRequest(req, res) {
    const send = (code, obj) => {
      const body = JSON.stringify(obj);
      res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(body);
    };
    try {
      const url = new URL(req.url, `http://${HOST}:${this.port}`);
      if (req.method === 'GET' && url.pathname === '/health') {
        return send(200, { ok: true, name: 'dsh-page-bridge', version: VERSION, ...this.getStatus() });
      }
      if (req.method === 'GET' && url.pathname === '/pages/latest') {
        if (!this._checkToken(req.headers['x-dsh-token'])) return send(401, { ok: false, error: 'invalid token' });
        return send(200, { ok: true, page: this.latest });
      }
      if (req.method === 'POST' && url.pathname === '/page/context') {
        if (!this._checkToken(req.headers['x-dsh-token'])) return send(401, { ok: false, error: 'invalid token' });
        let size = 0;
        const chunks = [];
        req.on('data', (c) => {
          size += c.length;
          if (size > MAX_BODY) { try { req.destroy(); } catch {} return; }
          chunks.push(c);
        });
        req.on('end', () => {
          try {
            const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
            const page = body.page || body;
            const snap = this._ingest(page, { handoff: body.handoff !== false, tabId: body.tabId });
            return send(200, { ok: true, url: snap.url, title: snap.title });
          } catch (e) {
            return send(400, { ok: false, error: String(e.message || e) });
          }
        });
        return;
      }
      return send(404, { ok: false, error: 'not found' });
    } catch (e) {
      try { send(500, { ok: false, error: String(e.message || e) }); } catch {}
    }
  }

  // ---------- WS ----------

  _onClient(conn) {
    this.clients.add(conn);
    conn.on('message', (text) => this._onClientMessage(conn, text));
    conn.on('close', () => { this.clients.delete(conn); });
    conn.send({ type: 'hello', name: 'dsh-page-bridge', version: VERSION });
    conn.send({ type: 'requests', requests: this._publicRequests() });
  }

  _onClientMessage(conn, text) {
    let msg;
    try { msg = JSON.parse(text); } catch { return; }
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'pong' || msg.type === 'ping') return;
    if (msg.type === 'snapshot') {
      try {
        const snap = this._ingest(msg.page, { handoff: !!msg.handoff, tabId: msg.tabId, requestId: msg.requestId });
        conn.send({ type: 'ack', requestId: msg.requestId || null, ok: true, url: snap.url });
      } catch (e) {
        conn.send({ type: 'ack', requestId: msg.requestId || null, ok: false, error: String(e.message || e) });
      }
      return;
    }
    if (msg.type === 'fulfill') {
      try {
        const r = this.fulfillInfoRequest(msg.requestId, msg.page, msg.tabId);
        conn.send({ type: 'ack', requestId: msg.requestId, ok: true, status: r.status });
      } catch (e) {
        conn.send({ type: 'ack', requestId: msg.requestId, ok: false, error: String(e.message || e) });
      }
      return;
    }
    if (msg.type === 'update') {
      const requestId = msg.requestId || null;
      (async () => {
        try {
          const r = await selfUpdate({ rootDir: this.rootDir, force: !!msg.force });
          conn.send({ type: 'update_result', requestId, ok: true, ...r });
        } catch (e) {
          conn.send({ type: 'update_result', requestId, ok: false, error: String(e.message || e) });
        }
      })();
      return;
    }
    if (msg.type === 'result') {
      const w = this.waiters.get(msg.requestId);
      if (!w) return;
      this.waiters.delete(msg.requestId);
      clearTimeout(w.timer);
      if (msg.ok) w.resolve(msg.data || {});
      else w.reject(new Error(msg.error || '扩展返回失败'));
    }
  }

  // ---------- ingest ----------

  _normalizePage(raw, tabId) {
    const url = String(raw?.url || '').trim();
    if (!/^https?:\/\//i.test(url)) throw new Error('页面 URL 无效（仅支持 http/https）');
    const links = Array.isArray(raw.links)
      ? raw.links.filter((l) => l && /^https?:\/\//i.test(String(l.href || ''))).slice(0, 400).map((l) => ({
          i: Number.isFinite(l.i) ? l.i : null,
          text: String(l.text || '').slice(0, 160),
          href: String(l.href),
        }))
      : [];
    const controls = Array.isArray(raw.controls)
      ? raw.controls.slice(0, 300).map((c) => ({
          i: Number.isFinite(c.i) ? c.i : null,
          tag: String(c.tag || ''),
          type: String(c.type || ''),
          text: String(c.text || '').slice(0, 120),
          name: String(c.name || ''),
          role: String(c.role || 'other'),
        }))
      : [];
    const tables = Array.isArray(raw.tables)
      ? raw.tables.slice(0, 20).map((t, idx) => ({
          i: Number.isFinite(t.i) ? t.i : idx,
          headers: Array.isArray(t.headers) ? t.headers.slice(0, 40).map((x) => String(x).slice(0, 120)) : [],
          rows: Array.isArray(t.rows)
            ? t.rows.slice(0, 200).map((r) => (Array.isArray(r) ? r.slice(0, 40).map((x) => String(x).slice(0, 300)) : []))
            : [],
        }))
      : [];
    return {
      url,
      title: String(raw.title || '').slice(0, 300),
      text: String(raw.text || '').slice(0, 200000),
      textLength: Number(raw.textLength) || String(raw.text || '').length,
      links,
      controls,
      tables,
      scroll: raw.scroll && typeof raw.scroll === 'object' ? raw.scroll : null,
      capturedAt: raw.capturedAt || new Date().toISOString(),
      tabId: tabId ?? raw.tabId ?? null,
    };
  }

  _ingest(raw, { handoff = false, tabId = null, requestId = null } = {}) {
    const snap = this._normalizePage(raw, tabId ?? raw?.tabId ?? null);
    this.latest = snap;
    if (handoff) this.pendingStart = { snapshot: snap, at: Date.now() };
    const w = requestId ? this.waiters.get(requestId) : null;
    if (w) {
      this.waiters.delete(requestId);
      clearTimeout(w.timer);
      w.resolve({ snapshot: snap });
    }
    return snap;
  }

  // ---------- extension RPC ----------

  requestExtension(action, payload, timeoutMs = 90000) {
    if (this.clients.size === 0) {
      throw new Error('浏览器扩展未连接：请确认扩展已加载、已填入 token 并点「保存并连接」，且当前页已打开。');
    }
    const conn = this.clients.values().next().value;
    const requestId = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters.delete(requestId);
        reject(new Error(`等待浏览器扩展响应超时（${Math.round(timeoutMs / 1000)}s）：${action}`));
      }, timeoutMs);
      this.waiters.set(requestId, { resolve, reject, timer });
      try {
        conn.send({ type: 'request', requestId, action, payload });
      } catch (e) {
        this.waiters.delete(requestId);
        clearTimeout(timer);
        reject(new Error('发送指令到扩展失败：' + String(e.message || e)));
      }
    });
  }

  // ---------- info requests（推送到扩展弹窗的“信息需求”） ----------

  _publicRequest(r) {
    return {
      id: r.id,
      title: r.title,
      detail: r.detail,
      want: r.want,
      site: r.site,
      createdAt: r.createdAt,
      status: r.status,
      fulfilledAt: r.fulfilledAt,
      snapshotUrl: r.snapshot ? r.snapshot.url : null,
      snapshotTitle: r.snapshot ? r.snapshot.title : null,
    };
  }

  _publicRequests() {
    return [...this.infoRequests.values()].slice(-20).map((r) => this._publicRequest(r));
  }

  _broadcastRequests() {
    const msg = { type: 'requests', requests: this._publicRequests() };
    for (const c of this.clients) { try { c.send(msg); } catch {} }
  }

  createInfoRequest({ title, detail, want, site } = {}) {
    const t = String(title || '').trim();
    if (!t) throw new Error('title 不能为空：需要一句话说明要用户提供什么信息');
    const r = {
      id: 'req_' + randomUUID().slice(0, 8),
      title: t.slice(0, 200),
      detail: String(detail || '').slice(0, 600),
      want: String(want || '').slice(0, 300),
      site: String(site || '').slice(0, 200),
      createdAt: new Date().toISOString(),
      status: 'pending',
      fulfilledAt: null,
      snapshot: null,
    };
    this.infoRequests.set(r.id, r);
    this._broadcastRequests();
    return r;
  }

  listInfoRequests() { return [...this.infoRequests.values()]; }

  getInfoRequest(id) {
    const r = this.infoRequests.get(String(id || ''));
    if (!r) throw new Error(`信息需求不存在：${id}`);
    return r;
  }

  fulfillInfoRequest(id, page, tabId) {
    const r = this.getInfoRequest(id);
    const snap = this._normalizePage(page, tabId);
    r.snapshot = snap;
    r.status = 'fulfilled';
    r.fulfilledAt = new Date().toISOString();
    this.latest = snap;
    this._broadcastRequests();
    return r;
  }

  cancelInfoRequest(id) {
    const r = this.getInfoRequest(id);
    r.status = 'cancelled';
    this._broadcastRequests();
    return r;
  }

  // ---------- public status ----------

  getStatus() {
    const active = [...this.tasks.values()].filter((t) => t.status === 'active');
    const pendingRequests = [...this.infoRequests.values()].filter((r) => r.status === 'pending');
    return {
      pendingRequests: pendingRequests.map((r) => ({ id: r.id, title: r.title, want: r.want, site: r.site })),
      infoRequestCount: this.infoRequests.size,
      extensionConnected: this.clients.size > 0,
      tokenFile: path.join(this.dataDir, 'token.txt'),
      wsUrl: `ws://${HOST}:${this.port}/extension`,
      httpUrl: `http://${HOST}:${this.port}`,
      pendingStart: this.pendingStart
        ? { url: this.pendingStart.snapshot.url, title: this.pendingStart.snapshot.title, ageMs: Date.now() - this.pendingStart.at }
        : null,
      latest: this.latest ? { url: this.latest.url, title: this.latest.title, capturedAt: this.latest.capturedAt } : null,
      activeTasks: active.map((t) => ({ id: t.id, goal: t.goal, pages: t.pages.length })),
      taskCount: this.tasks.size,
    };
  }

  getLatest() { return this.latest; }

  // ---------- tasks ----------

  _task(taskId) {
    const t = this.tasks.get(taskId);
    if (!t) throw new Error(`任务不存在：${taskId}`);
    return t;
  }

  startTask({ goal, maxPages } = {}) {
    if (!this.pendingStart) {
      throw new Error('还没有收到起点页面：请让用户在目标网页上点扩展图标 →「抓取当前页面并交给 DSH」。');
    }
    const snap = this.pendingStart.snapshot;
    const task = {
      id: 'task_' + randomUUID().slice(0, 8),
      goal: String(goal || '').slice(0, 500),
      origin: originOf(snap.url),
      allowedOrigins: [originOf(snap.url)],
      createdAt: new Date().toISOString(),
      status: 'active',
      maxPages: Math.min(Math.max(Number(maxPages) || DEFAULT_MAX_PAGES, 1), 60),
      maxTabs: DEFAULT_MAX_TABS,
      pages: [],
      lastTabId: snap.tabId ?? null,
    };
    const page = this._upsertPage(task, snap, snap.tabId);
    this.pendingStart = null;
    this.tasks.set(task.id, task);
    return { task, startPage: page };
  }

  _upsertPage(task, snap, tabId) {
    const key = normUrl(snap.url);
    const existing = task.pages.find((p) => p.key === key);
    if (existing) {
      Object.assign(existing, { ...snap, key, tabId: tabId ?? existing.tabId ?? null });
      return existing;
    }
    if (task.pages.length >= task.maxPages) {
      throw new Error(`超出页数预算：本任务最多 ${task.maxPages} 页`);
    }
    const page = { ...snap, key, index: task.pages.length, tabId: tabId ?? snap.tabId ?? null };
    task.pages.push(page);
    if (page.tabId != null) task.lastTabId = page.tabId;
    return page;
  }

  async openUrls(taskId, urls) {
    const task = this._task(taskId);
    if (task.status !== 'active') throw new Error(`任务状态为 ${task.status}，不能继续打开页面`);
    const list = (Array.isArray(urls) ? urls : []).map((u) => String(u).trim()).filter((u) => /^https?:\/\//i.test(u));
    if (list.length === 0) throw new Error('urls 不能为空，需为 http/https 链接');
    const want = list.slice(0, task.maxTabs);
    if (task.pages.length + want.length > task.maxPages) {
      throw new Error(`超出页数预算：本任务最多 ${task.maxPages} 页，当前已有 ${task.pages.length} 页`);
    }
    const data = await this.requestExtension('open', {
      urls: want,
      allowedOrigins: [...task.allowedOrigins],
      origin: task.origin,
      taskId: task.id,
    }, 150000);

    const results = [];
    for (const item of data.pages || []) {
      if (item.error) { results.push({ url: item.url || item.requestedUrl, error: item.error }); continue; }
      const snap = this._normalizePage(item.snapshot, item.tabId);
      if (task.pages.length >= task.maxPages && !task.pages.some((p) => p.key === normUrl(snap.url))) {
        results.push({ url: snap.url, error: '超出页数预算，已跳过' });
        continue;
      }
      const page = this._upsertPage(task, snap, item.tabId);
      results.push({ index: page.index, url: page.url, title: page.title, tabId: page.tabId });
    }
    return { taskId: task.id, pages: results };
  }

  async act(taskId, { pageIndex, tabId, action, i, dir } = {}) {
    const task = this._task(taskId);
    if (task.status !== 'active') throw new Error(`任务状态为 ${task.status}，不能继续操作`);
    let useTab = tabId;
    if (useTab == null && Number.isInteger(pageIndex)) useTab = task.pages[pageIndex]?.tabId ?? null;
    if (useTab == null) useTab = task.lastTabId;
    if (useTab == null) throw new Error('找不到可用标签页：请先调用 browser_task_open 打开页面');

    const data = await this.requestExtension('act', { tabId: useTab, action, i, dir }, 90000);
    const snap = this._normalizePage(data.snapshot, data.tabId ?? useTab);
    const page = this._upsertPage(task, snap, data.tabId ?? useTab);
    return { taskId: task.id, page, navigated: !!data.navigated };
  }

  readTask(taskId, { pageIndex } = {}) {
    const task = this._task(taskId);
    if (Number.isInteger(pageIndex)) {
      const p = task.pages[pageIndex];
      if (!p) throw new Error(`页索引不存在：${pageIndex}（共 ${task.pages.length} 页）`);
      return { taskId: task.id, status: task.status, page: p };
    }
    return { taskId: task.id, status: task.status, goal: task.goal, origin: task.origin, pages: task.pages };
  }

  finishTask(taskId) {
    const task = this._task(taskId);
    task.status = 'done';
    task.finishedAt = new Date().toISOString();
    this._persistTask(task);
    return task;
  }

  cancelTask(taskId) {
    const task = this._task(taskId);
    task.status = 'cancelled';
    task.finishedAt = new Date().toISOString();
    this._persistTask(task);
    return task;
  }

  _persistTask(task) {
    try {
      const out = {
        id: task.id,
        goal: task.goal,
        origin: task.origin,
        status: task.status,
        createdAt: task.createdAt,
        finishedAt: task.finishedAt,
        pages: task.pages.map((p) => ({
          index: p.index, url: p.url, title: p.title, capturedAt: p.capturedAt,
          textLength: (p.text || '').length, links: p.links.length, tables: p.tables.length,
        })),
      };
      const dir = path.join(this.dataDir, 'tasks');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, task.id + '.json'), JSON.stringify(out, null, 2), 'utf8');
      fs.writeFileSync(path.join(this.dataDir, 'last-task.json'), JSON.stringify({ ...out, pages: task.pages }, null, 2), 'utf8');
    } catch {}
  }
}
