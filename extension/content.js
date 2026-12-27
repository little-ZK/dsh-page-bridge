// DSH Page Bridge — 页面提取与只读动作。注入到当前标签页的隔离世界，不污染页面 JS。
(() => {
  if (window.__DSH_PB_INSTALLED__) return;
  window.__DSH_PB_INSTALLED__ = true;

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const clean = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim();

  const MAX_LINKS = 300;
  const MAX_TEXT = 60000;
  const MAX_ROWS = 60;
  const MAX_CONTROLS = 200;
  const MAX_TABLES = 12;

  const WRITE_RE = /(提交|保存|删除|移除|确认|确定|支付|付款|购买|下单|结算|登录|注册|退出|注销|发送|上传|修改|编辑|更新|重置|清空|退订|取消订阅|submit|save|delete|remove|pay|buy|checkout|purchase|login|logout|sign\s?up|sign\s?in|register|send|upload|reset|update)/i;
  const NEXT_RE = /(下一页|下页|上一页|上页|next|prev|previous|加载更多|查看更多|load\s?more|更多|展开|收起|more|expand|›|»)/i;

  const isVisible = (el) => {
    if (!el || !el.getBoundingClientRect) return false;
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) === 0) return false;
    const r = el.getBoundingClientRect();
    return r.width > 1 && r.height > 1;
  };

  function classify(tag, type, text) {
    if (tag === 'input' || tag === 'select' || tag === 'textarea') {
      if (type === 'button' || type === 'submit' || type === 'image') {
        if (WRITE_RE.test(text)) return 'write';
        return NEXT_RE.test(text) ? 'nav' : 'other';
      }
      return 'field';
    }
    if (WRITE_RE.test(text)) return 'write';
    if (NEXT_RE.test(text)) return 'nav';
    return 'other';
  }

  function describeEl(el) {
    const tag = el.tagName.toLowerCase();
    const type = (el.getAttribute('type') || '').toLowerCase();
    const text = clean(el.innerText || el.value || el.getAttribute('aria-label') || el.getAttribute('title') || '').slice(0, 100);
    const a = el.closest ? el.closest('a[href]') : null;
    const href = a ? a.href : null;
    let crossOrigin = false;
    let navigates = false;
    if (href && /^https?:/i.test(href)) {
      try { crossOrigin = new URL(href).origin !== location.origin; } catch {}
      const noHash = href.split('#')[0];
      navigates = noHash !== location.href.split('#')[0];
    }
    const role = classify(tag, type, text);
    const reasons = [];
    if (crossOrigin) reasons.push('跨域跳转');
    if (role === 'write') reasons.push('写操作按钮');
    if (role === 'field') reasons.push('表单输入');
    return {
      tag, type, text, href, role, crossOrigin, navigates,
      needConfirm: crossOrigin || role === 'write' || role === 'field',
      reason: reasons.join('、'),
    };
  }

  function findNext() {
    const cands = [...document.querySelectorAll('a[href], button, [role="button"]')].filter(isVisible);
    const norm = (el) => clean(el.innerText || el.getAttribute('aria-label') || el.getAttribute('title') || '').slice(0, 40);
    const usable = (el) => !el.disabled && el.getAttribute('aria-disabled') !== 'true';
    const exact = /^(下一页|下页|下一页\s*>|next|next page|next\s*›|›|»|>)$/i;
    for (const el of cands) if (usable(el) && exact.test(norm(el))) return el;
    const loose = /(下一页|下页|next page|加载更多|查看更多|load more)/i;
    for (const el of cands) if (usable(el) && loose.test(norm(el))) return el;
    return null;
  }

  function extract() {
    document.querySelectorAll('[data-dsh-i]').forEach((e) => e.removeAttribute('data-dsh-i'));
    let nextId = 0;

    // 链接
    const links = [];
    for (const a of document.querySelectorAll('a[href]')) {
      if (links.length >= MAX_LINKS) break;
      if (!isVisible(a)) continue;
      const href = a.href;
      if (!/^https?:/i.test(href)) continue;
      const text = clean(a.innerText || a.getAttribute('aria-label') || a.title).slice(0, 120);
      const i = nextId++;
      a.setAttribute('data-dsh-i', String(i));
      links.push({ i, text, href });
    }

    // 主内容文本
    let root = document.body;
    let best = '';
    for (const sel of ['main', 'article', '[role="main"]', '#content', '.content', '.main']) {
      for (const el of document.querySelectorAll(sel)) {
        if (!isVisible(el)) continue;
        const t = clean(el.innerText || '');
        if (t.length > best.length) { best = t; root = el; }
      }
    }
    if (best.length < 200) root = document.body;
    const text = clean(root ? root.innerText || '' : '').slice(0, MAX_TEXT);

    // 表格
    const tables = [];
    for (const t of document.querySelectorAll('table')) {
      if (tables.length >= MAX_TABLES) break;
      if (!isVisible(t)) continue;
      const trs = [...t.querySelectorAll('tr')].filter(isVisible).slice(0, MAX_ROWS + 1);
      if (!trs.length) continue;
      const cells = (tr) => [...tr.querySelectorAll('th,td')].map((c) => clean(c.innerText).slice(0, 120));
      const first = cells(trs[0]);
      const hasTh = !!trs[0].querySelector('th');
      const headers = hasTh ? first : [];
      const rows = trs.slice(hasTh ? 1 : 0).map(cells);
      tables.push({ i: tables.length, headers, rows });
    }

    // 控件（按钮、输入、下拉）
    const controls = [];
    for (const el of document.querySelectorAll('button, [role="button"], input, select, textarea')) {
      if (controls.length >= MAX_CONTROLS) break;
      if (!isVisible(el)) continue;
      const tag = el.tagName.toLowerCase();
      const type = (el.getAttribute('type') || '').toLowerCase();
      if (tag === 'input' && (type === 'password' || type === 'hidden' || type === 'file')) continue;
      const text = clean(el.innerText || el.getAttribute('aria-label') || el.getAttribute('title') || el.getAttribute('placeholder') || el.name || '').slice(0, 80);
      const i = nextId++;
      el.setAttribute('data-dsh-i', String(i));
      controls.push({
        i, tag, type, text,
        name: el.getAttribute('name') || '',
        role: classify(tag, type, text),
      });
    }

    return {
      url: location.href,
      title: document.title || '',
      text,
      textLength: text.length,
      links,
      controls,
      tables,
      scroll: { y: Math.round(window.scrollY), height: document.documentElement.scrollHeight, viewport: window.innerHeight },
      capturedAt: new Date().toISOString(),
    };
  }

  async function doAct(cmd) {
    const action = cmd.action;
    if (action === 'scroll') {
      const dy = Math.round(window.innerHeight * 0.9) * (cmd.dir === 'up' ? -1 : 1);
      window.scrollBy(0, dy);
      await sleep(700);
      return { ok: true, snapshot: extract() };
    }
    let el = null;
    if (action === 'click') {
      if (cmd.i == null) return { ok: false, error: 'click 需要 i（元素编号）' };
      el = document.querySelector('[data-dsh-i="' + Number(cmd.i) + '"]');
    } else if (action === 'next') {
      el = findNext();
    } else {
      return { ok: false, error: '不支持的 action：' + action };
    }
    if (!el) {
      return { ok: false, error: action === 'next' ? '当前页没找到「下一页/加载更多」类元素' : '未找到编号对应的元素（页面可能已变化，请重新抓取）' };
    }
    const detail = describeEl(el);
    if (cmd.preflight) return { ok: true, detail };
    if (!cmd.force && detail.needConfirm) return { ok: false, needConfirm: true, detail };

    try { el.scrollIntoView({ block: 'center' }); } catch {}
    if (detail.navigates) {
      setTimeout(() => { try { el.click(); } catch {} }, 60);
      return { ok: true, navigated: true, detail };
    }
    try { el.click(); } catch (e) { return { ok: false, error: '点击失败：' + (e && e.message || e) }; }
    await sleep(Number(cmd.settleMs) || 800);
    return { ok: true, navigated: false, detail, snapshot: extract() };
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || msg.__dsh !== true) return;
    (async () => {
      try {
        if (msg.op === 'ping') return { ok: true };
        if (msg.op === 'extract') return { ok: true, snapshot: extract() };
        if (msg.op === 'act') return await doAct(msg.cmd || {});
        return { ok: false, error: 'unknown op' };
      } catch (e) {
        return { ok: false, error: String(e && e.message || e) };
      }
    })().then(sendResponse);
    return true;
  });
})();
