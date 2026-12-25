# ADR-0001：2.0 采用 Electron / Chromium 单引擎

- **状态**：已接受（2.0 目标架构）
- **日期**：2026-12-04
- **相关文档**：[architecture.md](../architecture.md)、[implementation.md](../implementation.md)、[ASYNC.md](../ASYNC.md)

## 背景

迁移前的外壳建立在多引擎之上：Windows 用 WebView2，Linux 用 WebKitGTK，macOS 规划 WKWebView。由此产生三类长期成本：

1. **控制通道不统一**：WebView2 有 CDP，WebKitGTK 没有等价通道，只能走 `gdk_event_put`、DOM 合成事件、页面注入回传等降级路径；模型看到的「成功」不一定是真实输入。
2. **平台分支侵蚀语义层**：迁移前 `rust/src/control/` + `rust/src/ui/` 里有 38 处 `cfg(target_os = "linux")`；截图、输入、事件、布局各有一套坐标与生命周期。
3. **层间耦合**：`ui/` 与 `control/` 双向依赖（`ui → control` 10 个调用点，`control → ui` 16 个 import/调用点）；`drag.rs` 同时做动作语义与 CDP 派发，无法用假引擎单测。

同时，对外协议已经稳定：命令集、i18n、会话路由、看门狗、下载版本旁文件。2.0 的目标不是改协议，而是换掉引擎并重建分层。

## 决策

2.0 采用 **Electron / Chromium 作为唯一引擎**，并强制以下结构：

- 每个 opencode 会话一个 Electron 主进程，独立 `--user-data-dir`。
- 页面、覆盖层、面板三块 WebContents；覆盖层透明，面板/覆盖层通过 Transport 视图 API 交互。
- 页面控制统一走 CDP；Driver 是唯一引擎入口。
- Ops 只依赖 Driver 接口；UI 只依赖 Transport；Tool 只依赖 Transport。
- 删除 WebKitGTK / WKWebView / Firefox 分支与所有注入式降级。
- 分发为 Windows / Linux 便携 zip；macOS 不在 2.0 分发范围。

## 备选方案

| 方案 | 做法 | 否决原因 |
| --- | --- | --- |
| A. Playwright 注入 | 用 Playwright 驱动 Chromium，面板/覆盖层通过页面注入实现 | 覆盖层与面板必须与页面同源注入，遇到弹框、跨域 iframe、全屏元素时无法可靠叠加；注入式面板正是迁移前要解决的问题；且 Playwright 自带浏览器分发，和「自有窗口壳 + 多视图」目标冲突 |
| B. CEF（Chromium Embedded Framework） | 直接嵌入 CEF，自己实现窗口/视图/进程管理 | C++ 构建与分发成本高；窗口、下载、权限、DevTools 都要自研；团队维护面远大于 Electron；没有 Node 生态直接复用 |
| C. 保留 Tauri + WebKit | 继续双引擎，只补 Linux/macOS 分支 | 平台能力继续分叉；WebKitGTK 没有 CDP，输入/截图/事件只能继续降级；38 处平台分支与 `ui ↔ control` 耦合无法从根上消除 |
| D. Firefox / Gecko | 用 Firefox 作为统一引擎 | 与 Chromium CDP 不兼容，Driver 需重写；生态、打包、覆盖层能力均不如 Chromium；没有收益 |
| **E. Electron / Chromium（选中）** | 单引擎 + CDP + 三视图 + 每会话进程 | 一套 Driver 覆盖 Windows/Linux；CDP 能力完整；Electron 原生窗口/下载/权限/DevTools 可复用；可用假 Driver 单测 Ops |

## 后果

### 正面

- **一套 Driver**：鼠标、触摸、滚轮、键盘、截图、evaluate、console/network、下载、标签页、拖拽全部走 Chromium/CDP，不再按平台选路。
- **分层可检查**：UI 不出现 CDP，Driver 不出现领域词，Ops 可用假 Driver 单测；依赖图脚本可自动拦截越层。
- **删除降级**：无能力即明确报错，不再返回「降级成功」的模糊结果。
- **协议不变**：插件侧命令、i18n、会话路由、看门狗、下载旁文件保持兼容，迁移风险集中在壳内。
- **测试面收敛**：平台矩阵从「Win + Linux + macOS × 多引擎」缩为「Electron × Win/Linux」。

### 负面

- **包体与内存**：Electron 运行时显著大于系统 WebView；每会话一个进程会放大内存占用。缓解手段是懒启动、会话回收、限制并发实例（后续批次）。
- **Linux 打包与沙箱**：需要处理 Chromium 沙箱、系统库、Wayland/X11、输入法与 HiDPI；这些从「WebKitGTK 适配」转为「Electron 打包适配」。
- **安全面**：Electron 主进程权限高，必须坚持 `contextIsolation`、关闭 `nodeIntegration`、页面不注入桥、令牌只经 preload/Transport。
- **构建链**：从 Rust 单二进制变为「Electron 应用 + 插件 TS」两套产物，发布与校验流程更长。

### 中性

- macOS 不在 2.0 分发范围；未来若恢复，应新增 ADR，不在本决策内默认支持。

## 不做双轨

- **不做双轨**：2.0 只有 Electron 单引擎；1.x 仅存在于 git 历史（`v1.16.0` tag），不提供运行期回退路径。
- `BT_SHELL_PATH` / `BT_SHELL_VERSION` 是本地构建 / 指定二进制与发布 tag 的开发覆盖，不是回退手段。

## 未决问题

| 问题 | 处理 |
| --- | --- |
| Electron 大版本升级策略 | 由 Driver 接口隔离；升级只改 Driver 实现，不改 Ops/UI 契约 |
| Linux 沙箱与发行版基线 | 由打包批次给出可复验清单；文档只写判定标准，不写死版本 |
| 每会话进程的内存上限 | 由会话回收/并发上限批次解决；不在本 ADR 承诺具体阈值 |
| 是否保留 1.x 的下载旁文件字段 | 保留并在旁文件增加 `runtime` 字段；旧字段不删 |
