# scripts 索引

| 脚本 | 用途 | 依赖 |
| --- | --- | --- |
| `check-command-coverage.mjs` | 核对 Tool 层命令清单与 Ops 已实现命令 | Node |
| `check-layering.mjs` | 按 `layers.json` 检查模块分层依赖 | Node |
| `generate-icon.mjs` | 由 `build/icon.svg` 生成 `build/icon.png` / `icon-512.png` / `icon-256.png` / `icon.ico` | Electron（devDependencies） |
| `package.mjs` | electron 构建 → frontend 构建 → electron-builder zip 打包 | Electron、electron-builder |
| `run-ops-tests.mjs` | 用 esbuild 跑 `electron/ops/*.test.ts` | esbuild |
| `verify-package.mjs` | 解压并校验分发 zip（可执行文件 / asar / frontend / 体积 / sha256） | 先 `npm run build` |
