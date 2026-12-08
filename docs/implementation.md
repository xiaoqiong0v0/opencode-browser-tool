# 2.0 实现说明

> **定位**：本文写 2.0（Electron / Chromium 单引擎）的实现口径与判定标准，不记录版本流水账。分层契约见 [architecture.md](./architecture.md)，选型决策见 [adr/0001-electron-runtime.md](./adr/0001-electron-runtime.md)，并发契约见 [ASYNC.md](./ASYNC.md)。
>
> **真源**：命令清单与条数以 `src/index.ts` 的 `COMMANDS` 为准；配置项与默认值以 `src/config/index.ts` 为准；协议端点以 Transport 路由表为准。本文不重复维护会变的数字。

## 1. 运行形态

| 项 | 2.0 口径 |
| --- | --- |
| 进程 | **每个 opencode 会话一个 Electron 主进程**；不共享窗口、标签、登录态 |
| 数据隔离 | 每个会话独立 `--user-data-dir`；cookie / localStorage / 缓存互不污染 |
| 启动 | 首次工具调用懒启动；插件 spawn 时传令牌、数据目录、视图根目录 |
| 端点 | Transport 只绑回环地址；令牌随实例创建，运行期不可变 |
| 就绪 | 插件轮询就绪后再注册 notify；就绪前不宣称实例可用 |
| 关闭 | 先请求优雅关闭，再有界等待，最后只结束**本实例自己的**进程；绝不按名杀 |
| 纯查询 | `get_browser_status` 只探测已有实例，不 spawn |
| 附着模式 | 外部已运行实例由环境变量指定；**不 spawn、不 kill、不隔离**；令牌由环境变量提供 |
| 标题 | 优先会话标题，取不到回退会话标识；解析有界超时，不阻塞启动 |

**关闭后不自动重开**：手动关窗、进程被杀、连接层失败都只标记实例死亡，后续工具调用明确报「已关闭」，由用户显式打开。启动中的实例被关闭时，启动链完成后自查并自毁刚起的进程，且不复活。

**已知代价**：每会话一个 Electron 进程组，内存随会话数增长。缓解手段是懒启动、会话回收、限制并发实例；idle TTL 回收属于后续批次。

## 2. 会话路由与隔离

### 2.1 注册表与并发启动

| 状态 | 作用 | 约束 |
| --- | --- | --- |
| `instances: Map<sid, Instance>` | 会话 → 实例 | 只按注册表句柄/PID 操作，不按进程名 |
| `starting: Map<sid, Promise>` | 并发启动合流 | 同一 sid 只 spawn 一次；完成后清理 |
| `closedSids: Set<sid>` | 关闭意图 | 关闭优先；启动完成若已置位则自毁 |
| attach notify 去重 | 附着模式 notify 注册 | 同一 `baseUrl + sid` 共享一次请求；成功才记为已注册 |

**错误分类**：连接层错误（端口无人监听、进程已死）与业务错误（服务端 `success:false`）、鉴权错误（401/403）、协议错误（非 JSON）分开处理。只有连接层错误才标记实例死亡；业务错误保持实例存活。

### 2.2 会话树归并

task 子代理也是会话。直接用子会话 id 作路由键会多开窗口、丢登录态，因此按以下规则归并：

| 规则 | 行为 |
| --- | --- |
| 默认 | 沿父链向上找到根会话，主子共用同一实例与数据目录 |
| 私有 | `--private-session` 标记该会话为私有，不向上归并 |
| 缓存 | 只缓存**成功解析**的结果；失败/超时/成环/超限回退原 id，下次重试 |
| 同步兜底 | 同步路由键取「已解析的根，否则原 id」，避免阻塞，也避免把已解析会话拉回子会话 |
| 删除 | `forget(sid)` 清理自身缓存、私有标记及映射到该 sid 的后代条目 |
| 标题 | 用归并后的根会话标题 |

**sid 来源**：工具入参显式 `_sessionId` → 请求体 → 钩子/事件缓存 → 兜底桶。`client.session.list()` 在真实插件进程里可能返回空包络，**不作为可靠来源**；取标题只用按 id 查询。

### 2.3 数据目录

| 目录 | 用途 |
| --- | --- |
| `sessions/<profile>/<sid>` | 每会话 Electron profile（`--user-data-dir`） |
| `sessions/<profile>/<sid>/tmp` | 截图等会话临时产物 |
| `sessions/<profile>/<sid>/inject/rules.json` | 持久注入规则 |
| `sessions/<profile>/<sid>/downloads` | 默认下载目录（模板可配） |
| `sessions/<profile>/<sid>/download-history.json` | 下载历史 |
| `sessions/<profile>/<sid>/download-dir.txt` | 下载目录覆盖 |

- `<profile>` 由 `profile --set` 决定，只影响后续新会话；运行中的实例不切换。
- `@file:` 与工作区文件读取统一做 containment 校验；不解析符号链接，调用方只能传路径字符串。
- 会话临时产物不落全局 `tmp/`，避免跨会话互相覆盖。

### 2.4 会话删除回收

`sessions.deleted` 事件按归并后的 key 分支：

| 分支 | 行为 |
| --- | --- |
| 根 / 无父 / 私有会话 | 关闭实例 → 清关闭标记 → 清 attach notify → 删除该 sid 的数据目录 |
| 子会话 | 只清该子会话的关闭标记与 attach notify；**不关根实例、不删根目录** |
| 无实例 | 直接返回，**绝不因删除而 spawn** |

**安全约束**：sid 必须匹配允许的字符集；目标必须在 sessions 根之内，且不等于 sessions 根或 profile 根；profile 目录永不删除。删除失败只记日志，可在有界延迟后重试一次；定时器不拖住进程退出。

### 2.5 看门狗

- 插件初始化时启动，卸载时停止（幂等）。
- 周期探测注册表中的实例；同一实例连续失败达到阈值才判定不可用，避免单次抖动误杀。
- 判定后记录 pid/端口/最近命令（脱敏截断），调用既有死亡标记回收；下次工具调用按现有逻辑自然重开。
- 附着实例只告警一次、不 kill；启动中的实例跳过；可通过配置关闭。
- 探测只读，但判定死亡后会写注册表；与卸载并发的在途探测只删注册项/关会话，不重建实例。

### 2.6 生命周期

```text
懒启动 → 分配端口/令牌 → spawn Electron → 等就绪 → 注册 notify → 接受命令
关闭 → 标记 closed → 请求优雅关闭 → 有界等待 → 结束本实例 → 清注册表
会话删除 → 按根/子分支回收 → 按需删数据目录
卸载 → 关闭所有实例（不清会话树缓存，进程退出自然消失）
```

## 3. Transport

### 3.1 包络与端点

所有插件命令走统一包络：

```text
{ success: true, data: ... } | { success: false, error: string, code?: string }
```

| 端点组 | 用途 | 调用者 |
| --- | --- | --- |
| `POST /api/<command>` | 命令入口 | Tool 层 HTTP 客户端 |
| `POST /api/panel/<action>` | 面板状态与动作 | 面板视图 |
| `POST /api/overlay/<action>` | 命中测试、批注草稿、取消 | 覆盖层视图 |
| `POST /notify/<sid>` | 插件通知 | Electron 主进程 |

**2.0 不再需要**页面注入回传端点（SPA 路由/标题/图标、console 注入）；这些事件由 Electron 主进程或 CDP 直接产生，鉴权面相应收缩。

### 3.2 鉴权

| 项 | 口径 |
| --- | --- |
| 令牌来源 | 启动参数 → 环境变量 → 随机生成；附着模式只从环境变量取 |
| 生命周期 | 实例创建期确定，随实例不可变；端口重试沿用同一令牌 |
| 传输 | 所有非豁免请求带 `x-bt-token`；比较用常量时间 |
| Origin | 只允许精确匹配的视图 origin；其它带 Origin 的请求拒绝 |
| CORS | 只对白名单 origin 回显，永不通配 `*`；预检无状态 |
| 判定顺序 | 精确豁免 → Origin → 预检 → 令牌 → body |
| 日志 | 只记来源/前缀/长度，绝不记完整令牌 |

**401 / 403 语义**：都表示确定性鉴权失败，不回显期望令牌；前端据此提示重新附着或检查令牌，而不是不断重试。

### 3.3 视图 API

- `/api/panel/*` 与 `/api/overlay/*` 只暴露视图需要的状态与动作，**不转发任意命令**。
- 面板不能借视图 API 调 CDP、读文件、spawn；覆盖层不能借视图 API 改页面内容。
- 视图 API 与命令 API 共用包络、令牌与超时；错误文案经过脱敏。
- 窗口壳 IPC（最小化/关闭/拖拽）不属于 Transport，不得承载业务状态。

### 3.4 通知投递

- shell 把未发送记录标记后，只向插件投递最小提示；大内容由插件 drain 拉取。
- 插件侧单线程 FIFO：首发 + 有限重试 + 单次超时；严格保序，不并发。
- 同一会话 drain 重入直接返回；失败不阻塞工具调用成功。
- 通知地址在 spawn 时传入，就绪后兜底注册；注册失败延迟重试一次，仍失败只记日志。

### 3.5 错误与超时

| 类型 | 判定 | 调用方策略 |
| --- | --- | --- |
| `ok` | 传输成功且 `success:true` | 取 data |
| `server` | 服务端明确 `success:false` | 抛业务错误（脱敏后给模型） |
| `auth` | HTTP 401/403 | 确定性失败，提示令牌/附着问题 |
| `transport` | fetch 抛错或超时 | 包装为连接错误，供上层判死 |
| `badjson` | 有 HTTP 响应但非 JSON | 协议异常，**不判死** |

- 连接错误优先按错误类型判断，其次看 `cause.code`，最后才用文案兜底；不能只靠字符串猜。
- 超时有合法区间；超界钳制并回显提示；未传时用服务端默认值（以常量为准）。
- 每个请求都有取消入口；取消必须传到 Ops/Driver，不能只断开连接。

### 3.6 模型可见文本脱敏

`sanitizeForModel` 是统一出口：

- 先保护 URL，再掩码 Windows 盘符路径、UNC、POSIX 绝对路径；`/api/*`、`/notify/*` 保留。
- 末尾按上限截断；幂等。
- 调用点：服务端错误文本、工具层参数错误、读文件失败、命令失败、二进制/包下载原因、日志输出。

### 3.7 日志纪律

- 插件侧统一走公共 logger，**禁止用 `console.*` 往 stdout/stderr 打**（会污染 opencode TUI）；只有独立 CLI 的 `isMain` 守卫内例外。
- Electron 主进程的 stdout/stderr 由插件转发进 logger；否则 release 形态下日志不可见。
- 日志里的令牌只留来源/前缀/长度；命令参数中的 `--value` / `--script` / `--token` / `--password` 输出前脱敏并截断，原文只留在内存环形缓冲，供看门狗诊断。

## 4. Ops

### 4.1 命令分发

- `COMMANDS` 是唯一命令表；帮助、示例、`DESC_INDEX`、i18n 键都从它派生。
- 参数层负责：flag 解析、数值转换、未知 flag 拒绝、`@file:` 解析、全局 `--private-session` 消费。
- Tool 层负责：校验、i18n、输出格式化；命令语义在 Ops。
- 工具返回值必须是字符串（或宿主支持的附件结构）；结构化结果由 Tool 层格式化。

### 4.2 Selector 与可视中心

| 场景 | 规则 |
| --- | --- |
| 元素操作前 | 先校验存在；需要滚动时滚到稳定位置，再重测 rect |
| 可视中心 | 元素 rect ∩ 所有可滚动祖先 clientRect ∩ 视口；交集为空/宽高 ≤ 0 时**在发事件前**报错 |
| 禁止 | 不用连续 `scrollIntoView` 互相覆盖；不把「已滚动」当成「已就绪」 |
| 截图 | 完全在视口内走常规 clip；超出视口走越界截取；坐标系由 Driver 统一换算 |
| 失败 | 明确报 `source/target center not visible (<selector>)`，不静默点击 (0,0) |

### 4.3 动作批次与拖拽

- 批次动作：`press` / `move` / `scroll` / `wait` / `release`；单次调用内顺序执行，**无跨命令状态**。
- 解析阶段拒绝 `click` / `type` 等未知动作，并做状态机校验：press 前不能 move/scroll/release；release 后不能继续动作；批次必须以 `release` 收尾。
- 执行器 `try/finally` 释放按键/触摸并关闭拦截；异常/取消也清理（错误路径不产生错位 `drop`）。
- `press`/`sourcePoint` 必须落在视口内；`move`/`release` 允许越界。
- 拦截式拖拽：Driver 先订阅 `Input.dragIntercepted` 再开启 `Input.setInterceptDrags`，等真实拦截数据后派发 `dragEnter`/`dragOver`/`drop`；超时明确报「未开始拖拽」。`Input.setInterceptDrags` 在 Electron 45 + `<webview>` guest 实测可用（`tests/e2e/p2-batch4.mjs` 断言页面收到 `dragstart`/`drop`）。
- 鼠标与触摸共用坐标/批次语义；触摸点集以 `up` 收尾，点 id 跨步骤保持；导航后触摸仿真缓存失效，下次触摸重新启用。

### 4.4 输入与 `type`

`type` 的语义是「向当前焦点插入文本」，不是替换：

| 步骤 | 规则 |
| --- | --- |
| 校验 | 文本非空；有 UTF-8 字节上限；超限在动页面之前报错 |
| 聚焦 | 有 `selector` 时先聚焦并校验 `activeElement`；元素不存在/不可聚焦明确报错 |
| 插入 | 整段插入，**不清空**已有内容；触发浏览器默认行为 |
| 回车 | 仅 `--enter` 时补发 |
| 并发 | 无跨请求互斥；同一页面并发两次 `type` 的交错由调用方串行 `await` 避免 |

`fill` 仍是替换语义（清空后写入并读回校验）；`press_key` 仍是一次一个键。三者不要混用。

### 4.5 `evaluate` 多项执行

- 位置参数 = 有序执行项：`@file:<path>` 读文件，其余当内联 JS；`--script` 保持单项旧行为。
- 严格串行：前一项 settle 后才发下一项；默认遇错即停，`--continue-on-error` 才继续。
- 文件项在执行任何脚本前全部预检；单文件与单次合计有上限；越界路径直接拒绝且不读取。
- 输出：首行汇总（总项数/成功/失败/停止或继续），每条一行；多行结果折叠、超长截断；失败文案脱敏。
- `--timeout` 逐项生效；钳制提示追加在报告末尾。

### 4.6 持久注入规则（inject）

| 项 | 口径 |
| --- | --- |
| 存储 | `sessions/<profile>/<sid>/inject/rules.json`；临时文件 + rename 原子替换 |
| 结构 | 规则含 id/match/enabled/order/items/last/failStreak |
| 上限 | 规则数、单条 items 字节、全部字节均有上限；超限拒绝 |
| 触发 | 文档加载完成 → 取当前 URL → 命中 `enabled` 规则按 `order` 升序 |
| 执行 | 每个 tab 单批、逐条串行；单条有超时；同一 label 重入跳过 |
| 失败 | 不阻塞页面加载、不向页面抛异常；连续失败达到阈值自动禁用 |
| 端点 | `POST /api/inject/rules`（增删改查/启停）、`POST /api/inject/test`（只算不执行） |

插件侧只做参数与格式化，不直接读写规则文件；文件写入由 Transport/存储层负责。

### 4.7 批注 / 截图记录

- 记录表有上限，超出丢最旧；`index` 取自当前最后一条 +1，不按长度推算（删除末尾后可能复用）。
- 发送只标记 `sent`，不清空记录；面板按未发送过滤。
- 待发送队列只追加、按记录 `index` 去重、有上限（超出丢最旧）；旧实现覆盖会丢未 drain 的批次。
- 列表接口默认只回 `hasImage`，不回 base64；要图必须显式请求并落盘到会话临时目录。
- 发送时只发文本；截图以工具结果附件交付，图片本身不经 `session.prompt` 的 `image/*` part。
- 面板删除/清空只作用于未发送记录；改完数据后锁外发事件，绝不持锁广播。

### 4.8 console / network 日志

| 项 | 口径 |
| --- | --- |
| 来源 | 统一 CDP：console 用 `Runtime`/`Log`，network 用 `Network`；无页面注入 |
| 归属 | 按 tab 归属，跨导航保留；关闭 tab/会话释放 |
| 预算 | 字节预算可配；超预算丢最旧并累加 `dropped`；预算跨 tab 共享 |
| 聚合 | console 按 `level+msg+phase+source+tab` 连续合并；network 按 key + 时间窗合并；`group=key` 忽略时间，`none` 逐条 |
| phase | `load` / `interactive` / `action:<cmd>`；文档加载期间 `load` 优先；动作窗口结束后有宽限 |
| 过滤 | 浏览器内部日志默认不返回，显式 `includeInternal` 才显示 |
| 脱敏 | `Authorization`/`Cookie`/`Set-Cookie` 默认打码；只有显式 `--reveal-secrets` 且同时开 headers 才回原值 |
| 输出 | console 带 level/count/phase/source；network 带 method/url/status/type/duration/failure/phase；URL 去 scheme/同源简化，超长保留 host + 末尾 |

`--tab` 统一为 0 基索引，与 `list_tabs` 输出一致；不暴露内部 id。

### 4.9 下载

| 项 | 口径 |
| --- | --- |
| 采集 | Driver 封装 Electron 下载事件（进度/终态/取消）；Ops 维护记录与历史 |
| 状态 | `progress` / `completed` / `failed` / `canceled`；终态 sticky，取消优先于采集层回调 |
| 记录 | id/url/filename/path/totalBytes/receivedBytes/state/error/startedAt/kind |
| 取消 | 只接受进行中的 id；非进行中明确报错；进行中不淘汰 |
| 删除 | `delete` 独占：先移除记录再删文件；进行中拒绝；文件不存在/删除失败仍算记录已删 |
| 目录 | 默认模板 + 占位符；插件展开后传 `--download-dir`；`download-dir.txt` 持久化覆盖；非绝对路径/盘符根/系统目录拒绝 |
| 历史 | `<sessionDataDir>/download-history.json`；条目数组；启动回填；`progress` 残留置 `failed`（interrupted by restart）；原子写；退出前 flush |
| 分组 | 按记录登记目录分组，组内按开始时间倒序；每组保留最近 N 条已完成记录，N 由配置决定 |
| 另存为 | 右键另存为/整页另存统一进 Driver，记录 `kind`（`save-as` / `save-page`）；没有对应能力时明确报错 |

**历史写入**：变更计数 + 防抖；后台线程定期检查，静默足够久才写；持续进度刷新时按上限兜底；退出强制 flush；临时文件 + rename，进程被杀不留半截 JSON。

### 4.10 P2 第一批（输入类命令）落地状态

已落地：`fill` / `clear` / `select` / `hover` / `press-key` / `type` / `scroll` / `scroll-to-element` / `element-state` / `dropdown-options` / `iframe-click` / `iframe-fill` / `visible-html` / `upload-file` / `accessibility` / `wait-for-selector`。语义沿用 1.x，引擎侧换成 Electron 原语。

| 项 | 口径 |
| --- | --- |
| 文本/按键 | `<webview>` 下 CDP `Input.insertText` / `Input.dispatchKeyEvent` 实测无效（`activeElement` 已指向目标、`document.hasFocus()` 为 true 也不落字），改用 `webContents.insertText` / `webContents.sendInputEvent`（keyDown → char → keyUp，`char` 是否带上由键定义决定） |
| 鼠标/滚轮 | 仍走 CDP `Input.dispatchMouseEvent`（含 `mouseWheel`）；实测正常 |
| 焦点 | 不做焦点仿真（不注入模拟 focus 的补丁、不依赖窗口前台）；文本/按键因此不受窗口焦点影响 |
| iframe | 子 frame 用 `Page.createIsolatedWorld` + 隔离世界上下文求值；主世界滚动只是尽力而为，iframe 是否存在以 `frames.resolve` 为准（缺失时透出它的 `iframe not found` 文案） |
| 坐标 | 子 frame 内取可见中心 + `elementFromPoint` 命中测试，换算到顶层视口坐标后发鼠标事件；被遮挡则在发事件前报错 |
| 验证 | `npm run test:ops`（假 Driver）与 `tests/e2e/p2-batch1.mjs`（真 Electron + 真页面）双绿；`p1-smoke` 仍绿 |

**结论**：`<webview>` 宿主下「键盘/文本走 CDP」这条假设不成立，已在 Driver 层改为 Electron 原生 API；CDP 只保留鼠标/滚轮/截图/evaluate/事件流等实测可用的能力。

### 4.11 P2 第二批（标签 / 流 / 下载 / 导航）落地状态

已落地：`tabs` / `tabs-new` / `tabs-switch` / `tabs-close` / `click-switch-tab` / `network-logs` / `expect-response` / `assert-response` / `downloads` / `download-dir` / `go-back` / `go-forward` / `reload`（13 条命令，语义沿用 1.x：0 基索引、切换不重载、有界等待新 tab）。

| 项 | 口径 |
| --- | --- |
| 页面载体 | **宿主页 `<webview>`**：宿主渲染进程维护多个 `<webview>`，同一时刻只显示一个（其余 `display:none`，webContents 保留，切回不重载）。主进程经 `webContents.fromId(guestId)` 拿到 guest 做 CDP attach 与原生输入；**不再使用 `WebContentsView`**（它是原生层，永远压在宿主 DOM 之上，会盖住覆盖层/面板） |
| 标签 IPC | 主进程 → 宿主页：`create` / `activate` / `close`；guest 由主进程 `did-attach-webview` 事件按创建顺序配对，再 `webContents.fromId(guest.id)` 接管（隔离世界下 `getWebContentsId()` 不可靠，不作为真源）。契约在 `electron/shared/ipc.ts`；宿主侧 DOM 逻辑在 `electron/ui/preload-panel.ts`；主进程桥与标签状态在 `electron/driver/tabs.ts` |
| 层级 | 覆盖层/面板继续是宿主 DOM 兄弟节点，天然位于页面之上；非激活 `<webview>` 只 `display:none`，不需要原生视图栈操作 |
| 下载 | 仍由 `persist:bt-page` session 的 `will-download` 采集；`will-attach-webview` 强制同一 partition，避免 webview 与下载采集分属两个 session |
| 流 | console / network 缓冲改为 Ops 侧字节预算（**跨 tab 共享一份总额**）、按 tab 归属、burst/key/none 聚合、出口脱敏；`expect_response` 只记录匹配起点，`assert_response` 优先用自带 pattern、否则复用 `expect_response` 记录的模式（复用的模式只消费一次），两者都没有时明确返回 `matched:false`（`no pattern provided`） |
| 验证 | `npm run test:ops`（假 Driver，含 `p2-batch2.test.ts`）与 `tests/e2e/p2-batch2.mjs`（真 Electron + 真页面）双绿；`p1-smoke` / `p2-batch1` 仍绿 |

### 4.12 P2 第三批 A（窗口 / 设备 / 注入 / 媒体）落地状态

已落地 10 条命令：`open_window` / `close` / `resize` / `set_device` / `custom_user_agent` / `devtools` / `inject` / `fake_audio` / `fake_video` / `show_notification`；语义对齐 1.x，并由 `tests/e2e/p2-batch3a.mjs` 真机覆盖。

| 项 | 口径 |
| --- | --- |
| 窗口尺寸 | `resize` 的宽高是**内容区（视口）**尺寸：窗口高 = 内容高 + 工具栏 72；内容区下限 360×360，超出屏幕工作区时按工作区钳制，返回 `content` / `window` / `clamped` / `screenClamped` 实际值 |
| 设备预设 | 与 1.x `devices::apply` 同语义：**改窗口内容区到预设尺寸 + 覆盖/恢复 UA**，不用 CDP 视口模拟。`innerWidth/innerHeight` 因此始终等于预设（被下限/工作区钳制时回填实际值并报 `screenClamped`）；`set_device` 与 `resize` 共用同一套窗口口径，不再出现 guest 视口与 `<webview>` 元素尺寸不一致 |
| 页面载体回归 | `<webview>` 是替换元素，内部 iframe 靠自带 `display:flex` 撑满；激活标签时**不能**写 `display:block`（会让 guest 视口高度永远停在 150px）。非激活标签保持 `display:none`，激活时恢复默认 display（`electron/ui/preload-panel.ts:activateTab`） |
| `close` | 关闭**窗口**但不退出进程：先 flush 下载历史、释放 Driver，再销毁窗口；此后命令统一报 `Browser is closed. Call open_window to open it first, then retry.`。`open_window` 已开则聚焦，关闭后重建窗口/Driver/Ops |
| UA | `custom_user_agent` / 设备预设走 `Network.setUserAgentOverride`，对**后续导航**生效；设备预设 `ua=null` 时写空串恢复默认 |
| DevTools | Electron 原生 `openDevTools({mode:"detach"})`；打开前 detach CDP，关闭后重新 attach + 重订阅事件，`supported` 如实返回 |
| 注入规则 | 触发点 = guest `did-finish-load`（`electron/driver/page-load.ts`，R3 命名：Driver 层不出现领域词 `inject`）；每个 URL 取命中 `enabled` 规则按 `order` 升序，**每 tab 单批**串行、单条 15s 预算；失败只写 `last` / `failStreak`，连续 3 次自动 `enabled=false`；`rules.json` 临时文件 + `rename` 原子写，执行后重读再写回，避免覆盖端点增删改 |
| 媒体 | `fake_audio` / `fake_video` 只能走启动开关（Chromium 只在进程启动时读取）：运行期调用持久化 `media/config.json` 并返回「已配置，需重启实例生效」；启动参数已启用同 kind 时返回 `active:true` |
| 提示 | `show_notification` 由宿主页 `bt:notice` 通道渲染 toast，`type` 缺省 `ok`，不解析文案 |

**验证**：`npm run test:ops`（假 Driver）、`tests/e2e/p2-batch3a.mjs`（10 条命令、独立端口 + 独立 user-data-dir，按 PID 收尾）、`p2-batch2` / `p2-batch1` / `p1-smoke` 与两套 `tsc --noEmit` 全绿。

### 4.13 P2 第三批 B（面板 / 批注 / 覆盖层 + frontend 迁移）落地状态

视图 API 13 条：`/api/annotate/{toggle,state,records,note,delete,clear,send,consume-sent}`、`/api/panel/{state,cmd}`、`/api/overlay/{mode,state,notify}`；由 `tests/e2e/p2-batch3b.mjs` 真机覆盖。

| 项 | 口径 |
| --- | --- |
| 记录状态机 | 上限 200（超出丢最旧）；`index` 单调（取当前最后一条 +1，删除末尾记录后可能复用）；发送**只标记 `sent`、不清表**，列表/发送一律只取未发送；待发送队列上限 500、按 `index` 去重、只追加不覆盖（旧实现覆盖会丢未 drain 的批次）；删除/清空只作用于未发送记录（已发送给明确错误）；备注允许改已发送记录 |
| 面板推送 | 主进程写完状态后**在同步块之外**推 `PANEL_CHANGED_CHANNEL`（载荷只有 `panel_open`）；宿主页收到事件才按需拉一次 `/api/panel/state`，records/modes 各自按签名去重，并发拉取合并为「一次在途 + 一次补拉」；**不再常驻 500ms 轮询** |
| 保底轮询 | 只为 `tabs-changed` / `downloads-changed` 启动（1s）：无订阅者不建定时器，订阅者全部取消即停表；records / annotate 状态只走主进程推送 |
| frontend 迁移 | `frontend/src` 已无 Tauri API（`@tauri-apps/api` 依赖与 `invoke`/`listen` 导入全部移除）；`bt-api.ts` 对齐 invoke/listen/emit 形状并转发 `window.bt`，未注入时明确报错（`BT_UI_BRIDGE_MISSING`），不静默降级 |
| legacy 例外 | `frontend/src/page-bridge.ts` 已删，`layers.json` 的 legacy 白名单随之移除；R8 现在零例外 |
| 验证 | `npm run test:ops`（含 `p2-batch3b.test.ts` 假 Driver 用例）、`tests/e2e/p2-batch3b.mjs`（独立端口 + 独立 user-data-dir，按 PID 收尾）、`p2-batch2` / `p2-batch1` / `p1-smoke`、两套 `tsc --noEmit`、`npm test` 与 `frontend` 构建全绿 |

### 4.14 窗口遮挡导致的输入失效（自动化场景必读）

| 项 | 口径 |
| --- | --- |
| 现象 | 窗口被其它窗口盖住（自动化时终端常在前台）后，页面 `document.visibilityState` 变成 `hidden`；CDP `Input.dispatchMouseEvent` 的按下/抬起被**静默丢弃**（只剩 `mouseMoved` 生效），命令返回成功但页面毫无反应；窗口重新回到前台后 `visibilityState` 也不恢复 |
| 根因 | Windows 原生遮挡检测（`CalculateNativeWinOcclusion`）把被遮挡窗口判定为不可见页，叠加 Chromium 后台页节流（定时器/输入调度降速） |
| 修复 | 进程启动即加开关 `--disable-backgrounding-occluded-windows`、`--disable-renderer-backgrounding`、`--disable-features=CalculateNativeWinOcclusion`（`electron/main.ts:applyAutomationSwitches`）；宿主窗口与 guest 的 `webPreferences.backgroundThrottling=false`（`electron/main/window.ts`，guest 在 `will-attach-webview` 内设置） |
| 影响面 | 自动化场景**必须**禁用遮挡节流：任何「窗口被别的窗口盖住」的用例（CI、后台跑 E2E、用户切走窗口）都会踩到；只关宿主不够，guest 也要关 |
| 验证 | 置顶无边框窗体完全覆盖应用窗口（`WindowFromPoint` 命中覆盖窗体）后连续 6 轮：`visibilityState` 恒为 `visible`、`document.hidden=false`，CDP 点击与原生按键 6/6 生效 |

## 5. Driver

Driver 是唯一引擎入口，内部同时封装 CDP 与 Electron 原生会话能力；对外只暴露语义化方法。

| 能力 | 实现口径 |
| --- | --- |
| 标签页 | 每标签一个宿主页 `<webview>`（guest WebContents）；主进程经 `webContents.fromId` 接管；切换只切 `display`、不重载；关闭由宿主页移除元素释放；新窗口请求转新标签并去重 |
| 鼠标/滚轮 | CDP `Input.dispatchMouseEvent` / `Input.dispatchMouseWheelEvent` |
| 触摸 | CDP `Emulation.setTouchEmulationEnabled` + `Input.dispatchTouchEvent`；每页一次启用，导航后失效重开 |
| 键盘/文本 | Electron 原生 `webContents.sendInputEvent` / `webContents.insertText`（`<webview>` 下 CDP `Input.dispatchKeyEvent` / `Input.insertText` 实测不落页面，见 4.10） |
| 截图 | CDP `Page.captureScreenshot`；支持 clip 与越界截取；坐标系由 Driver 换算 |
| evaluate | CDP `Runtime.evaluate`，按值返回；脚本结果统一 JSON 化 |
| console/network | CDP 事件流；按 tab 归属，转发给 Ops 缓冲 |
| 下载 | Electron 下载事件 / `DownloadItem`；进度、取消、保存路径、终态 |
| 文件上传 | CDP `DOM.setFileInputFiles` |
| 可访问性树 | CDP `Accessibility.getFullAXTree`；过滤无名容器但透传子树 |
| 拖拽 | CDP `Input.setInterceptDrags` + `Input.dragIntercepted` + `Input.dispatchDragEvent`；**Electron 45 + `<webview>` guest 实测整条拦截链路可用**（E2E `p2-batch4` 断言 `dragstart`/`drop`，无需替代投递方案） |
| DevTools | Electron 原生打开/关闭；状态如实返回，不谎报 |

**硬规则**：

- 所有 CDP 命令名只出现在 Driver；Ops/UI/Transport 不出现 `Input.`/`Page.` 等符号。
- 不做隐式降级：CDP 失败就返回失败；需要 DOM 兜底时由 Ops 显式决定，且结果标注可信度（2.0 默认不做）。
- 每个 Driver 调用带超时/取消；取消后清理按键、鼠标按钮、触摸点、拖拽拦截。
- 页面不注入常驻脚本；导航、标题、图标、加载状态由 Electron 主进程事件产生。

## 6. UI

| 视图 | 职责 | 交互边界 |
| --- | --- | --- |
| 页面 | 宿主页内的 `<webview>` 渲染目标网页 | 沙箱；`contextIsolation` 开、`nodeIntegration` 关；无注入桥；覆盖层/面板是宿主 DOM，位于页面之上 |
| 覆盖层 | 透明叠加；批注/截图选区；高亮 | 普通模式鼠标穿透，批注模式拦截；只调 `/api/overlay/*` |
| 面板 | AI 功能区/配置/下载/记录列表 | 只调 `/api/panel/*`；不直接读文件或调 CDP |

- 窗口壳（最小化/关闭/拖拽/置顶）走 Electron 窗口 IPC；不承载命令语义。
- 前端构建产物只来自 `frontend/`；不在运行时拼 HTML 或注入远程脚本。
- 视图可以缓存展示状态，但业务真源在 Ops/Transport；刷新/重连后以服务端为准。
- 面板/覆盖层的请求按请求 id 采纳最新结果；慢响应回来直接丢弃，不覆盖新状态。
- 覆盖层的命中测试由 Driver 提供 `elementFromPoint` 语义；覆盖层只拿结果，不执行 CDP。

## 7. 分发与版本

| 项 | 口径 |
| --- | --- |
| 产物 | Windows / Linux 便携 zip；解压即用；不含系统 WebView 依赖 |
| 下载 | 插件启动后台下载；系统 `curl` 优先，回退 Node fetch；遵循代理环境变量 |
| 校验 | 已安装（旁文件 + exe 大小匹配）直接就绪、不联网；需要下载时才拉 `SHA256SUMS`，校验通过才替换；取不到校验和即失败 |
| 原子 | 下载到 `.part`；解压到临时目录；校验后 rename 替换 |
| 并发 | 同进程共享 Promise；跨进程锁（持锁每 60s 心跳续期）；10 分钟无心跳的陈旧锁可接管；抢不到则有界等待复用 |
| 旁文件 | 与可执行文件同目录；固定路径就地覆盖，不按插件版本建目录；记录 tag/asset/sha256/size/executableSize/downloadedAt/sourceUrl/runtime |
| 版本 | 产物只挂在对应发布 tag；插件版本到二进制 tag 的推导以发布流程为准；文档不写死 |
| 本地开发 | `BT_SHELL_PATH` 优先；其次本地构建目录；最后下载缓存；选中的路径与来源写日志 |
| 回退 | `BT_SHELL_PATH` 指向最后一版 Tauri 外壳；协议兼容，UI 形态不同 |

**Windows 文件锁**：插件持有外壳可执行文件期间不能替换二进制；部署新版本必须先退出 opencode，确认子进程退出后再替换。构建失败不要依赖旧产物。

### 7.1 P3 落地：打包结构与插件侧下载解压

**打包（`electron-builder.yml` + `scripts/package.mjs`）**

- 目标：`zip`，Windows `win-x64` / Linux `linux-x64`；不签名、不做安装器、不做自动更新。
- 应用入口：根 `package.json` 的 `main` 仍是插件入口；Electron 入口通过 `extraMetadata.main` 指向
  `electron/dist/main.cjs`，不改插件发布元数据。
- 包内结构：`app.asar`（`electron/dist/**` + `package.json`）、`resources/frontend/dist/**`（`extraResources`）、
  应用根的可执行文件（Windows `bt-shell.exe` / Linux `bt-shell`）。`node_modules` 不打入（main/preload 已由 esbuild 全量打包）。
- 本地 Electron 走 `electronDist: node_modules/electron/dist`，打包不联网下载 Electron。
- 一键：`npm run package`（electron build → frontend build → electron-builder）；校验：`npm run verify:package`
  （解压 → 可执行文件 / `resources/app.asar` / `resources/frontend/dist` / 体积 / sha256）；实跑：`npm run test:e2e:p3`
  （解压产物起实例，跑 status/evaluate/navigate/screenshot，并用 `BT_UI_SELFTEST=1` 验证 `bt-ui://` 静态资源与 preload 从 asar 加载）。

**插件侧（`src/binary.ts` + `src/util/unzip.ts`）**

| 步骤 | 落点 / 行为 |
| --- | --- |
| 校验源 | 需要下载/校验时才拉 `<base>/v<tag>/SHA256SUMS`；`sha256` 与 `size` 都指**压缩包**，不是解压后的 exe；清单只保证完整性、不是签名 |
| 幂等 / 离线 | 旁文件 `runtime === "electron"`、`tag`/`sha256` 合法、可执行文件大小 = `executableSize` → 直接 ready（不拉 SUMS）；不匹配才进入下载 |
| 下载 | `<pluginDataDir>/<triple>/electron.zip.part`；fetch 优先，失败回退系统 curl（代理环境） |
| 锁 | `<pluginDataDir>/<triple>/electron.lock`；`wx` 原子创建，持锁每 60s touch 心跳，10 分钟无心跳可接管，抢不到则有界等待（60s） |
| 解压 | 纯 Node（`zlib` 流式 inflate；中央目录取大小/偏移）；支持 stored/deflate；拒绝绝对路径与 `..`；单条目/总量上限按**实际写出字节**计数（超限即中止并删半截文件），并校验实际字节数 = 声明值 |
| 替换 | 解压到同盘 `<triple>/.extract-<pid>-<ts>` → 找可执行文件所在根 → 旧运行时改名为备份 → `rename` 新目录 → 删备份（失败回滚；删不掉只记日志，启动时清理遗留 `.old-*`） |
| 旁文件 | `<triple>/electron/bt-shell.version.json`；保留旧旁文件未知字段，`runtime`/`archive`/`executable`/`executableSize` 为 2.0 新增 |
| 回退 | 旧 Tauri 可执行文件与旧旁文件不删除；`BT_SHELL_PATH` 最高优先；`BT_SHELL_VERSION` 可指定旧 tag（tag 变化触发重下） |

**asar 加载**：`bt-ui://` 协议仍用 `net.fetch(file://<staticDir>)`；`staticDir` 位于 `app.asar` 内。打包后由
`BT_UI_SELFTEST=1` 在宿主页 `fetch("bt-ui://app")` / `fetch("bt-ui://app/panel-ui.js")` 并检查 `window.bt`，
结果写入 `<user-data-dir>/ui-selftest.json`（Windows GUI 进程 stdout 可能不被父进程捕获）。

**已知边界**：Windows 上运行时目录内的 exe 被正在运行的实例占用时，目录 rename 会失败；代码明确报错
「请先关闭 bt-shell」，不做半吊子覆盖。

## 8. 验证

| 层 | 验证方式 | 通过标准 |
| --- | --- | --- |
| Tool | 单测 + i18n parity | zh/en 键集合一致；参数校验/输出格式覆盖 |
| Transport | 端点矩阵测试 | 鉴权顺序、包络、超时、取消、notify 保序通过 |
| Ops | 假 Driver 单测 | 成功/超时/取消/异常四类用例；不加载 Electron |
| Driver | 契约测试 | CDP 方法映射、坐标换算、事件归属、取消清理通过 |
| UI | 视图 API 契约测试 | 不出现 CDP 符号；刷新后状态一致 |
| 分层 | `npm run check:layering` | R1–R8 零命中 |
| 平台 | Windows / Linux smoke | 启动、查询、截图、标签、下载、注入、关闭全通过 |
| 回退 | 旧外壳演练 | 四条基础命令通过 |

**测试可信度红线**：不写假测试、不改测试迁就实现。Ops 单测必须真的换掉 Driver；UI 测试不得靠截图「看起来对」代替契约断言。

## 9. 边界与待办

- macOS 不在 2.0 分发范围；不保留 WKWebView 分支。
- Linux 沙箱、系统库、Wayland/X11、输入法、HiDPI 需要单独打包批次给出可复验清单；本文不写死发行版与库版本。
- 每会话进程的内存上限、idle TTL 回收、并发实例上限属于后续批次。
- 附着模式不提供会话隔离；所有 sid 共用外部实例与令牌，队列全局共享。
- 旧配置文件里的废弃参数（如按浏览器类型/会话隔离开关）自然忽略，不报错、不生效。
- 下载历史、注入规则、日志缓冲的上限与预算以常量为准；调整时同步 ASYNC 与测试。

## 10. P4 验收（2.0 收口）

> 本节记录 2026-12-08 的 P4 全量复跑结果。数字由实际命令产出；E2E 均为独立端口 + 独立 `--user-data-dir`，结束按 PID（`taskkill /T`）回收。版本号未改动、未提交。

### 10.1 全量门禁

| 门禁 | 命令 | 结果 |
| --- | --- | --- |
| 分层 | `node scripts/check-layering.mjs` | 0 violation，98 个文件 |
| Ops 单测 | `npm run test:ops` | 122 passed / 0 failed（≈2.63s） |
| 插件单测 | `npm test` | 156 passed / 0 failed（≈1.60s） |
| 类型（根） | `npx tsc --noEmit` | exit 0 |
| 类型（Electron） | `npx tsc -p electron/tsconfig.json --noEmit` | exit 0 |
| 前端构建 | `frontend: npm run build` | exit 0 |

### 10.2 E2E 断言数与耗时

| 用例 | 断言数 | 耗时 |
| --- | --- | --- |
| `p1-smoke` | 37 | 2.39s |
| `p2-batch1` | 90 | 3.97s |
| `p2-batch2` | 85 | 3.82s |
| `p2-batch3a` | 56 | 2.73s |
| `p2-batch3b` | 52 | 5.89s |
| `p2-batch4`（拖拽/触摸） | 27 | ~4s |
| `p3-package`（`--rebuild`） | 16 | 62.95s |
| `p4-rollback`（1.16.0 旧外壳） | 9 | 3.66s |

- `p3-package` 产物：`release/bt-shell-1.16.0-win-x64.zip`，146.63 MiB，sha256 `7c740f5e…add0e`。
- `p2-batch3b` 的「面板缩略图刷新」断言存在竞态：首轮在 `shot-save` 后只等元素出现、未等 `src` 更新，偶发 1 次失败；随后两轮均 52 断言全过。属测试时序鲁棒性问题（不是产品逻辑回归），已记入 10.5。

### 10.3 回退演练（E2E-P4-R1..R4）

脚本：`tests/e2e/p4-rollback.mjs`。用 1.16.0 的旧 Tauri 外壳跑四条基础命令，全部通过：

| 步骤 | 断言 |
| --- | --- |
| R1 | `/api/status` HTTP 200 且 `open=true` |
| R2 | `evaluate` 返回 3；`typeof window === "object"` |
| R3 | `screenshot` 返回 `mime=image/png`、base64 以 `iVBORw0K` 开头 |
| R4 | `close` 返回 `closed=true`，且旧外壳进程退出（1.16.0 的 `/api/close` 语义） |

**本机取证**：`~/.opencode/plugins-data/opencode-browser-tool/x86_64-pc-windows-msvc/bt-shell.exe` 实际是 **1.14.0**（ProductVersion 0.14.0），不是 1.16.0；1.16.0 用 `rust/target-v112/release/bt-shell.exe`（ProductVersion 0.16.0，sha256 与 v1.16.0 发布资产 `9f99d43b…` 一致）。脚本按 ProductVersion 自动挑选 1.16.0 候选。

**回退步骤（两种方式）**

1. **`BT_SHELL_PATH`（最高优先，推荐）**：设为旧 exe 的绝对路径。插件直接 spawn 该文件，不下载、不替换；旧 Tauri 可执行文件与旧旁文件都不删除。
   ```powershell
   $env:BT_SHELL_PATH = "<旧 exe 绝对路径>"
   ```
   验证：`node tests/e2e/p4-rollback.mjs`（会读取 `BT_SHELL_PATH`）。
2. **`BT_SHELL_VERSION`（走下载/替换）**：设为旧 tag（形如 `1.16.0`，不带 `v`）。插件按 `bt-shell-<triple>.zip` 拉取该 tag 的资产，解压到 `<pluginDataDir>/<triple>/electron/` 后 spawn；`BT_SHELL_DOWNLOAD_BASE` 可指向镜像，`BT_SHELL_NO_DOWNLOAD=1` 可禁网。
   ```powershell
   $env:BT_SHELL_VERSION = "1.16.0"
   ```
   **注意**：Windows 上运行中的 exe 被实例占用时目录 rename 会失败，部署/回退前先退出 opencode 并确认子进程已退出；不要依赖旧产物。

### 10.4 命令覆盖（55 条）

脚本：`scripts/check-command-coverage.mjs`（真源：`src/index.ts` 的 `COMMANDS` 与 `electron/shared/types.ts` 的 `OPS_COMMANDS`）。

- Tool 命令：**55**；Ops 已实现：**47**；映射到 Ops：**47**；非 Ops（router/视图/插件本地）：**8**；不支持白名单：**0**。
- 差集（未实现 / 多余）：**空**。退出码 0。

### 10.5 已知差异

| 项 | 2.0 | 1.16.0（回退态） |
| --- | --- | --- |
| `close` | 只关窗、进程保留，需 `open_window` 重开 | `/api/close` 退出进程 |
| `evaluate` | 支持 `await Promise` | 不保证等待 Promise |
| 分发体积 | zip 146.63 MiB（Electron 运行时） | 单 exe ≈19 MB（依赖系统 WebView2） |
| 假媒体设备 | 仅启动开关生效，运行期返回 `requiresRestart` | 同左 |
| macOS | 不支持 | 不支持 |

- `p2-batch3b` 的缩略图刷新断言为已知时序脆弱点（见 10.2），建议后续改为等待 `src` 变化而不是只等元素出现。
