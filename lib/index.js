// DSH Page Bridge —— DSH 插件入口。
// 作用：起本地桥接服务（127.0.0.1），把「浏览器扩展交来的已登录页面」以工具形式交给模型。
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PageBridge } from './bridge.js';
import { pageBrief, pageFull, statusText, taskBrief } from './format.js';

export const name = 'dsh-page-bridge';
export const inject = ['tools'];

const __dir = path.dirname(fileURLToPath(import.meta.url));

function textOutput() {
  return {
    schema: { type: 'object', additionalProperties: false, properties: { text: { type: 'string' } } },
    render: (_args, value) => [{ type: 'text', text: String(value?.text ?? '') }],
  };
}

export function apply(ctx, config = {}) {
  const cfg = config && typeof config === 'object' ? config : {};
  const dataDir = cfg.dataDir ? String(cfg.dataDir) : path.join(__dir, '..', 'data');
  const port = Number(cfg.port) || 8765;
  const bridge = new PageBridge({ port, dataDir, rootDir: path.join(__dir, '..') });

  bridge.start().catch((err) => {
    console.error('[dsh-page-bridge] 启动失败：' + (err?.message || err));
  });
  try { if (typeof ctx.on === 'function') ctx.on('dispose', () => { bridge.stop().catch(() => {}); }); } catch {}
  try { if (typeof ctx.effect === 'function') ctx.effect(() => () => { bridge.stop().catch(() => {}); }); } catch {}

  const register = (toolName, description, parameters, execute) => {
    ctx.tools.register({
      name: toolName,
      description,
      parameters,
      output: textOutput(),
      async execute(args) {
        try {
          return { text: await execute(args || {}) };
        } catch (e) {
          return { text: '错误：' + String(e?.message || e) };
        }
      },
    });
  };

  // ── 状态 ────────────────────────────────────────────────

  register('browser_bridge_status',
    '查看浏览器桥接状态：扩展是否已连接、有没有用户刚「交给 DSH」的页面、进行中的任务。在用户说“我登录好了/我点了扩展/读这一页”时先调用它。',
    { type: 'object', additionalProperties: false, properties: {} },
    async () => statusText(bridge.getStatus()),
  );

  // ── 读当前交来的页 ──────────────────────────────────────

  register('browser_page_latest',
    '读取用户刚通过扩展交来的页面（或最近一次抓取的页面）的结构化内容：标题、URL、正文摘要、表格、链接、控件。只读，不产生任何点击。',
    {
      type: 'object', additionalProperties: false,
      properties: {
        links: { type: 'number', description: '附带此数量的链接列表（默认 30，最多 80）' },
        textLimit: { type: 'number', description: '正文摘录上限字符数（默认 1500，最多 20000）' },
      },
    },
    async (a) => {
      const p = bridge.getLatest();
      if (!p) throw new Error('还没有任何页面快照：请让用户打开目标页、点扩展图标 →「抓取当前页面并交给 DSH」');
      return pageBrief(p, {
        textLimit: Math.min(Math.max(Number(a.textLimit) || 1500, 100), 20000),
        linkLimit: Math.min(Math.max(Number(a.links) || 30, 0), 80),
      });
    },
  );

  // ── 信息需求（推到扩展弹窗的分区，用户点「拉取当前页面信息」后回传） ──

  register('browser_request_info',
    '需要用户在浏览器里（已登录的页面）给你提供信息时调用：把一条“信息需求”推到浏览器扩展弹窗的「DSH 需要你提供的信息」分区。用户点「拉取当前页面信息」后页面就会回传，再用 browser_get_info 读取。调用后请告诉用户去点扩展里的对应按钮。',
    {
      type: 'object', additionalProperties: false,
      properties: {
        title: { type: 'string', description: '一句话说明要什么（显示在扩展弹窗里）' },
        detail: { type: 'string', description: '补充说明 / 背景，帮用户找到该打开哪一页' },
        want: { type: 'string', description: '需要从页面提取哪些字段（如：曲名、作者、时长）。稍后据此过滤无关信息' },
        site: { type: 'string', description: '大概在哪个站点 / 页面（提示用户先打开哪个页面）' },
      },
      required: ['title'],
    },
    async (a) => {
      const r = bridge.createInfoRequest(a);
      const lines = [
        `信息需求已推送到扩展弹窗（编号 ${r.id}）：${r.title}`,
      ];
      if (r.want) lines.push(`需要字段：${r.want}`);
      if (r.site) lines.push(`目标站点：${r.site}`);
      lines.push('请提示用户：打开对应页面 → 点浏览器扩展图标 → 在「DSH 需要你提供的信息」分区里点「拉取当前页面信息」→ 再回到对话里说一声。');
      lines.push(`用户完成后调用 browser_get_info（requestId=${r.id}），只输出需求里的有效字段，剔除导航/广告/页脚。`);
      return lines.join('\n');
    },
  );

  register('browser_get_info',
    '读取用户点「拉取当前页面信息」后交回的内容（按信息需求编号，或不传则取最近一次已提交的）。输出里会带上需求字段；请只整理这些字段相关的有效信息，剔除导航、广告、页脚等无关内容。',
    {
      type: 'object', additionalProperties: false,
      properties: {
        requestId: { type: 'string', description: 'browser_request_info 返回的编号；不传则取最近一次已提交的需求' },
        textLimit: { type: 'number', description: '正文摘录上限字符数，默认 2000，最多 20000' },
        links: { type: 'number', description: '附带多少条链接（默认 0）' },
      },
    },
    async (a) => {
      let r = null;
      if (a.requestId) r = bridge.getInfoRequest(a.requestId);
      else {
        const done = bridge.listInfoRequests().filter((x) => x.status === 'fulfilled');
        r = done[done.length - 1] || null;
        if (!r) throw new Error('还没有已提交的信息需求：请让用户在扩展弹窗里点「拉取当前页面信息」');
      }
      if (r.status !== 'fulfilled' || !r.snapshot) {
        throw new Error(`信息需求 ${r.id}（${r.title}）还没有提交：用户尚未在扩展弹窗里点「拉取当前页面信息」`);
      }
      const p = { ...r.snapshot, index: 0 };
      return [
        `信息需求 ${r.id}：${r.title}`,
        r.want ? `需要字段：${r.want}` : '需要字段：未指定（按需求标题判断）',
        r.site ? `目标站点：${r.site}` : '',
        `用户提交时间：${r.fulfilledAt}`,
        '',
        pageBrief(p, {
          textLimit: Math.min(Math.max(Number(a.textLimit) || 2000, 200), 20000),
          linkLimit: Math.min(Math.max(Number(a.links) || 0, 0), 40),
        }),
        '',
        '请只输出与本需求相关的有效信息，按需要字段整理；导航、广告、页脚、推荐流等无关内容一律剔除。',
      ].filter(Boolean).join('\n');
    },
  );

  // ── 任务 ────────────────────────────────────────────────

  register('browser_task_start',
    '以用户刚交来的页面为起点创建一个只读采集任务，返回起点页摘要、同站链接与控件。任务内允许自动点击链接/翻页/展开/滚动（同站默认，跨域或写操作会弹窗让用户确认），不会修改目标站点数据。',
    {
      type: 'object', additionalProperties: false,
      properties: {
        goal: { type: 'string', description: '这次要在该站点查什么（一句话）' },
        maxPages: { type: 'number', description: '页数预算，默认 30，最多 60' },
      },
    },
    async (a) => {
      const { task, startPage } = bridge.startTask({ goal: a.goal, maxPages: a.maxPages });
      return [
        taskBrief(task),
        '',
        pageBrief(startPage, { textLimit: 1200, linkLimit: 40 }),
        '',
        `下一步：用 browser_task_open 打开你想看的链接（每次最多 ${task.maxTabs} 个；跨域会弹窗确认）。`,
        '可用动作：browser_task_open / browser_task_act（next=翻页, click i=<编号>, scroll dir=down|up）/ browser_task_read / browser_task_finish（结束并取回全部结果）。',
      ].join('\n');
    },
  );

  register('browser_task_open',
    '在用户浏览器里打开若干相关页面（后台标签页）并抓回只读快照。同站直接打开；跨域会让用户弹窗确认。每次最多 3 个链接。',
    {
      type: 'object', additionalProperties: false,
      properties: {
        taskId: { type: 'string', description: 'browser_task_start 返回的任务 id' },
        urls: { type: 'array', items: { type: 'string' }, description: '要打开的 http/https 链接（1–3 个，建议同站）' },
        linkLimit: { type: 'number', description: '每个页面附带多少条链接（默认 15）' },
      },
      required: ['taskId', 'urls'],
    },
    async (a) => {
      const res = await bridge.openUrls(a.taskId, a.urls);
      const task = bridge._task(a.taskId);
      const lines = [`任务 ${task.id} 打开结果（共 ${task.pages.length}/${task.maxPages} 页）:`];
      for (const r of res.pages) {
        if (r.error) { lines.push(`✗ ${r.url || ''} — ${r.error}`); continue; }
        const p = task.pages[r.index];
        lines.push('', pageBrief(p, { textLimit: 900, linkLimit: Math.min(Number(a.linkLimit) || 15, 40) }));
      }
      lines.push('', '下一步：继续 browser_task_open 扩大范围，或用 browser_task_act next 翻页，完成后 browser_task_finish 取回汇总。');
      return lines.join('\n');
    },
  );

  register('browser_task_act',
    '在任务已打开的页面上执行只读动作：next=点下一页/加载更多，click i=<元素编号>=点击链接或按钮，scroll=滚动。写操作（提交/保存/删除/支付等）与跨域跳转会弹窗让用户确认，被拒则返回失败。',
    {
      type: 'object', additionalProperties: false,
      properties: {
        taskId: { type: 'string', description: '任务 id' },
        action: { type: 'string', enum: ['next', 'click', 'scroll'], description: '动作类型' },
        i: { type: 'number', description: 'click 时的元素编号（来自页面链接/控件列表的 [i]）' },
        dir: { type: 'string', enum: ['down', 'up'], description: 'scroll 方向，默认 down' },
        pageIndex: { type: 'number', description: '在任务第几页上操作（默认最近打开的页）' },
      },
      required: ['taskId', 'action'],
    },
    async (a) => {
      const res = await bridge.act(a.taskId, {
        pageIndex: a.pageIndex, action: a.action, i: a.i, dir: a.dir,
      });
      const p = res.page;
      return [
        `动作 ${a.action} 完成（页面${res.navigated ? '已跳转' : '已更新'}）`,
        pageBrief(p, { textLimit: 1200, linkLimit: 20 }),
      ].join('\n');
    },
  );

  register('browser_task_read',
    '读取任务中某一页的正文与表格（较长，按需调用）。不传 pageIndex 时返回任务概览。',
    {
      type: 'object', additionalProperties: false,
      properties: {
        taskId: { type: 'string', description: '任务 id' },
        pageIndex: { type: 'number', description: '页索引（从 0 开始）' },
        textLimit: { type: 'number', description: '正文字符上限，默认 8000，最多 30000' },
      },
      required: ['taskId'],
    },
    async (a) => {
      const r = bridge.readTask(a.taskId, { pageIndex: a.pageIndex });
      if (!r.page) {
        const t = bridge._task(a.taskId);
        return taskBrief(t);
      }
      return pageFull(r.page, { textLimit: Math.min(Math.max(Number(a.textLimit) || 8000, 500), 30000) });
    },
  );

  register('browser_task_finish',
    '结束任务并返回全部已采集页面的汇总（每页标题/URL/正文摘录/表格），供你在 DSH 对话里向用户交付结论。调用后任务关闭。',
    {
      type: 'object', additionalProperties: false,
      properties: {
        taskId: { type: 'string', description: '任务 id' },
      },
      required: ['taskId'],
    },
    async (a) => {
      const task = bridge.finishTask(a.taskId);
      const lines = [taskBrief(task), ''];
      for (const p of task.pages) {
        lines.push(pageBrief(p, { textLimit: 700, linkLimit: 0 }));
        lines.push('');
      }
      lines.push('任务已结束。请基于以上内容给出结论，并在回答里附上来源 URL。');
      return lines.join('\n');
    },
  );

  register('browser_task_cancel',
    '取消任务（用户叫停或任务无法继续时调用），返回任务状态。',
    {
      type: 'object', additionalProperties: false,
      properties: {
        taskId: { type: 'string', description: '任务 id' },
      },
      required: ['taskId'],
    },
    async (a) => {
      const task = bridge.cancelTask(a.taskId);
      return taskBrief(task);
    },
  );
}

export default { name, inject, apply };
