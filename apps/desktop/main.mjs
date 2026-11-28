/** LearnLoop 跨平台桌面封装（Windows & macOS）。
 *
 * 采用 Electron RunAsNode 单运行时模式（零重复后端）：
 * - 通过 ELECTRON_RUN_AS_NODE=1 启动仓内 `packages/cli/src/index.ts web --port 0 --json-ready`
 * - 解析 stdout 单行 JSON `{"url":"http://127.0.0.1:<port>","port":<port>}` 后打开 BrowserWindow
 * - 注册系统托盘 / macOS 顶部菜单栏快捷开关与全局快捷键 CommandOrControl+Shift+L
 * - 退出时干净终止子服务进程，不留孤儿进程
 */

import { spawn } from "node:child_process";
import { dirname, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import {
  BrowserWindow,
  Menu,
  Tray,
  app,
  dialog,
  globalShortcut,
  nativeImage,
  shell,
} from "electron";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "..", "..");
const CLI_ENTRY = resolve(REPO_ROOT, "packages", "cli", "src", "index.ts");
const SHORTCUT_TOGGLE = "CommandOrControl+Shift+L";

/** 内嵌 16x16 莫兰迪鼠尾草绿实心圆 PNG（零外部资源文件，Windows 与 macOS 通用）。 */
const TRAY_ICON_DATA_URL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAWElEQVR4nGNgoBAwMjAw/GfABRhx6WJiIAUw4jKAEZcBjLgMYMRlACMuAxhxGcCIywBGXAYw4jKAEZcBjLgMYMRlACMuAxhxGcCIywBGXAYw4jKAEZcBjAAAXq8E/xP9b3QAAAAASUVORK5CYII=";

let mainWindow = null;
let tray = null;
let serverChild = null;
let serverUrl = null;
let isQuitting = false;

/** 透传可选的 --atoms / --db 参数（支持命令行或环境变量覆盖）。 */
function collectForwardArgs() {
  const args = [CLI_ENTRY, "web", "--port", "0", "--json-ready"];
  const argv = process.argv.slice(1);
  let hasAtoms = false;
  let hasDb = false;

  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if ((flag === "--atoms" || flag === "--db") && argv[i + 1]) {
      args.push(flag, argv[i + 1]);
      if (flag === "--atoms") hasAtoms = true;
      if (flag === "--db") hasDb = true;
      i += 1;
    }
  }
  if (!hasAtoms && process.env.LEARNLOOP_ATOMS_DIR) {
    args.push("--atoms", process.env.LEARNLOOP_ATOMS_DIR);
  }
  if (!hasDb && process.env.LEARNLOOP_DB) {
    args.push("--db", process.env.LEARNLOOP_DB);
  }
  return args;
}

/** 通过 ELECTRON_RUN_AS_NODE=1 启动共享的本地 Web 工作台，等待单行 JSON 就绪输出。 */
function startWorkbenchServer() {
  return new Promise((resolveReady, rejectReady) => {
    const args = collectForwardArgs();
    const child = spawn(process.execPath, args, {
      cwd: REPO_ROOT,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    serverChild = child;

    let settled = false;
    let stderrBuf = "";
    const finish = (err, info) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) rejectReady(err);
      else resolveReady(info);
    };

    const timer = setTimeout(() => {
      finish(new Error(`Web 工作台启动超时（15s）。stderr:\n${stderrBuf}`));
    }, 15_000);

    child.stderr.on("data", (chunk) => {
      stderrBuf += chunk.toString("utf8");
    });

    const rl = createInterface({ input: child.stdout });
    rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed.startsWith("{")) return;
      try {
        const parsed = JSON.parse(trimmed);
        if (typeof parsed.url === "string" && typeof parsed.port === "number") {
          finish(null, parsed);
        }
      } catch {
        // 忽略非 JSON 输出行
      }
    });

    child.once("error", (err) => {
      finish(err);
    });

    child.once("exit", (code, signal) => {
      serverChild = null;
      if (!settled) {
        finish(
          new Error(
            `Web 工作台提前退出（code=${code ?? "null"}, signal=${signal ?? "null"}）。stderr:\n${stderrBuf}`,
          ),
        );
      } else if (!isQuitting) {
        app.quit();
      }
    });
  });
}

function stopWorkbenchServer() {
  if (!serverChild || serverChild.killed) return;
  const child = serverChild;
  serverChild = null;
  try {
    child.kill("SIGTERM");
  } catch {
    // 忽略已退出子进程
  }
  const forceTimer = setTimeout(() => {
    try {
      if (!child.killed) child.kill("SIGKILL");
    } catch {
      // 忽略
    }
  }, 3000);
  forceTimer.unref();
}

function toggleWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isVisible() && mainWindow.isFocused()) {
    mainWindow.hide();
  } else {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  }
}

function createMainWindow(url) {
  const win = new BrowserWindow({
    width: 1360,
    height: 860,
    minWidth: 960,
    minHeight: 640,
    backgroundColor: "#F5F5F3",
    title: "LearnLoop 工作台",
    autoHideMenuBar: process.platform !== "darwin",
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  win.webContents.setWindowOpenHandler(({ url: target }) => {
    void shell.openExternal(target);
    return { action: "deny" };
  });

  win.on("close", (event) => {
    // 有托盘时点击关闭按钮最小化到托盘；Cmd+Q 或托盘退出时彻底关闭
    if (!isQuitting && tray !== null) {
      event.preventDefault();
      win.hide();
    }
  });

  void win.loadURL(url);
  return win;
}

function createTray() {
  const icon = nativeImage.createFromDataURL(TRAY_ICON_DATA_URL);
  if (process.platform === "darwin") {
    icon.setTemplateImage(false);
  }
  const instance = new Tray(icon);
  instance.setToolTip("LearnLoop 工作台 (Ctrl/Cmd+Shift+L)");
  if (process.platform === "darwin") {
    instance.setTitle(" LL");
  }

  const menu = Menu.buildFromTemplate([
    {
      label: "显示 / 隐藏工作台",
      accelerator: SHORTCUT_TOGGLE,
      click: () => toggleWindow(),
    },
    {
      label: "在浏览器中打开",
      click: () => {
        if (serverUrl) void shell.openExternal(serverUrl);
      },
    },
    {
      label: "刷新页面",
      click: () => {
        if (mainWindow && !mainWindow.isDestroyed()) mainWindow.reload();
      },
    },
    { type: "separator" },
    {
      label: "退出 LearnLoop",
      click: () => {
        isQuitting = true;
        app.quit();
      },
    },
  ]);

  instance.setContextMenu(menu);
  instance.on("click", () => toggleWindow());
  return instance;
}

app.on("before-quit", () => {
  isQuitting = true;
  stopWorkbenchServer();
});

app.on("will-quit", () => {
  globalShortcut.unregisterAll();
  stopWorkbenchServer();
});

app.on("activate", () => {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.show();
    mainWindow.focus();
  }
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin" && tray === null) {
    app.quit();
  }
});

app
  .whenReady()
  .then(async () => {
    const ready = await startWorkbenchServer();
    serverUrl = ready.url;
    mainWindow = createMainWindow(serverUrl);
    tray = createTray();
    globalShortcut.register(SHORTCUT_TOGGLE, () => toggleWindow());
  })
  .catch((err) => {
    stopWorkbenchServer();
    dialog.showErrorBox("LearnLoop 桌面端启动失败", err instanceof Error ? err.message : String(err));
    app.exit(1);
  });
