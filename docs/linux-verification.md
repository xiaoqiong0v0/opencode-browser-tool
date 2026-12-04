# Kali(Linux)可信输入复验清单（1.x 档案）

> **1.x 档案（Tauri/WebKitGTK）**：2.0 起唯一引擎为 Electron/Chromium，本清单的 GDK/WebKitGTK 输入路径已废弃，仅用于迁移对照；2.0 验证口径见 [implementation.md](./implementation.md) §8 与 [architecture.md](./architecture.md)。
>
> 目的：在**真实 Linux 桌面**（GNOME/KDE，Wayland 或 X11）上复验迁移前 Linux 侧的可信输入与降级策略。
> 平台能力与降级规则见 `linux-support.md` §7；GDK `gdk_event_put` 机制与 WSLg 实测结论见 `linux-support.md` §7.2。
> 所有命令可直接照抄，只有 `<PORT>`、路径与发行版名需按环境替换。
> 一键复验：`bash tests/manual/verify-linux.sh`（自动构建+起实例+跑 15 项+打印 PASS/FAIL 报告；`--keep` 保留实例，`--no-build` 跳过构建）
>
> **验证状态**：WSLg（Kali）下该脚本连跑 5 次均 **15/15 通过**；真实 Linux 桌面待用户复验。
> §5 是**人工清单 17 项**；脚本自动覆盖其中 **15 项**（未自动化的两项：第 10 项 `select` multiple 的降级标注、第 12 项 `iframe_fill`）。

## 1. 前置依赖

系统依赖（Debian 系）：

```bash
sudo apt update && sudo apt install -y \
  libwebkit2gtk-4.1-dev libgtk-3-dev libayatana-appindicator3-dev librsvg2-dev \
  libxdo-dev libssl-dev build-essential cmake clang libclang-dev
```

Rust 工具链与固定构建目录（避免污染默认 target）：

```bash
rustc --version && cargo --version
export CARGO_TARGET_DIR="$HOME/bt-target"   # 指向你自己的构建目录,勿写死他人本机绝对路径
```

## 2. 构建

```bash
export REPO="$(git rev-parse --show-toplevel)"   # 你的 clone 根目录(Linux 路径),后续示例都用它,勿写死本机绝对路径
cd "$REPO/rust"
CARGO_TARGET_DIR=$CARGO_TARGET_DIR cargo build --release
# 期望：Finished，0 warning 0 error；产物 $CARGO_TARGET_DIR/release/bt-shell
```

> 注意：若已有正在运行的 bt-shell 占用 `rust/target/release/bt-shell.exe`，构建会报
> `failed to remove file ... (os error 5)`——关闭该实例后重跑即可（本仓库 Windows 侧遇过）。

## 3. 启动 shell

### 3.1 前置：令牌（1.10.0 起，缺失即 401）

1.10.0 起所有 `/api/*` 请求必须带请求头 **`x-bt-token`**，缺失或不匹配返回 `401 {"success":false,"error":"unauthorized"}`。令牌来源优先级（实现见 `rust/src/main.rs` 的 `resolve_auth_token`）：

1. 命令行 **`--token <hex>`**；
2. 环境变量 **`BT_SHELL_TOKEN`**；
3. 都没有 → shell 随机生成 16 字节（32 hex），并在提供 `--user-data-dir` 时写入 **`<user-data-dir>/bt-auth-token`**（Unix `chmod 600`，仅供排查；日志只打前 4 位，绝不打印全文）。

**两个精确豁免路径**：`/api/page-event`（SPA 路由/标题/图标上报）与 `/api/console-log`（1.12.0，Linux console 注入回传）——页面注入脚本运行在远程页面源下、无法持有令牌，故这两条路径跳过令牌与 `Origin` 两项校验（其余带 `Origin` 的请求一律 `403`）；两者都**只写缓冲、无敏感回读**（`/api/console-log` 另有 body ≤ 256 KiB、> 200 条/秒丢弃的限制）。本清单的手动 `curl` 均非这两个路径，**必须带令牌**；给它们带 header 无害。

复验时先固定一个令牌，起 shell 与后续请求共用同一值：

```bash
export T="${BT_SHELL_TOKEN:-$(head -c 16 /dev/urandom | od -An -tx1 | tr -d ' \n')}"
```

> `verify-linux.sh` 自带令牌:纯 bash 内建(`$$`+`$RANDOM`)生成、`--token "$T"` 起实例、请求 `-H "x-bt-token: $T"`,两端同源且不读 token 文件(避免刚起时落盘竞态);上面 `head/od/tr` 只用于手动照抄本清单。

### 3.2 起实例并等就绪

在带图形会话的终端里（需能访问 `$WAYLAND_DISPLAY` 或 `$DISPLAY`）：

```bash
cd "$REPO"
$CARGO_TARGET_DIR/release/bt-shell --port 8790 --token "$T" --user-data-dir /tmp/bt-verify-ud \
  > .tmp/scratch/verify.log 2>&1 &
```

等就绪（最多几秒；`/api/status` 同样要带令牌）：

```bash
for i in $(seq 1 20); do
  curl -sf -X POST http://127.0.0.1:8790/api/status -H "x-bt-token: $T" -H 'Content-Type: application/json' -d '{}' && break
  sleep 0.5
done
```

## 4. HTTP 驱动命令（两种写法）

服务只监听 `127.0.0.1`：WSL 内用 `curl`；Windows 侧经 WSL2 localhost 转发用 `Invoke-RestMethod`。两者所有 `/api/*` 调用都须带 `x-bt-token`（令牌见 §3.1，沿用同一 `$T`）。

**curl（Linux 内）**

```bash
API=http://127.0.0.1:8790/api
post() { curl -s -X POST "$API/$1" -H "x-bt-token: $T" -H 'Content-Type: application/json' -d "$2"; }

# 打开测试页（$REPO 见 §2；随 clone 位置变化，勿写死本机绝对路径）
post navigate "{\"url\":\"file://$REPO/tests/manual/input-test.html\"}"
# 清空事件缓冲
post evaluate '{"script":"(window.__events.length=0, true)"}'
# 取判据
post evaluate '{"script":"JSON.stringify({n:__events.length,trusted:__events.filter(function(e){return e.isTrusted}).length,value:document.querySelector(\"#text\").value,submit:__events.filter(function(e){return e.type===\"submit\"}).length})"}'
```

**Invoke-RestMethod（Windows 侧，PowerShell）**

```powershell
$API = "http://127.0.0.1:8790/api"
$T   = "<与 §3.1 起 shell 时同一个令牌>"   # 若 shell 用随机生成,可从 <user-data-dir>/bt-auth-token 读取
$Repo = "<clone 在 WSL 内的 Linux 路径>"   # 与 bash 的 $REPO 同值(浏览器在 WSL 内跑,file:// 走 Linux 路径)
function Post($ep, $obj) {
  Invoke-RestMethod -Uri "$API/$ep" -Method Post -ContentType 'application/json' `
    -Headers @{ "x-bt-token" = $T } `
    -Body ($obj | ConvertTo-Json) -TimeoutSec 15
}
Post navigate @{ url = "file:///$Repo/tests/manual/input-test.html" }
Post evaluate @{ script = "(window.__events.length=0, true)" }
Post evaluate @{ script = "JSON.stringify({n:__events.length,trusted:__events.filter(function(e){return e.isTrusted}).length,value:document.querySelector('#text').value,submit:__events.filter(function(e){return e.type==='submit'}).length})" }
```

## 5. 逐项检查清单与预期结果

测试页：`tests/manual/input-test.html`（含受控组件 `#controlled`、遮挡用例 `#covered-btn`、hover 目标、
同源 iframe `#ifr`、文件输入 `#file`、拖拽 `#drag-src`→`#drop-zone`）。

| # | 命令（API） | 预期结果 |
|---|---|---|
| 1 | `press-key {"key":"a","selector":"#text"}` | 成功；`evaluate` 读 `#text.value==="a"`，且 `__events` 中按键事件 `isTrusted` 全为 `true` |
| 2 | 清空事件后 `press-key {"key":"Enter","selector":"#text"}` | 成功；`__events` 出现 `submit`，`trusted` 计数 == 事件总数 |
| 3 | `press-key {"key":"Tab","selector":"#text"}` | `document.activeElement` 变为下一个可聚焦元素（如提交按钮） |
| 4 | `click {"selector":"#mb"}` | 成功；`window.__mouse` 的 `down/up/click` 各 +1，`last.isTrusted===true`，坐标与元素中心一致 |
| 5 | `click {"selector":"#covered-btn"}` | **明确报错** `element is covered at its center ... (hit: #cover-overlay)`，`window.__covered.clicks===0` |
| 6 | `hover {"selector":"#hover-target"}` | 成功；`el.matches(':hover')===true`，背景色变为 `rgb(43, 138, 62)` |
| 7 | `fill {"selector":"#text","value":"Hello 1!"}` | 成功；`#text.value==="Hello 1!"`，且 `beforeinput`/`input` 均 `isTrusted===true` |
| 8 | `fill {"selector":"#controlled","value":"xyz"}` | 成功；`window.__controlled.state==="xyz"`、`trustedInputs` 递增（受控组件接受可信输入） |
| 9 | `select {"selector":"#sel","value":"o3"}` | 成功且回传 `value:"o3"`；`#sel.value==="o3"`，出现可信 `input`/`change` |
| 10 | 对 `multiple`/`size>1` 的 select 执行 `select` | 返回带 `degraded:true` 与 `degradedReason`（`untrusted JS fallback ...`）——**这是预期降级**，非失败 |
| 11 | `iframe-click {"iframeSelector":"#ifr","selector":"#ifr-btn"}` | 成功；`window.__iframeClicks===1`（坐标含 iframe 偏移换算） |
| 12 | `iframe-fill {"iframeSelector":"#ifr","selector":"#ifr-text","value":"abc"}` | 成功；iframe 内 `#ifr-text.value==="abc"` |
| 13 | `upload-file {"selector":"#file","filePath":"/etc/hostname"}` | **Linux 上预期报错**：`upload_file: not implemented on this platform yet (Windows via CDP ...)`。不返回成功即正确 |
| 14 | `drag {"sourceSelector":"#drag-src","targetSelector":"#drop-zone"}` | **Linux 上预期报错**：`drag: not implemented on this platform yet (...)`。不返回成功即正确 |
| 15 | `scroll {"direction":"down","amount":600}` | 成功；`stable:true`；返回后立刻与 250ms 后读 `window.scrollY` 相同（已稳定） |
| 16 | `scroll-to-element {"selector":"#dump"}` 与 `{"selector":"#sc-bottom"}`（**内层滚动容器**内） | 均成功；`reached:true`/`inViewport:true`；元素 `getBoundingClientRect()` 与视口相交（`#sc-bottom` 需内层容器与窗口同时滚动到位） |
| 17 | `navigate` 到 `tests/manual/slow-page.html?block=1200` | 成功且 `ready:true`、`navigated:true`；**返回时 `location.href` 已是目标页**、`#slow-ready` 已存在、`readyState` 为 `interactive`/`complete`（就绪判定要求**文档身份/URL 已变化**，不会把旧页的 `complete` 误判为就绪） |

超时/降级的有界行为（可选，用环境变量调小超时，起实例时带 `BT_NAV_TIMEOUT_MS=1500 BT_SCROLL_TIMEOUT_MS=800`）：

- `navigate` 到 `tests/manual/never-ready.html` → ~1.5s 返回，`ready:false, navigated:true, timedOut:true, readyState:"loading"`（**如实报告，不假装成功**；`navigated` 表示文档已切换但未加载完）；
- `navigate` 到 `tests/manual/slow-page.html?autoscroll=1&block=0` 后 `scroll` → ~0.8s 返回，`stable:false, timedOut:true`。

> 就绪判定依据：**文档身份变化**（`performance.timeOrigin`，覆盖新文档加载与**同 URL 重载**）或 **URL 变化**（覆盖 SPA `pushState` 与 bfcache 前进/后退）。`go_back`/`go_forward` 共用该判定。

目标**物理不可达**时（例如 `position:fixed` 且位于视口外的元素，滚动无法改变其位置）：`scroll_to_element`
仍会在有界时间内返回 `reached:false, inViewport:false, timedOut:true`，并附带
`reason:"element not brought into view (possibly outside the document's scrollable range)"`——**如实说明原因，不假装成功**。

## 6. 失败时如何取证

1. 服务日志：启动时已重定向到 `.tmp/scratch/verify.log`；另可用
   `console_logs` 端点读取页面 `console.*`：
   `post console-logs '{"type":"all","limit":100}'`（或 PowerShell `Post console-logs @{ type="all"; limit=100 }`）。
2. 逐条记录 `evaluate` 原始返回（`window.__events` / `__mouse` / `__hover` / `__controlled` / `__iframeClicks`）。
3. 保留构建与运行输出：`cargo build --release 2>&1 | tee .tmp/scratch/build.log`、上文的 `verify.log`。
4. 若报“可信注入无效”，对比本文 §5 的 `isTrusted` 判据；`degraded:true` 表示走了降级（见 `linux-support.md` §7）。
