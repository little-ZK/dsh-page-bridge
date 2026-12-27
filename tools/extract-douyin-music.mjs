// 从桥里「最近一次拉取的页面」解析抖音收藏音乐清单 → md + csv
import fs from 'node:fs';
import path from 'node:path';

const DATA = 'D:/DSH-Desktop/workspace/dsh-page-bridge/data';
const token = fs.readFileSync(path.join(DATA, 'token.txt'), 'utf8').trim();
const res = await fetch('http://127.0.0.1:8765/pages/latest', { headers: { 'x-dsh-token': token } });
const j = await res.json();
const page = j.page;
if (!page) { console.error('no page'); process.exit(1); }

let text = page.text;
// 清理不可见字符，整体定位到「短剧」之后、「暂时没有更多了」之前
text = text.replace(/[\u200b-\u200f\u2060\ufeff]/g, '');
const startKey = '短剧';
const endKey = '暂时没有更多了';
let s = text.lastIndexOf(startKey);
let e = text.indexOf(endKey);
if (s < 0) s = 0;
if (e < 0) e = text.length;
let seg = text.slice(s + startKey.length, e);
// 合并 "@xxx 创作的原声" 这类被空格切开的
seg = seg.replace(/(@[^\s]{1,30})\s*(创作的原声)/g, '$1$2');

const rawTokens = seg.split(/\s+/).filter(Boolean);
const isTime = (t) => /^\d{1,2}:\d{2}$/.test(t);

const items = [];
let pending = [];
for (let i = 0; i < rawTokens.length; i++) {
  const t = rawTokens[i];
  if (!isTime(t)) { pending.push(t); continue; }
  // "00:06 / 00:38" → 取总时长
  let dur = t;
  if (rawTokens[i + 1] === '/' && isTime(rawTokens[i + 2] || '')) {
    dur = rawTokens[i + 2];
    i += 2;
  }
  if (!pending.length) continue;
  let title, author;
  const first = pending[0];
  if (first.startsWith('@') && first.includes('创作的原声')) {
    title = first;
    author = pending.slice(1).join(' ');
  } else if (pending.length >= 2) {
    const last = pending[pending.length - 1];
    const amp = pending.lastIndexOf('&');
    if (amp > 0) {
      // "KKK & BOY" 这类合作作者
      author = pending.slice(amp - 1).join(' ');
      title = pending.slice(0, amp - 1).join(' ');
    } else if (/^(Inc\.?|Music|Records|Band|Remix)$/i.test(last) && pending.length >= 3) {
      author = pending.slice(-2).join(' ');
      title = pending.slice(0, -2).join(' ');
    } else {
      author = last;
      title = pending.slice(0, -1).join(' ');
    }
  } else {
    title = pending[0];
    author = '';
  }
  items.push({ title: title.trim(), author: author.trim(), dur });
  pending = [];
}

// 输出
const lines = [];
lines.push(`# 抖音收藏音乐清单（${items.length} 条）`);
lines.push('');
lines.push(`- 来源：${page.url}`);
lines.push(`- 抓取时间：${page.capturedAt}`);
lines.push('');
lines.push('| # | 曲名 | 作者 | 时长 |');
lines.push('|---|---|---|---|');
items.forEach((it, idx) => {
  lines.push(`| ${idx + 1} | ${it.title.replace(/\|/g, '\\|')} | ${it.author.replace(/\|/g, '\\|')} | ${it.dur} |`);
});

const outDir = 'D:/DSH-Desktop/workspace';
fs.writeFileSync(path.join(outDir, 'douyin_favorite_music.md'), lines.join('\n'), 'utf8');
const csv = ['序号,曲名,作者,时长', ...items.map((it, idx) => `${idx + 1},"${it.title.replace(/"/g, '""')}","${it.author.replace(/"/g, '""')}",${it.dur}`)].join('\n');
fs.writeFileSync(path.join(outDir, 'douyin_favorite_music.csv'), '\ufeff' + csv, 'utf8');

console.log('items:', items.length);
console.log('first 12:', JSON.stringify(items.slice(0, 12), null, 1));
console.log('last 5:', JSON.stringify(items.slice(-5), null, 1));
