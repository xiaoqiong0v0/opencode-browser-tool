# 2.0 架构：Electron / Chromium 单引擎分层

> **定位**：本文是 2.0 的架构契约：分层边界、接口契约、依赖规则与可检查点。命令清单与对外行为以项目根 `README.md` 和 `src/index.ts` 的 `COMMANDS` 为真源；异步/并发契约见 [ASYNC.md](./ASYNC.md)；运行时选型决策见 [adr/0001-electron-runtime.md](./adr/0001-electron-runtime.md)；落地状态见 [implementation.md](./implementation.md)。

## 1. 目标与硬边界

2.0 只保留 **Electron / Chromium 单引擎**。这不是「多引擎取长补短」，而是用一套引擎把平台差异压到打包层。

| 项 | 2.0 口径 |
| --- | --- |
| 渲染引擎 | Electron 内置 Chromium，唯一引擎 |
| 控制通道 | CDP（Chromium DevTools Protocol），唯一页面控制入口 |
| 进程模型 | **每个 opencode 会话一个 Electron 主进程 + 独立 `--user-data-dir`** |
| 平台 | Windows / Linux 以 zip 分发；macOS 不在 2.0 分发范围 |
| 对外协议 | 命令集、i18n、会话路由、看门狗、下载版本旁文件保持兼容；2.0 迁移不增删命令（条数与清单以 `COMMANDS` 为真源） |
| 降级策略 | **不保留** WebKitGTK / WKWebView / Firefox / 注入式 DOM 兜底；无能力即明确报错 |

**2.0 删除项**：

| 删除项 | 原因 |
| --- | --- |
| WebKitGTK / WKWebView 分支 | 无统一 CDP，平台能力与坐标系长期分叉 |
| Firefox 支持 | 引擎协议与 Chromium 不一致，无法共用 Driver |
| `gdk_event_put` / DOM 合成事件等降级通道 | 结果不可信，模型无法判断「成功」是否真实发生 |
| 页面注入桥（`window.__btPage` / beacon 回传） | 页面事件由 Electron 主进程直接产生，不需要注入 |
| Linux console 猴补注入 | 统一走 CDP `Runtime` / `Log` |
| `cfg(target_os = "linux")` 式引擎分支 | 平台差异只允许留在打包与窗口壳 |

**2.0 成功判据**：

1. 同一条命令在 Windows/Linux 走同一条 Driver 路径，不存在按平台选择引擎的分支。
2. Ops 层可用假 Driver 完整单测，测试进程不加载 Electron。
3. UI 层不出现任何 CDP 符号；Driver 层不出现面板/批注等领域词。
4. 任何不可用能力返回明确错误码，不返回「降级成功」的模糊结果。

## 2. 分层总览

依赖只允许单向向下；UI 是 Transport 的旁路消费者，不得反向依赖 Ops/Driver。

```text
┌──────────────────── ① Tool 层（TS 插件 src/）────────────────────┐
│ argv 解析 / 参数校验 / i18n / 输出格式化 / 会话路由              │
└──────────────────────────────┬───────────────────────────────────┘
                               │ HTTP + x-bt-token
┌──────────────────────────────▼───────────────────────────────────┐
│ ② Transport 层                                                    │
│ HTTP server / 鉴权 / notify / 会话目录 / 版本旁文件               │
│ 视图 API：/api/panel/*、/api/overlay/*                            │
└──────────────────────────────┬───────────────────────────────────┘
                               │ 命令调用（不跨层反射）
┌──────────────────────────────▼───────────────────────────────────┐
│ ③ Ops 层                                                          │
│ 命令语义 / selector / 可视中心 / 动作批次 / 批注记录 /           │
│ 注入规则 / 下载历史 / 日志分组                                    │
└──────────────────────────────┬───────────────────────────────────┘
                               │ Driver 接口（唯一引擎入口）
┌──────────────────────────────▼───────────────────────────────────┐
│ ④ Driver / Engine 层                                              │
│ CDP：鼠标/触摸/滚轮/键盘/截图/evaluate/console/network/           │
│ 下载/标签页/拦截式拖拽；Electron 原生下载与会话事件               │
└──────────────────────────────┬───────────────────────────────────┘
                               │
┌──────────────────────────────▼───────────────────────────────────┐
│ Chromium（Electron 内置）                                         │
└──────────────────────────────────────────────────────────────────┘

⑤ UI 层（React 19 + Vite 宿主页：页面 / 覆盖层 / 面板）
       └── 只经 ② 暴露的 /api/panel/*、/api/overlay/* 与窗口壳 IPC 交互
```

**允许的依赖边**：

```text
Tool      → Transport
Transport → Ops
Ops       → Driver（接口）
Driver    → Chromium / Electron 原生能力
UI        → Transport（仅视图 API）
任意层    → shared（日志、错误码、类型、配置读取）
```

**禁止的依赖边**：

```text
Driver    → Ops / Transport / UI / Tool
Ops       → Transport / UI / Tool
Transport → UI / Tool
Tool      → Ops / Driver / UI
UI        → Ops / Driver / Tool
```

`shared` 只允许放无状态工具：日志、错误码、纯类型、配置读取、字符串安全化。**不得**放浏览器状态、命令语义、CDP 调用或窗口对象。

## 3. 分层契约

### 3.1 ① Tool 层（TS 插件 `src/`）

| 项 | 内容 |
| --- | --- |
| 职责 | 接收模型参数；解析/校验 argv；i18n；把结果格式化成模型可读文本；按会话路由到对应实例；把错误脱敏后返回 |
| 不做 | 不持有浏览器/标签页状态；不直接调用 CDP；不启动/杀死 Electron；不读写会话数据目录；不实现命令语义 |
| 输入 | `{ command, argv, sessionId, workspaceDir, locale }` |
| 输出 | 字符串结果，或「文本 + 附件」；失败返回错误码与脱敏文案 |

```text
interface ToolRuntime {
  run(command: CommandId, argv: string[], session: SessionId): Promise<ToolResult>
}

ToolResult =
  | { text: string }
  | { text: string, attachments: Attachment[] }

Attachment = { type: "image" | "file", mime: string, dataUrl: string }
```

**硬规则**：

- 命令表、帮助、示例、i18n 键必须由同一张 `COMMANDS` 表派生；新增命令只改 Tool 层表项 + i18n + 输出格式。
- 模型可见文本统一走 `sanitizeForModel`；绝对路径、令牌、脚本内容不得进入输出。
- 工具返回值必须是字符串（或宿主支持的附件结构）；结构化数据由 Tool 层 `JSON.stringify` 或格式化，不由宿主猜。
- 会话路由只认归并后的 browser key；`--private-session` 在参数层消费，不进入命令业务参数。

### 3.2 ② Transport 层

| 项 | 内容 |
| --- | --- |
| 职责 | 回环 HTTP server；令牌与 Origin 校验；请求/响应包络；notify 投递；会话数据目录与版本旁文件；向 UI 暴露 `/api/panel/*` 与 `/api/overlay/*` |
| 不做 | 不解析 selector；不决定点击/拖拽/滚动怎么做；不直接调 CDP；不渲染 UI；不持有命令业务状态 |
| 输入 | HTTP 请求（方法、路径、头、JSON body）或 notify 回调 |
| 输出 | 统一包络；notify 只投递最小提示，不回传大内容 |

```text
interface TransportServer {
  start(spec: InstanceSpec): Promise<Endpoint>
  stop(): Promise<void>
  onNotify(handler: (sid: SessionId, count: number) => void): void
}

InstanceSpec = {
  session: SessionId
  dataDir: string
  token: string
  viewRoot: string
}

Envelope<T> =
  | { success: true, data: T }
  | { success: false, error: string, code?: string }
```

**HTTP 契约**：

| 路径 | 用途 | 约束 |
| --- | --- | --- |
| `POST /api/<command>` | 插件命令入口 | `x-bt-token` 必填；返回 `Envelope` |
| `POST /api/panel/<action>` | 面板视图专用 | 只暴露面板需要的状态与动作；不转发任意命令 |
| `POST /api/overlay/<action>` | 覆盖层专用 | 命中测试、批注草稿提交、取消；不暴露页面控制 |
| `POST /notify/<sid>` | 插件通知入口 | 只传最小 `{count}`；先写响应再触发 drain |

**硬规则**：

- 鉴权判定顺序固定：精确豁免路径 → Origin 白名单 → `OPTIONS` 预检 → 令牌 → body 解析。2.0 不再需要页面注入回传端点，豁免面必须收缩到「视图自身」或归零。
- 面板/覆盖层 Origin 只允许精确匹配；CORS 只对白名单回显，永不通配 `*`。
- 令牌在实例创建期确定，随实例不可变；只记前缀/长度，不记完整值。
- 会话目录与版本旁文件由 Transport 管理；Ops/Driver 不拼接磁盘路径。
- 每个请求都有超时与取消入口；取消必须传递到 Ops/Driver，不得只断开 HTTP 连接。

### 3.3 ③ Ops 层

| 项 | 内容 |
| --- | --- |
| 职责 | 命令语义：selector 解析、可视中心、动作批次、输入时序、批注/截图记录、注入规则、下载历史、日志缓冲与分组、错误分类 |
| 不做 | 不出现 CDP 符号（`Input.` / `Page.` / `Network.` 等）；不出现 Electron 类型；不处理 HTTP/鉴权；不做 i18n |
| 输入 | `CommandId` + 已解析参数 + `OpsContext`（含 Driver、会话存储、时钟、日志） |
| 输出 | `Json` 结果或明确错误；所有状态变化可被单测观察 |

```text
interface Ops {
  execute(command: CommandId, args: ParsedArgs, ctx: OpsContext): Promise<Json>
}

OpsContext = {
  session: SessionId
  driver: Driver   // 接口定义见 §3.4
  storage: SessionStorage
  clock: Clock
  logger: Logger
}
```

**硬规则**：

- Ops 只依赖 Driver **接口**；CI 单测注入假 Driver，测试进程不加载 Electron。
- 一个命令对应一个 Ops 入口；命令内部的平台差异必须为零。确实需要平台差异时，放到打包/窗口壳，不放到命令语义。
- 有状态序列（拖拽、触摸点集、按键、注入执行）用显式状态机表达；先校验、后发事件；`finally` 清理按键/触摸点/拖拽拦截。
- 所有「等待某个页面状态」的操作必须有有界超时，并如实报告「已发生/未发生」，不把超时包装成成功。
- 记录/队列上限、去重键、终态 sticky 等规则集中在 Ops，不散落到 Transport 或 UI。

### 3.4 ④ Driver / Engine 层

| 项 | 内容 |
| --- | --- |
| 职责 | 封装 CDP 与 Electron 原生能力：标签页目标、鼠标/触摸/滚轮/键盘、截图、evaluate、console/network 事件、下载、文件上传、可访问性树、拦截式拖拽、DevTools |
| 不做 | 不出现「批注 / 面板 / 覆盖层 / 注入规则 / 下载历史」等领域词；不做权限策略、重试策略、文案格式化；不持有会话路由 |
| 输入 | Driver 接口调用（目标 tab、坐标、脚本、选项） |
| 输出 | 原始引擎结果：JSON 值、PNG 字节、事件流、下载句柄、明确错误 |

```text
interface Driver {
  target(tab: TabRef): TargetDriver
  tabs: TabDriver
  events: EventSource
  downloads: DownloadDriver
}

interface TargetDriver {
  input: InputDriver
  viewport: ViewportDriver
  evaluate(script: string, opts: EvalOptions): Promise<Json>
  screenshot(opts: ScreenshotOptions): Promise<Uint8Array>
  accessibility(opts: AxOptions): Promise<AxNode>
  files: FileDriver
}

interface InputDriver {
  mouse(event: MouseEvent): Promise<void>
  wheel(event: WheelEvent): Promise<void>
  touch(event: TouchEvent): Promise<void>
  key(event: KeyEvent): Promise<void>
  insertText(text: string): Promise<void>
  interceptDrag(opts: DragOptions): Promise<DragSession>
}
```

**硬规则**：

- 所有 CDP 命令名只能出现在 Driver 层；其它层只能看到语义化方法。
- 每个 CDP 调用都带超时与取消；取消后必须清理该调用的输入状态。
- 不做「CDP 失败后改用 DOM/JS」的隐式降级；失败原样返回，由 Ops 决定是否重试或报错。
- 页面不注入常驻脚本；导航/标题/加载/console/network 事件由 Electron/CDP 事件产生。
- Driver 的公开接口与 Electron 版本解耦；升级 Electron 只改 Driver 实现。

### 3.5 ⑤ UI 层（Electron 单宿主页 + `frontend/`）

| 项 | 内容 |
| --- | --- |
| 职责 | 单 BrowserWindow 宿主页（`bt-ui://app`）内渲染工具栏 / 页面容器 / 覆盖层 / 面板；窗口壳（最小化/关闭/拖拽）；调用 Transport 的视图 API 获取状态和提交动作 |
| 渲染层 | **React 19 + Vite + TypeScript**（`frontend/` 唯一 UI 源）：入口 `frontend/index.html` + `frontend/src/main.tsx`；组件在 `frontend/src/components/`（`Toolbar`/`TabStrip`/`AddressBar`/`ActionsBar`/`Panel`/`RecordList`/`DownloadList`/`DevicePanel`/`Overlay`/`Toast`/`Scrim`），状态 hooks 在 `frontend/src/hooks/`，`window.bt` 封装在 `frontend/src/api/bt.ts`，样式在 `frontend/src/styles/` |
| 构建 | `npm --prefix frontend run build`（Vite）→ `frontend/dist/`（`index.html` + `assets/*`）；`npm run build:frontend` 含安装依赖；`electron/ui/protocol.ts` 经 `bt-ui://app` 提供（`/` → `index.html`，`/assets/*` 按扩展名白名单 + containment 校验） |
| preload | `electron/ui/preload-panel.ts` 暴露 `window.bt`（契约不变），并负责 `<webview>` 的创建/切换/关闭与覆盖层/面板 DOM 类的同步；React 只渲染 `#guest` 容器 |
| 不做 | 不出现 CDP 符号；不读文件系统；不 spawn 进程；不实现命令语义；不直接 import Ops/Driver/Tool |
| 输入 | 用户点击/输入/鼠标事件；Transport 推送的视图状态 |
| 输出 | 视图 API 请求；窗口壳 IPC；本地渲染状态 |

```text
interface PanelBridge {
  state(): Promise<PanelState>
  send(recordIds: RecordId[]): Promise<SendResult>
  setDownloadDir(path: string): Promise<DirResult>
  deleteRecord(recordId: RecordId): Promise<void>
}

interface OverlayBridge {
  hitTest(point: Point): Promise<ElementHit>
  commit(draft: AnnotationDraft): Promise<RecordId>
  cancel(): Promise<void>
}
```

**硬规则**：

- 页面视图必须开启 `contextIsolation`、关闭 `nodeIntegration`；不向页面注入桥。
- 覆盖层透明、无边框；普通模式鼠标穿透，批注模式拦截鼠标；模式切换由 UI 本地状态驱动，结果经视图 API 提交。
- 面板与覆盖层只通过 Transport 的 `/api/panel/*`、`/api/overlay/*` 读写业务状态；窗口壳 IPC 只做窗口控制，不承载命令语义。
- UI 可以缓存展示状态，但不得成为业务真源；刷新/重连后以 Transport 返回为准。
- 前端构建产物只来自 `frontend/`（Vite 构建）；不在运行时拼 HTML 或注入远程脚本；`electron/ui/` 不放静态 HTML。

## 4. 依赖规则与自动检查

| 规则 | 判定标准 | 检查方式 |
| --- | --- | --- |
| R1 只允许单向向下 | 不存在 `driver → ops/transport/ui/tool`、`ops → transport/ui/tool`、`transport → ui/tool`、`tool → ops/driver/ui`、`ui → ops/driver/tool` 的 import | 依赖图脚本（见下） |
| R2 UI 无 CDP | UI 目录不出现 `Input.` / `Page.` / `Network.` / `Runtime.` / `Emulation.` / `Target.` / `Accessibility.` 等 CDP 符号 | ripgrep |
| R3 Driver 无领域词 | Driver 目录不出现 `annotat` / `panel` / `overlay` / `inject` / `record` / `download-history` / `批注` / `面板` 等领域词 | ripgrep |
| R4 Ops 无 Electron/CDP | Ops 目录不 import `electron`，不出现 `webContents` / `debugger` / `BrowserWindow` / CDP 命令名 | ripgrep |
| R5 Tool 不越层 | Tool 目录不 import Ops/Driver/UI，不出现 CDP 命令名 | ripgrep + 依赖图 |
| R6 Ops 假 Driver 单测 | Ops 单测注入 `FakeDriver`，测试进程不加载 Electron | 测试脚本 + import 检查 |
| R7 无平台引擎分支 | Ops/Driver/Transport/UI 不出现 `target_os` / `process.platform` / `darwin` / `win32` 的引擎选择分支；窗口壳平台差异只允许集中在 `electron/ui/platform/` 并登记例外 | ripgrep（排除 `electron/ui/platform/`） |
| R8 无注入式降级 | 各层不出现 `executeJavaScript` 常驻桥、`sendBeacon` 回传、DOM 合成事件兜底 | ripgrep |

**ripgrep 检查（人工/CI 均可直接跑）**：

```bash
# R2：UI 层不得出现 CDP 符号
rg -n '\b(Input|Page|Network|Runtime|DOM|Emulation|Target|Accessibility|Browser)\.[A-Za-z]' electron/ui frontend/src

# R3：Driver 层不得出现领域词
rg -ni 'annotat|panel|overlay|inject|record|download-history|批注|面板' electron/driver

# R4：Ops 层不得直接依赖 Electron / CDP
rg -n "from ['\"]electron['\"]|webContents|debugger\.|BrowserWindow|\b(Input|Page|Network|Runtime|Emulation|Target)\.[A-Za-z]" electron/ops

# R5：Tool 层不得越过 Transport
rg -n "from ['\"].*/(ops|driver|ui)/" src

# R7：引擎/语义层不得按平台选路
rg -n 'target_os|process\.platform|darwin|win32' electron/ops electron/driver electron/transport frontend/src

# R8：不得恢复注入式降级
rg -n 'sendBeacon|__btPage|addScriptToEvaluateOnNewDocument|executeJavaScript\(' electron/ops electron/driver frontend/src
```

> 目录名以 2.0 落地代码为准；`layers.json` 是唯一映射源。规则本身不随目录改名而变。

**依赖图脚本（2.0 落地时新增）**：

| 项 | 约定 |
| --- | --- |
| 脚本 | `scripts/check-layering.mjs`，读取 `layers.json`（层 → 目录 glob） |
| 能力 | 解析 TS import/require；构建层间依赖图；命中禁止边即退出码 1，并打印 `source → target` 与文件位置 |
| 命令 | `npm run check:layering`；CI 必须执行 |
| 编辑器快速反馈 | ESLint `no-restricted-imports` 按目录配置禁止跨层 import；与脚本共用 `layers.json` |
| 例外 | 只允许 `shared` 被任意层依赖；平台/打包脚本不在五层内，不计入依赖图 |

**「Ops 用假 Driver 单测」的落地**：

- `electron/ops/**/*.test.ts` 只能 import `FakeDriver`（记录调用、可编排返回值/错误），不得 import `electron`。
- CI 检查：Ops 测试目录出现 `from "electron"` 即失败；`FakeDriver` 覆盖 Driver 接口全部方法。
- 关键状态机（拖拽批次、触摸点集、注入执行、下载终态）必须有「成功 / 超时 / 取消 / 异常」四类用例。

## 5. 现状与 2.0 的差距

> 现状按迁移前的 Tauri 代码统计；2.0 的验收标准是「这些差距全部消失，且检查规则为 0 命中」。

| 差距 | 现状 | 2.0 消除方式 | 验收 |
| --- | --- | --- | --- |
| UI ↔ control 双向耦合 | 各约 10 处：`ui/` 调 `control::` 10 个调用点；`control/` 反向 import/调用 `ui::` 16 个点（按耦合面归并约 10 组） | UI 只依赖 Transport 视图 API；页面/覆盖层/面板不再持有引擎对象 | R1/R2 通过；`ui` 无 `control` import |
| `drag.rs` 语义与派发混在一起 | 动作批次解析、可视中心计算、CDP 拖拽派发、事件订阅同处一文件 | 拆成 Ops 的「批次状态机 + 几何/可视中心」与 Driver 的「鼠标/拖拽派发」；Ops 用假 Driver 单测 | 批次状态机单测覆盖；Driver 无 `record/annotation` 词 |
| 38 处 `cfg(target_os = "linux")` | 集中在 `control/` + `ui/`：输入、截图、事件、布局各一套分支 | 单引擎后引擎/语义层为 0；平台差异只留在打包与窗口壳 | R7 命中为 0（`control/` + `ui/` 对应层） |
| 多引擎与注入式降级 | WebView2 / WebKitGTK / WKWebView；GDK、DOM 合成事件、console 猴补 | 统一 Chromium + CDP；失败明确报错；删除全部降级通道 | R8 命中为 0；无平台引擎选择分支 |
| Transport 与 Ops 混层 | HTTP 分发与命令语义同处一个大服务模块；路径判断直接决定业务分支 | Transport 只做包络/鉴权/视图 API；命令语义进 Ops；端点只做参数转发 | Transport 无 selector/动作代码；Ops 无 HTTP 类型 |
| UI 状态真源在 Rust 主进程 | 面板/覆盖层/工具栏通过 Tauri `invoke` 与 Rust 状态交互；前端缓存与主进程状态双写 | UI 只读视图 API；业务真源在 Ops/Transport；前端缓存可丢弃 | 刷新/重连后状态一致；UI 无业务写入口 |
| 平台专用下载/日志回调 | WebView2 `DownloadStarting` / WebKit `Download`；Linux console 注入回传 | 下载统一进 Driver；console/network 统一 CDP；历史持久化归 Ops | 两端同一命令同一路径；无注入端点 |

## 6. 并发与生命周期

> 完整交互点表见 [ASYNC.md](./ASYNC.md) 的 2.0 节；这里只给分层视角的模型。

| 对象 | 模型 | 关键约束 |
| --- | --- | --- |
| Electron 主进程 | 每会话一个；Node 单事件循环 | 所有会话状态只在主进程内；渲染进程不直接改业务状态 |
| 渲染进程 | 页面 / 覆盖层 / 面板各一块 WebContents | 页面沙箱；覆盖层透明；面板/覆盖层只经视图 API |
| Driver 调用 | 每个 target 一条命令通道；有状态序列串行 | 读可并发；输入序列必须 FIFO；取消要清理按键/触摸点/拖拽 |
| 请求取消 | 每个请求带超时 + 取消信号 | Transport 断开不能只丢连接；Ops/Driver 必须收到取消 |
| 会话回收 | 关闭状态机 | 标记关闭 → 停接新请求 → 取消在途 → 落盘下载历史 → 关视图 → 释放 profile → 按需删目录 |
| 通知投递 | 插件侧 FIFO worker | 同会话串行 drain；重试有上限；失败不阻塞工具成功 |
| 下载 | 单写者 + 事件合并 | 终态 sticky；进行中不淘汰；历史原子写 |

**生命周期顺序**：

```text
spawn → 传 token / dataDir / viewRoot → 等 ready → 注册 notify
     → 接受命令 → 会话删除/关闭 → 取消在途 → flush → 关窗 → 释放 profile
     → （仅会话删除）删除数据目录
```

**不做**：连接层错误后自动重开、关闭后隐式复活、后台定时轮询页面、用 UI 存活状态判断业务状态。

## 7. 分发

| 项 | 2.0 口径 |
| --- | --- |
| 构建产物 | Windows / Linux 便携 zip；解压即用；不含 WebKitGTK/GTK 系统库依赖 |
| 插件获取 | 首次使用后台下载 → 校验 `SHA256SUMS` → 解压到插件数据目录 → 写版本旁文件 |
| 原子性 | 下载到 `.part`；解压到临时目录；校验通过后原子替换；跨进程锁去重 |
| 旁文件 | 与可执行文件同目录；记录 `tag` / `asset` / `sha256` / `size` / `downloadedAt` / `sourceUrl` / `runtime` |
| 版本策略 | 产物 tag 与插件版本的推导规则以 `package.json` 和 Release 流程为真源；文档不写死版本号 |
| 本地开发 | 优先 `BT_SHELL_PATH`；其次本地构建目录；最后下载缓存 |

## 8. 扩展点

### 8.1 新增一条命令

| 层 | 要改什么 | 不要改什么 |
| --- | --- | --- |
| Tool | `COMMANDS` 表项、参数校验、i18n、输出格式 | 不写 CDP/HTTP 细节 |
| Transport | 仅在需要新端点时加路由与包络；复用既有 `/api/<command>` 时不动 | 不写命令语义 |
| Ops | 新增命令入口与状态机；复用 Driver 现有方法 | 不出现平台分支 |
| Driver | **仅当现有能力不足**时新增语义化方法 | 不出现命令名/面板词 |
| UI | 仅当命令需要用户可见入口时加按钮/视图 | 不直接调 Ops/Driver |

### 8.2 新增一个能力（以「录音」为例）

录音不是一条命令那么简单，按能力落层：

| 层 | 落点 | 说明 |
| --- | --- | --- |
| Tool | `record` 命令：`start` / `stop` / `status`；i18n；输出文件路径/时长 | 只做参数与文案 |
| Transport | `/api/record/*` 或复用 `/api/<command>`；`/api/panel/*` 暴露状态 | 只做鉴权、包络、状态查询 |
| Ops | 录音会话状态机：开始/停止/超时/取消；文件命名与落盘策略；权限拒绝的错误分类 | 不出现 CDP 命令名 |
| Driver | 若用页面 `MediaRecorder`：提供 `evaluate` + 下载/文件落盘原语；若用原生采集：新增 `audioCapture` 语义方法 | 只封装引擎能力，不做业务策略 |
| UI | 面板录音按钮、状态指示、停止入口 | 不直接读麦克风或写文件 |

**判定口诀**：参数与文案在 Tool；鉴权与包络在 Transport；流程与策略在 Ops；引擎原语在 Driver；用户入口在 UI。任何一层都不跨过 Driver 直接操控 Chromium。

## 9. 验收清单

- [ ] R1–R8 全部为 0 命中；`npm run check:layering` 通过。
- [ ] Ops 单测使用假 Driver，覆盖成功/超时/取消/异常；测试进程不加载 Electron。
- [ ] UI 层无 CDP 符号，Driver 层无领域词。
- [ ] Windows / Linux 同一命令走同一 Driver 路径；无平台引擎分支。
- [ ] 页面无注入桥；console/network 事件全部来自 CDP/Electron 事件。
- [ ] 关闭/删除会话不自动重开；下载历史在退出前落盘。
- [ ] 命令条数与清单以 `COMMANDS` 为真源，文档不另行维护数字。
