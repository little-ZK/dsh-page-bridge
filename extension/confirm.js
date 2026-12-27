const id = new URLSearchParams(location.search).get('id');
const send = (msg) => chrome.runtime.sendMessage(msg);

async function answer(allow) {
  await send({ kind: 'confirm_answer', id, allow });
  window.close();
}

document.getElementById('allowBtn').addEventListener('click', () => answer(true));
document.getElementById('denyBtn').addEventListener('click', () => answer(false));

(async () => {
  const r = await send({ kind: 'confirm_detail', id });
  if (!r || !r.ok) {
    document.getElementById('title').textContent = '请求已失效';
    document.getElementById('detail').textContent = (r && r.error) || '';
    document.getElementById('allowBtn').disabled = true;
    document.getElementById('denyBtn').disabled = true;
    return;
  }
  document.getElementById('title').textContent = r.title || '需要你确认';
  document.getElementById('detail').textContent = r.detail || '';
  document.getElementById('allowBtn').textContent = r.allowLabel || '允许一次';
  document.getElementById('denyBtn').textContent = r.denyLabel || '拒绝';
})();
