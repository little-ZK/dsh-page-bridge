# dsh-page-bridge

<img src="extension/icons/icon128.png" width="84" align="right" alt="icon" />

把**你已经登录的浏览器页面**交给 DSH：扩展一键抓取当前页 → DSH 自己打开同站链接、并行读取、翻页、汇总 → 结果回到 DSH 对话里继续聊。

- **人做**：登录、过验证码、点一下扩展图标。
- **DSH 做**：从这一页出发，识别链接、打开多个标签页、翻页、提取、汇总。
- **不碰**：账号密码、Cookie、目标站点的写入/删改。

## 界面

| 扩展弹窗（已连接 / 有待办） | 扩展弹窗（未配置） | 确认小窗 |
|---|---|---|
| <img src="docs/screenshots/popup.png" width="220" alt="popup"> | <img src="docs/screenshots/popup-unconfigured.png" width="220" alt="popup unconfigured"> | <img src="docs/screenshots/confirm.png" width="220" alt="confirm"> |

---

## 架构

```
DSH 会话（模型）
  │ 工具：browser_bridge_status / browser_page_latest / browser_task_*
  ▼
dsh-page-bridge 插件（本地桥，127.0.0.1:8765）
  ├─ HTTP POST /page/context     （备用入口，x-dsh-token）
  ├─ WS   /extension?token=...   （扩展主动连）
  ├─ 任务表 / 快照库 / 页数预算
  ▼
浏览器扩展（MV3，Chrome / Edge）
  ├─ popup      连接状态、token、抓取当前页
  ├─ background 标签页池、注入、跨域/写操作确认窗口
  ├─ content    提取（正文/链接/表格/控件）+ 只读动作（click/next/scroll）
  └─ confirm    独立小窗：允许一次 / 拒绝
```

## token 与连接方式

### token 是每个用户安装时本地随机生成的

- 仓库和 zip 里**没有** token（`data/` 不进仓库、也不进 zip），不存在所有人共用同一个 token
- 首次启动插件时，`lib/bridge.js` 的 `_loadToken()` 会检查 `<解压目录>\data\token.txt`：
  - 不存在 → `crypto.randomBytes(18).toString('hex')`，生成 36 位十六进制（144 bit 随机）写进该文件
  - 已存在且长度 ≥16 → 直接复用
- 也就是说：**每台机器、每个解压目录一份**（和 GitHub 账号无关）
- 删掉 `data/` 会重新生成 → 回扩展里重新粘贴；点「检查更新」升级时会跳过 `data/`，token 不会丢

### token 怎么和使用者的 DSH 建立连接

token 不是云服务凭证，而是**本地扩展 ↔ 本地桥的“门禁卡”**。桥由 DSH 插件在自己电脑的进程里起服务：

```
你的 DSH Desktop（进程内加载 dsh-page-bridge 插件）
   └─ apply() → new PageBridge({ port: 8765, dataDir: '<解压目录>/data' })
         └─ 只监听 127.0.0.1:8765   （HTTP + WebSocket）
                 ▲
                 │ ws://127.0.0.1:8765/extension?token=<token>
                 │ 浏览器扩展 DSH Page Bridge（background.js）
```

完整链路：

1. 装插件后重启 DSH → 插件 `apply()` 启动本地服务，创建 / 读取 `data/token.txt`
2. 你把 token 贴进扩展弹窗 → 扩展存到 `chrome.storage.local` → 用它连 `ws://127.0.0.1:8765/extension?token=…`
3. 桥在 WebSocket `upgrade` 阶段校验 query 里的 token（`timingSafeEqual` 常量时间比较）：
   - 一致 → 101 升级成功，记入在线客户端
   - 不一致 → 401，连接被拒
4. HTTP 备用入口用同一个 token（请求头 `x-dsh-token`）：`POST /page/context`、`GET /pages/latest`
5. 连上之后，DSH 里的工具（`browser_request_info`、`browser_task_*`）调用的是**进程内的桥对象**，桥再把指令经 WebSocket 发给扩展；DSH 和扩展之间不需要暴露任何公网端口

安全边界：

- 服务只绑 `127.0.0.1`，同局域网 / 公网访问不到
- token 常量时间比较，不写日志
- 扩展只申请 `127.0.0.1` / `localhost` 的 host 权限，不申请 `<all_urls>`
- 谁拿到 token 谁就能连上这个本地桥 → 当密码看待，别贴到公开的地方

> 同一台机器开两个 DSH profile 时，端口 8765 只能被一个占用，另一个会在控制台报「端口 8765 已被占用」；给第二个 profile 在 `cordis.patch.yml` 里改 `port`，扩展里的连接地址也跟着改。

## 目录

```
dsh-page-bridge/
├─ package.json            DSH 插件包（dsh.bundle.patch 指向 cordis.patch.yml）
├─ cordis.patch.yml        插件注册（port: 8765）
├─ lib/
│  ├─ index.js             插件入口：注册 10 个工具
│  ├─ bridge.js            HTTP+WS 服务、任务、预算、去重
│  ├─ ws.js                零依赖 WebSocket 服务端（RFC6455）
│  └─ format.js            面向模型的文本渲染
├─ extension/              MV3 扩展（开发者模式加载这个目录）
│  ├─ manifest.json
│  ├─ background.js
│  ├─ content.js
│  ├─ popup.html / popup.js
│  └─ confirm.html / confirm.js
├─ tools/
│  ├─ test-bridge.mjs      桥接自测（含假扩展，不需要浏览器）
│  ├─ test-plugin.mjs      插件入口自测（假 ctx）
│  └─ fixture.html         content.js 的提取/确认逻辑自测页
├─ install.ps1             把插件挂进 DSH profile
└─ data/                   运行时生成：token.txt、tasks/*.json
```

---

## 安装

> 下面用 **`<解压目录>`** 指你把这个项目放在哪，例如 `C:\Tools\dsh-page-bridge`（路径**不要含空格**更稳）。
> 这个目录需要可写：插件会把 `token.txt`、任务快照写到 `<解压目录>\data\`。

### 0. 获取代码

- **方式 A（推荐）**：到 [Releases](https://github.com/little-ZK/dsh-page-bridge/releases) 下载 `dsh-page-bridge-<版本>.zip`，解压到任意目录，例如 `<解压目录>`。解压后该目录里应直接看到 `install.ps1`、`extension\`、`lib\`。
- **方式 B**：`git clone https://github.com/little-ZK/dsh-page-bridge.git <解压目录>`

### 1. DSH 插件

在 PowerShell 里进入 `<解压目录>`，运行：

```powershell
cd <解压目录>
powershell -ExecutionPolicy Bypass -File .\install.ps1
```

脚本会自动探测 profile，顺序为：

1. `-ProfileDir` 参数
2. 环境变量 `DSH_PROFILE_DIR`
3. DSH Desktop 自己的配置：`%APPDATA%\DSH Desktop\data-directory\state.json` 的 `activeHome` + `profile-selection\state.json` 的 `active`
4. `$env:DSH_HOME\profiles\desktop` → `%USERPROFILE%\.dsh\profiles\desktop`
5. `profiles` 目录下唯一的那一个 profile

可以先看看探测结果（不改任何东西）：

```powershell
powershell -ExecutionPolicy Bypass -File .\install.ps1 -DryRun
```

探测不到（或有多个 profile）时手动指定：

```powershell
powershell -ExecutionPolicy Bypass -File .\install.ps1 -ProfileDir "C:\Users\你\.dsh\profiles\desktop"
```

脚本做的事：把**你当前的解压目录**以 `link:` 方式写进 profile 的 `dependencies`，加入 `dsh.profile.bundles`，并在 `profile\node_modules` 下建一个指向解压目录的 junction；原 `package.json` 会备份成 `package.json.bak-pagebridge-<时间>`。

**然后完全退出并重启 DSH Desktop。**

重启后检查：

```powershell
curl http://127.0.0.1:8765/health
```

返回 `{"ok":true,...}` 即插件已起。卸载：`.\install.ps1 -Uninstall`，再重启。

> 装完可以把 `<解压目录>` 挪到别处会用不了：`link:` 与 junction 都指向当时那个路径；换目录就重新跑一次 `install.ps1`。

### 2. 浏览器扩展（Chrome / Edge）

1. 打开 `chrome://extensions`（Edge 是 `edge://extensions`）
2. 打开「开发者模式」→「加载已解压的扩展程序」
3. 选 `<解压目录>\extension`

### 3. 配对

1. 打开 `<解压目录>\data\token.txt`（首次启动插件后生成）复制 token
2. 点扩展图标 → 粘贴 Token → 「保存并连接」
3. 状态变绿：已连接（同站自动点击/翻页，跨域与写操作弹窗确认）

> 换了解压目录或删了 `data\`，token 会重新生成，回扩展里重新粘贴即可。

---

## 更新

扩展弹窗最下面显示当前版本号，旁边是「检查更新」按钮：

1. 点「检查更新」→ 扩展经本地桥读取 GitHub 仓库 `main` 分支的 `package.json` 版本
2. 有新版本 → 桥下载仓库最新 zip，覆盖 `<解压目录>` 里的文件（**保留 `data/`**，token 与任务快照不丢）
3. 扩展自动重载（`chrome.runtime.reload()`）到新版本
4. 插件本体（`lib/`）的改动要**重启 DSH Desktop** 后才生效

更新失败时按钮下方会直接显示原因（没联网、GitHub 访问不通、超时等），不会破坏旧文件。

手动更新也可以：重新下载 Release 的 zip 解压覆盖（保留 `data/`），或 `git pull` 后重启 DSH 并在 `chrome://extensions` 点重载。

---

## 使用流程

1. 在 DSH 里布置任务（例：去某站查 A、B、C 三款产品的参数与价格）
2. DSH 发现要登录 → 让用户在浏览器登录并打开入口页
3. 用户点扩展图标 → **「抓取当前页面并交给 DSH」**
4. 用户回到 DSH 说一句「我交给你了 / 读这一页」（模型会调 `browser_bridge_status` → `browser_task_start`）
5. DSH 用 `browser_task_open` 打开同站链接（每次最多 3 个，后台标签页），用 `browser_task_act` 翻页/滚动/点击
6. `browser_task_finish` 收口 → 模型在对话里给出汇总 + 来源 URL
7. 继续对话，布置下一轮

跨域链接、以及任何被判为写操作的点击（提交/保存/删除/支付/登录…）会弹出一个独立确认小窗：**允许一次 / 拒绝**。拒绝则该步失败，任务继续。

### 信息需求：AI 主动要信息

当模型需要你在某个已登录页面上提供信息时，会调 `browser_request_info`：

1. 扩展弹窗的「DSH 需要你提供的信息」分区出现一条 ⏳ 需求卡片（标题 / 站点 / 需要字段）
2. 你在浏览器打开对应页面（保持登录）
3. 点卡片上的 **「拉取当前页面信息」** → 当前页与该需求绑定并回传，卡片变 ✅
4. 回到 DSH 说一声，模型调 `browser_get_info`，只按需求字段整理输出，剔除导航 / 广告 / 页脚

需求状态存在桥里，扩展重连后会自动同步（弹窗徽标显示待办数量）。

### 对话提示语（可直接用）

> 我需要你去 XXX 网站查 XXX。我已在浏览器登录并打开了入口页，点过扩展的「抓取当前页面并交给 DSH」了，你开始读吧。

---

## DSH 工具

| 工具 | 作用 |
|---|---|
| `browser_bridge_status` | 扩展是否连接、有没有待处理的起点页、进行中的任务 |
| `browser_page_latest` | 读最近一次交来的页面（摘要 + 链接 + 表格 + 控件） |
| `browser_request_info` | 把一条“信息需求”推到扩展弹窗的分区（标题 / 需要字段 / 站点） |
| `browser_get_info` | 读用户点「拉取当前页面信息」后交回的内容（按需求编号） |
| `browser_task_start` | 以交来的页面为起点建任务（goal、maxPages） |
| `browser_task_open` | 打开 1–3 个链接抓回快照（跨域弹窗） |
| `browser_task_act` | `next` 翻页 / `click i=<编号>` / `scroll`，写操作弹窗 |
| `browser_task_read` | 读某页正文（最多 30000 字）与表格 |
| `browser_task_finish` | 结束任务，返回全部页面汇总（就是交付给对话的结果） |
| `browser_task_cancel` | 取消任务 |

默认预算：每任务 30 页（可设到 60）、每次最多 3 个标签页、重复 URL 自动去重。

## 权限与确认

| 动作 | 默认 |
|---|---|
| 读取当前页 / 打开同站链接 / 翻页 / 滚动 / 展开 | 任务内自动 |
| 打开跨域链接（`browser_task_open`） | **弹窗确认** |
| 点击跨域链接或跨域跳转 | **弹窗确认** |
| 点击被判为写操作的元素（提交/保存/删除/支付/登录/注册…） | **弹窗确认（允许一次）** |
| 输入框 / 下拉框 / 文件上传 | 判为写操作，**弹窗确认**；`input[type=password]` 与 hidden 不采集 |
| 改密码、支付、删除账号等"页面内嵌危险流程" | 依赖元素文本分类识别；识别不到时仍会落进「写操作」兜底，模型侧也要求不做 |

判定的依据是元素文本与类型（`WRITE_RE` / `NEXT_RE`），**不是语义理解**：站点用奇怪文案（比如一个叫「OK」的按钮其实会删数据）时可能漏判。这是当前设计的已知边界——任务本身是只读目标，且每次新开的标签页都被抓取后原样保留，出问题关掉标签页即可。

扩展权限只要 `activeTab / scripting / storage / tabs / alarms`，`host_permissions` 只有 `127.0.0.1` 和 `localhost`；不申请 `<all_urls>`。

## 协议速查

WS（扩展 → 桥）：

```json
{ "type": "snapshot", "handoff": true, "tabId": 12, "page": { "url": "...", "title": "...", "text": "...", "links": [], "controls": [], "tables": [] } }
{ "type": "result", "requestId": "…", "ok": true, "data": { } }
```

桥 → 扩展：

```json
{ "type": "request", "requestId": "…", "action": "open", "payload": { "urls": ["…"], "allowedOrigins": ["https://site.test"], "maxTabs": 3 } }
{ "type": "request", "requestId": "…", "action": "act", "payload": { "tabId": 12, "action": "next" } }
```

HTTP（备用）：

```
GET  /health
POST /page/context     Header: x-dsh-token: <token>   Body: { "handoff": true, "page": {…} }
GET  /pages/latest     Header: x-dsh-token: <token>
```

## 配置

`cordis.patch.yml` 里可改 `port`（默认 8765）。换端口后扩展里连接地址也改成 `ws://127.0.0.1:<port>/extension`。

数据目录默认 `<解压目录>\data\`（`token.txt`、`tasks/<id>.json`、`last-task.json`）。

## 自测

```powershell
cd <解压目录>
node tools/test-bridge.mjs   # 起真实 HTTP+WS，用假扩展跑完整任务流
node tools/test-plugin.mjs   # 假 ctx 调插件入口，确认 10 个工具都注册
node tools/test-update.mjs   # 自更新：拉远端版本、下载 zip 覆盖临时副本（需联网）
```

`tools/fixture.html` 用 headless Chrome 打开可验证 content.js 的提取与确认逻辑（把路径换成你的解压目录，正斜杠）：

```powershell
& "C:\Program Files\Google\Chrome\Application\chrome.exe" --headless=new --no-sandbox --allow-file-access-from-files `
  --virtual-time-budget=6000 --dump-dom "file:///C:/Tools/dsh-page-bridge/tools/fixture.html"
```

## 排障

| 现象 | 处理 |
|---|---|
| 扩展显示「未连接」 | 先 `curl http://127.0.0.1:8765/health`；确认 DSH 已重启、token 与 `data/token.txt` 一致、端口一致 |
| 抓取报「无法注入页面」 | 当前页是 `chrome://`、扩展页或受限页；换普通 http/https 页 |
| `browser_task_open` 报「扩展未连接 / 超时」 | 看扩展徽标是否 `!`；点扩展「重新连接」；确认没有确认小窗被挡在后面 |
| 工具调用报「还没有收到起点页面」 | 用户还没点扩展的「抓取当前页面并交给 DSH」 |
| MV3 后台休眠 | 已用 `chrome.alarms` 每 30 秒唤醒重连；WS 活跃期间 SW 保持在线 |

## 已知限制

- 跨域确认、写操作确认是**独立小窗**，需要用户点一下；不做静默自动放行。
- `open` 串行打开标签页（最多 3 个），没有做真正并发；后续可提到 2–3 并发。
- 元素编号 `data-dsh-i` 是抓取时打在 DOM 上的；整页刷新后需要重新抓取，旧编号会报「未找到」而不是误点。
- 结果「回到 DSH」走的是**工具返回值进入当前对话**（模型随后给结论），不是后台往会话里塞消息。
- 不做验证码绕过、不自动登录；需要登录时停下等人接管。

## License

MIT
