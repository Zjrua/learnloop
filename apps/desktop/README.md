# LearnLoop Desktop（跨平台 Electron 封装）

`apps/desktop` 是 LearnLoop 本地莫兰迪 Web 工作台的跨平台桌面壳，同时支持 **Windows** 与 **macOS**。它独立于根目录 `workspaces`，不影响主仓的 `npm install --ignore-scripts` 与 `npm run check`。完整工作台功能与安全边界见 [docs/views.md](../../docs/views.md)，命令与环境变量速查见 [docs/cli-reference.md](../../docs/cli-reference.md)。

## 架构特点

- **零重复后端（Electron `RunAsNode` 模式）**：主进程以 `ELECTRON_RUN_AS_NODE=1` 直接拉起仓内 `packages/cli/src/index.ts web --port 0 --json-ready`，待子服务绑定 `127.0.0.1` 临时空闲端口并输出单行 JSON 地址后，在开启 `contextIsolation` 与 `sandbox` 的 `BrowserWindow` 中加载。
- **单写者与只读快照隔离**：所有读视图经 `openSnapshot` 只读快照打开，写操作统一经 `openWritableWorkspace`（`daemon` 运行时自动通过本地写代理转发），与 CLI / Daemon 共享同一个 `~/.learnloop/learnloop.sqlite`。
- **原生常驻交互**：
  - **系统托盘 / macOS 顶部菜单栏**：点击托盘图标切换工作台显示或隐藏（macOS 菜单栏显示 `LL`）；右键菜单支持在浏览器中打开、刷新页面与彻底退出；点击窗口关闭按钮默认隐藏至托盘。
  - **全局呼出快捷键**：`Ctrl+Shift+L`（Windows） / `Cmd+Shift+L`（macOS）一键切换工作台窗口焦点。
  - **干净退出**：`before-quit` / `will-quit` 时自动注销全局快捷键并终止子进程，不留孤儿服务。

## 安装与启动

前置要求：已完成依赖安装的 LearnLoop 主仓，以及支持原生 Type Stripping 的 Electron（本包配置 `electron ^35.0.0`，内置 Node ≥ 23.6）。

```bash
# 1. 进入桌面壳目录并安装 Electron（仅首次）
cd apps/desktop
npm install

# 2. 启动桌面工作台（Windows 与 macOS 通用）
npm start
```

## 自定义原子库与数据库路径

默认复用仓内 `./atoms` 与 `~/.learnloop/learnloop.sqlite`。调试或切换独立库时，可通过命令行透传参数或环境变量覆盖（命令行参数优先于环境变量）：

```bash
# 方式一：命令行透传
npx electron . --atoms ../../atoms --db /tmp/test.sqlite

# 方式二：环境变量（bash / zsh；PowerShell 用 $env:LEARNLOOP_DB="..."）
LEARNLOOP_ATOMS_DIR=../../atoms LEARNLOOP_DB=/tmp/test.sqlite npm start
```
