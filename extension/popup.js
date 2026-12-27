const $ = (id) => document.getElementById(id);

const send = (msg) => chrome.runtime.sendMessage(msg);

function renderStatus(st) {
  const dot = $('dot');
  if (!st || !st.ok) {
    dot.className = 'dot bad';
    $('status').textContent = '后台未响应：' + ((st && st.error) || '未知错误');
    return;
  }
  dot.className = 'dot ' + (st.connected ? 'ok' : 'bad');
  $('status').textContent = st.connected
    ? '已连接 DSH 桥接服务（只读模式：同站自动点击/翻页，跨域与写操作弹窗确认）'
    : (st.tokenSet ? '未连接：请确认 DSH 已启动、端口是 8765，然后点「重新连接」' : '未配置：请粘贴 token 后点「保存并连接」');
  if (st.lastSummary) {
    const s = st.lastSummary;
    $('result').textContent =
      '最近一次抓取：\n' + (s.title || '(无标题)') + '\n' + s.url +
      '\n' + s.chars + ' 字 · ' + s.links + ' 链接 · ' + s.tables + ' 表格';
  }
}

async function refresh() {
  try {
    const st = await send({ kind: 'status' });
    renderStatus(st);
    if (st && st.ok && st.wsUrl && !$('wsUrl').value) $('wsUrl').value = st.wsUrl;
  } catch (e) {
    renderStatus({ ok: false, error: String(e && e.message || e) });
  }
}

$('saveBtn').addEventListener('click', async () => {
  $('status').textContent = '保存中…';
  await send({
    kind: 'save_config',
    token: $('token').value.trim(),
    wsUrl: $('wsUrl').value.trim() || 'ws://127.0.0.1:8765/extension',
  });
  $('token').value = '';
  await new Promise((r) => setTimeout(r, 800));
  await refresh();
});

$('reconnectBtn').addEventListener('click', async () => {
  await send({ kind: 'reconnect' });
  await new Promise((r) => setTimeout(r, 800));
  await refresh();
});

$('captureBtn').addEventListener('click', async () => {
  $('result').textContent = '正在抓取当前页面…';
  try {
    const r = await send({ kind: 'capture_handoff' });
    if (!r || !r.ok) {
      $('result').textContent = '抓取失败：' + ((r && r.error) || '未知错误');
      return;
    }
    const s = r.summary;
    $('result').textContent =
      '已交给 DSH：\n' + (s.title || '(无标题)') + '\n' + s.url +
      '\n' + s.chars + ' 字 · ' + s.links + ' 链接 · ' + s.tables + ' 表格';
  } catch (e) {
    $('result').textContent = '抓取失败：' + String(e && e.message || e);
  }
});

async function loadRequests() {
  let r;
  try { r = await send({ kind: 'requests' }); } catch { return; }
  const list = (r && r.requests) || [];
  const el = $('reqList');
  const badge = document.querySelector('.badge');
  const pendingCount = list.filter((q) => q && q.status === 'pending').length;
  if (badge) badge.textContent = pendingCount ? '待办 ' + pendingCount : '无待办';
  if (!list.length) { el.innerHTML = '<div class="hint">暂无信息需求</div>'; return; }
  el.innerHTML = '';
  const shown = list.slice()
    .sort((a, b) => (a.status === 'pending' ? 0 : 1) - (b.status === 'pending' ? 0 : 1))
    .slice(0, 6);
  for (const q of shown) {
    const d = document.createElement('div');
    d.className = 'req' + (q.status !== 'pending' ? ' done' : '');
    const t = document.createElement('div');
    t.className = 't';
    t.textContent = (q.status === 'pending' ? '⏳ ' : '✅ ') + (q.title || '');
    d.appendChild(t);
    const metaText = [
      q.site ? '站点：' + q.site : '',
      q.want ? '需要：' + q.want : '',
      q.detail || '',
    ].filter(Boolean).join(' · ');
    if (metaText) {
      const meta = document.createElement('div');
      meta.className = 'meta';
      meta.textContent = metaText;
      d.appendChild(meta);
    }
    if (q.status === 'pending') {
      const b = document.createElement('button');
      b.textContent = '拉取当前页面信息';
      b.addEventListener('click', async () => {
        b.disabled = true;
        b.textContent = '拉取中…';
        try {
          const res = await send({ kind: 'fulfill_request', requestId: q.id });
          if (!res || !res.ok) {
            $('result').textContent = '提交失败：' + ((res && res.error) || '未知错误');
            b.disabled = false;
            b.textContent = '拉取当前页面信息';
            return;
          }
          const s = res.summary;
          $('result').textContent = '已提交给 DSH：\n' + (s.title || '') + '\n' + s.url + '\n' + s.chars + ' 字 · ' + s.links + ' 链接 · ' + s.tables + ' 表格';
        } catch (e) {
          $('result').textContent = '提交失败：' + String(e && e.message || e);
          b.disabled = false;
          b.textContent = '拉取当前页面信息';
          return;
        }
        await new Promise((r) => setTimeout(r, 400));
        await refresh();
        await loadRequests();
      });
      d.appendChild(b);
    }
    el.appendChild(d);
  }
}

$('ver').textContent = 'v' + chrome.runtime.getManifest().version;

$('updateBtn').addEventListener('click', async () => {
  const btn = $('updateBtn');
  const msg = $('updateMsg');
  btn.disabled = true;
  btn.textContent = '检查中…';
  msg.textContent = '正在从 GitHub 检查版本…';
  try {
    const r = await send({ kind: 'update' });
    if (!r || !r.ok) {
      msg.textContent = '更新失败：' + ((r && r.error) || '未知错误');
      btn.disabled = false;
      btn.textContent = '检查更新';
      return;
    }
    if (!r.updated) {
      msg.textContent = '已是最新版本 v' + (r.version || chrome.runtime.getManifest().version);
      btn.disabled = false;
      btn.textContent = '检查更新';
      return;
    }
    msg.textContent = '已更新 v' + r.from + ' → v' + r.to + '（' + r.files + ' 个文件），正在重载扩展…';
    setTimeout(() => { chrome.runtime.reload(); }, 900);
  } catch (e) {
    msg.textContent = '更新失败：' + String(e && e.message || e);
    btn.disabled = false;
    btn.textContent = '检查更新';
  }
});

refresh();
loadRequests();
setInterval(loadRequests, 2000);
