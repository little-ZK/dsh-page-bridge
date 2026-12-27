// 面向模型的文本渲染：只给结构化摘要，原文留在桥里按需展开。
const clean = (s) => String(s == null ? '' : s).replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();

export function originOf(u) {
  try { return new URL(u).origin; } catch { return ''; }
}

export function pageBrief(p, { textLimit = 1200, linkLimit = 0 } = {}) {
  const lines = [];
  lines.push(`【页 ${p.index ?? '-'}】${p.title || '(无标题)'}`);
  lines.push(`URL: ${p.url}`);
  lines.push(`抓取时间: ${p.capturedAt || '-'}`);
  const text = clean(p.text || '');
  lines.push(`正文摘录(${text.length}字): ${text.slice(0, textLimit) || '(空)'}`);
  if (p.tables && p.tables.length) {
    const t0 = p.tables[0];
    lines.push(`表格: ${p.tables.length} 个；首个表头: ${(t0.headers || []).join(' | ') || '(无表头)'}；行数: ${t0.rows?.length ?? 0}`);
  }
  if (p.links && p.links.length) {
    const same = p.links.filter((l) => originOf(l.href) === originOf(p.url)).length;
    lines.push(`链接: 共 ${p.links.length} 个（同站 ${same}）`);
  }
  if (linkLimit > 0 && p.links?.length) {
    lines.push('链接列表（同站优先，前 ' + linkLimit + ' 条，可用 browser_task_act click i=<编号>）：');
    const seen = new Set();
    const same = [];
    const other = [];
    for (const l of p.links) {
      const href = l.href.split('#')[0];
      if (seen.has(href)) continue;
      seen.add(href);
      (originOf(href) === originOf(p.url) ? same : other).push(l);
      if (same.length + other.length >= linkLimit * 2) break;
    }
    const merged = [...same, ...other].slice(0, linkLimit);
    for (const l of merged) {
      lines.push(`- [${l.i}] ${(l.text || '(无文字)').slice(0, 60)} → ${l.href}`);
    }
  }
  return lines.join('\n');
}

export function pageFull(p, { textLimit = 8000 } = {}) {
  const lines = [];
  lines.push(`【页 ${p.index ?? '-'}】${p.title || '(无标题)'}`);
  lines.push(`URL: ${p.url}`);
  const text = clean(p.text || '');
  lines.push('正文（截断到 ' + textLimit + ' 字，全文 ' + text.length + ' 字）:');
  lines.push(text.slice(0, textLimit) || '(空)');
  if (p.tables?.length) {
    lines.push('表格:');
    for (const t of p.tables.slice(0, 5)) {
      if (t.headers?.length) lines.push('表头: ' + t.headers.join(' | '));
      for (const row of (t.rows || []).slice(0, 40)) lines.push('  ' + row.join(' | '));
      if ((t.rows || []).length > 40) lines.push(`  …（还有 ${t.rows.length - 40} 行，未列出）`);
    }
  }
  return lines.join('\n');
}

export function statusText(st) {
  const lines = [];
  lines.push(`桥接服务: ${st.httpUrl}（ws ${st.wsUrl}）`);
  lines.push(`浏览器扩展: ${st.extensionConnected ? '已连接' : '未连接'}`);
  lines.push(`token 文件: ${st.tokenFile}`);
  if (st.pendingStart) {
    lines.push(`待交给 DSH 的起点页: ${st.pendingStart.title || '(无标题)'} — ${st.pendingStart.url}（${Math.round(st.pendingStart.ageMs / 1000)} 秒前）`);
  } else {
    lines.push('待交给 DSH 的起点页: 无（请用户在目标网页点扩展图标 →「抓取当前页面并交给 DSH」）');
  }
  if (st.latest) lines.push(`最近快照: ${st.latest.title || '(无标题)'} — ${st.latest.url}`);
  if (st.pendingRequests?.length) {
    lines.push('扩展弹窗里待用户拉取的信息需求:');
    for (const r of st.pendingRequests) lines.push(`- [${r.id}] ${r.title}${r.want ? '（字段: ' + r.want + '）' : ''}`);
  } else {
    lines.push('扩展弹窗里待用户拉取的信息需求: 无');
  }
  if (st.activeTasks?.length) {
    lines.push('进行中的任务:');
    for (const t of st.activeTasks) lines.push(`- ${t.id}（${t.pages} 页）目标: ${t.goal || '(未写)'}`);
  } else {
    lines.push('进行中的任务: 无');
  }
  return lines.join('\n');
}

export function taskBrief(task) {
  const lines = [];
  lines.push(`任务 ${task.id}｜状态 ${task.status}｜起点站点 ${task.origin}｜页数 ${task.pages.length}/${task.maxPages}`);
  if (task.goal) lines.push(`目标: ${task.goal}`);
  lines.push('已收集页面:');
  for (const p of task.pages) {
    lines.push(`- 页 ${p.index}: ${p.title || '(无标题)'} — ${p.url}（${(p.text || '').length} 字，${p.tables?.length || 0} 表，${p.links?.length || 0} 链）`);
  }
  return lines.join('\n');
}
