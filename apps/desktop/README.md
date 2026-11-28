# LearnLoop Desktop（跨平台 Electron 封装）

`apps/desktop` 是 LearnLoop 本地莫兰迪 Web 工作台的轻量跨平台桌面壳，同时支持 **Windows** 与 **macOS**，独立于根目录 `workspaces`，不影响主仓的 `npm install --ignore-scripts` 与 `npm run check`。

## 架构特点

- **零重复后端（Electron `RunAsNode` 模式）**：主进程以 `ELECTRON_RUN_AS_NODE=1` 直接拉起仓内 `packages/cli/src/index.ts web --port 0 --json-ready`，监听 `127.0.0.1` 临时空闲端口后在 `BrowserWindow` 中加载。
- **单写者与只读快照隔离**：所有读视图经 `openSnapshot` 只读快照打开，写入统一经 `openWritableWorkspace`（daemon 运行时自动经本地写代理转发），与 CLI / Daemon 共享同一个 `~/.learnloop/learnloop.sqlite`。
- **原生常驻体验**：
  - **系统托盘 / macOS 顶部菜单栏**：点击托盘图标可快速显示或隐藏工作台；右键菜单支持浏览器打开、刷新与彻底退出。
  - **全局呼出快捷键**：`Ctrl+Shift+L`（Windows） / `Cmd+Shift+L`（macOS）一键切换工作台窗口焦点。
  - **干净退出**：`before-quit` / `will-quit` 时自动终止子进程并注销全局快捷键，不留孤儿服务。

## 安装与启动

要求：已安装依赖的 LearnLoop 主仓，以及支持原生 Type Stripping 的 Electron（自带 Node ≥ 23.6，本包配置 `electron ^35.0.0`）。

```bash
# 1. 进入桌面壳目录并安装 Electron（仅首次）
cd apps/desktop
npm install

# 2. 启动桌面工作台（Windows 与 macOS 通用）
npm start
```

## 自定义原子库与数据库路径

默认复用 `learnloop` 仓内 `./atoms` 与 `~/.learnloop/learnloop.sqlite`。调试或使用独立库时，可通过参数或环境变量指定：

```bash
# 方式一：命令行透传
npx electron . --atoms ../../atoms --db /tmp/test.sqlite

# 方式二：环境变量（PowerShell / bash）
LEARNLOOP_DB=/tmp/test.sqlite npm start
```
