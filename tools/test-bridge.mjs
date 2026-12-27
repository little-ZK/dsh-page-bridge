// 桥接服务自测：起真实 HTTP+WS 服务，用脚本模拟扩展应答（不需要浏览器）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert';
import { PageBridge } from '../lib/bridge.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-test-'));
const PORT = 8799;
const bridge = new PageBridge({ port: PORT, dataDir });
await bridge.start();
const token = fs.readFileSync(path.join(dataDir, 'token.txt'), 'utf8').trim();

const page = (url, title, text) => ({
  url, title, text, links: [{ i: 0, text: '下一页', href: url + '?page=2' }],
  controls: [{ i: 1, tag: 'button', type: 'button', text: '提交', role: 'write' }],
  tables: [{ i: 0, headers: ['名称', '值'], rows: [['a', '1']] }],
  capturedAt: new Date().toISOString(),
});

// 1) HTTP auth
let r = await fetch(`http://127.0.0.1:${PORT}/health`);
assert.equal(r.status, 200);
let j = await r.json();
assert.equal(j.extensionConnected, false);
r = await fetch(`http://127.0.0.1:${PORT}/page/context`, { method: 'POST', body: '{}' });
assert.equal(r.status, 401);
r = await fetch(`http://127.0.0.1:${PORT}/page/context`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', 'x-dsh-token': token },
  body: JSON.stringify({ handoff: true, page: page('https://site.test/list', '列表页', '第一页正文') }),
});
assert.equal(r.status, 200);
r = await fetch(`http://127.0.0.1:${PORT}/health`);
j = await r.json();
assert.ok(j.pendingStart, 'pendingStart should exist');
console.log('HTTP auth + handoff OK');

// 2) WS client (fake extension)
const ws = new WebSocket(`ws://127.0.0.1:${PORT}/extension?token=${token}`);
await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = (e) => reject(new Error('ws open failed')); });
ws.onmessage = (ev) => {
  const msg = JSON.parse(ev.data);
  if (msg.type !== 'request') return;
  if (msg.action === 'open') {
    const pages = msg.payload.urls.map((u, i) => ({
      tabId: 100 + i,
      snapshot: page(u, '子页 ' + u, '正文 ' + u),
    }));
    ws.send(JSON.stringify({ type: 'result', requestId: msg.requestId, ok: true, data: { pages } }));
  } else if (msg.action === 'act') {
    const next = msg.payload.action === 'next';
    const u = next ? 'https://site.test/list?page=2' : 'https://site.test/list';
    ws.send(JSON.stringify({
      type: 'result', requestId: msg.requestId, ok: true,
      data: { ok: true, tabId: 100, navigated: next, snapshot: page(u, next ? '第二页' : '列表页', next ? '第二页正文' : '正文') },
    }));
  }
};
await sleep(200);
assert.equal(bridge.getStatus().extensionConnected, true);

// 3) task flow
const { task } = bridge.startTask({ goal: '对比列表', maxPages: 5 });
assert.equal(task.pages.length, 1);
assert.equal(bridge.getStatus().pendingStart, null);

const opened = await bridge.openUrls(task.id, ['https://site.test/a', 'https://site.test/b']);
assert.equal(opened.pages.length, 2);
assert.equal(task.pages.length, 3);
// dedupe
const again = await bridge.openUrls(task.id, ['https://site.test/a']);
assert.equal(task.pages.length, 3, '重复链接不应增页');

const acted = await bridge.act(task.id, { action: 'next', pageIndex: 0 });
assert.equal(acted.page.url, 'https://site.test/list?page=2');
assert.equal(task.pages.length, 4);
assert.equal(task.pages.filter((p) => p.key === 'https://site.test/list?page=2').length, 1);

const done = bridge.finishTask(task.id);
assert.equal(done.status, 'done');
assert.ok(fs.existsSync(path.join(dataDir, 'tasks', task.id + '.json')));

// 4) budget
const t2src = bridge.getLatest();
bridge.pendingStart = { snapshot: t2src, at: Date.now() };
const { task: t2 } = bridge.startTask({ goal: '预算', maxPages: 2 });
await assert.rejects(() => bridge.openUrls(t2.id, ['https://site.test/x', 'https://site.test/y', 'https://site.test/z']), /页数预算|最多/);

// 5) info request flow（推送到扩展弹窗 → 用户拉取 → 回传）
const pushed = [];
ws.addEventListener('message', (ev) => {
  try { const m = JSON.parse(ev.data); if (m.type === 'requests') pushed.push(m); } catch {}
});
const req = bridge.createInfoRequest({ title: '抓取收藏音乐清单', want: '曲名、作者、时长', site: 'douyin.com' });
await sleep(150);
assert.ok(pushed.some((m) => m.requests.some((r) => r.id === req.id && r.status === 'pending')), '扩展应收到需求推送');
assert.equal(bridge.getStatus().pendingRequests.length, 1);
ws.send(JSON.stringify({ type: 'fulfill', requestId: req.id, tabId: 5, page: page('https://site.test/music', '收藏音乐', '曲名 作者 时长') }));
await sleep(250);
assert.equal(bridge.getInfoRequest(req.id).status, 'fulfilled');
assert.equal(bridge.getInfoRequest(req.id).snapshot.title, '收藏音乐');
assert.equal(bridge.getStatus().pendingRequests.length, 0);
console.log('info request flow OK');

ws.close();
await bridge.stop();
console.log('ALL OK');
process.exit(0);
