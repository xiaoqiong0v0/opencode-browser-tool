# docs 索引

> 本目录放**过程与方案**类文档：架构契约、运行时决策、平台口径、并发契约、实现说明。
> **对外行为与命令清单以项目根 `README.md` 为准**，本目录不重复维护。

**2.0 口径**：架构、ADR、实现说明、并发清单是当前契约；`linux-*` 是 1.x（Tauri/WebKitGTK）档案，只作迁移对照，2.0 已移除该引擎。

本目录共 6 篇（不含本索引），链接均已核对可打开：

- [architecture.md](./architecture.md) — **2.0 架构契约**：五层边界、每层职责/不做什么/接口契约、依赖规则与可自动检查点、现状差距、并发与生命周期、分发与回退、扩展点
- [adr/0001-electron-runtime.md](./adr/0001-electron-runtime.md) — **ADR-0001**：采用 Electron / Chromium 单引擎的决策、备选方案与否决原因、后果与回退
- [implementation.md](./implementation.md) — **2.0 实现说明**：运行形态、会话路由/隔离/回收、Transport、Ops 语义、Driver 能力、UI 边界、分发与验证；不记录版本流水账
- [ASYNC.md](./ASYNC.md) — 异步/并发交互点清单（共享状态、保护手段、顺序契约、位置；**新增异步/并发必须同批登记，改动同步更新**）
- [linux-support.md](./linux-support.md) — **1.x 档案（Tauri/WebKitGTK）**：布局垫片/缩放/透明/截图与硬性约定；仅迁移对照，2.0 以 `architecture.md` 为准
- [linux-verification.md](./linux-verification.md) — **1.x 档案（Tauri/WebKitGTK）**：Kali/Linux 可信输入复验清单与预期结果；仅迁移对照
