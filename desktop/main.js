// gridbot 桌面端（Electron 主进程）。
// 在本机启动控制台服务和定时监控，用应用窗口打开；关闭窗口后留在托盘 / 菜单栏继续监控，
// 有交易信号时弹出系统通知。服务每次启动随机生成访问令牌，只写入应用窗口的 Cookie，浏览器无法直接访问。
//
// 配置文件默认放在系统的应用数据目录（macOS：~/Library/Application Support/gridbot/gridbot.yaml），
// 状态文件在同目录的 .gridbot/ 下；可以用环境变量 GRIDBOT_CONFIG 指定其他配置文件。
//
// 内置模型：llama.cpp 的 llama-server 随应用打包（desktop/fetch-engine.mjs 下载），模型文件下载到 <应用数据>/models。
// AI 调用时按需加载，空闲后释放内存；退出应用时一定结束推理进程。

import { app, BrowserWindow, Menu, Notification, Tray, nativeImage, nativeTheme, session, shell, dialog } from "electron";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startServer, TOKEN_COOKIE } from "../dist/server/index.js";
import { startMonitor } from "../dist/server/monitor.js";
import { tick } from "../dist/scheduler.js";
import { LocalModelManager } from "../dist/local/manager.js";
import { setBuiltinRuntime } from "../dist/local/builtin.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ASSETS = path.join(HERE, "assets");
const HOST = "127.0.0.1";
// 固定端口让网页的本地设置（如上次打开的标签页）在重启后保留
const PREFERRED_PORT = 8687;
const isMac = process.platform === "darwin";
const ENGINE_BIN = process.platform === "win32" ? "llama-server.exe" : "llama-server";
// 打包后在 Resources/engine，开发时在 desktop/engine/<平台>-<架构>
const ENGINE_PATH = app.isPackaged
  ? path.join(process.resourcesPath, "engine", ENGINE_BIN)
  : path.join(HERE, "engine", `${process.platform}-${process.arch}`, ENGINE_BIN);

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.setName("gridbot");
  if (process.platform === "win32") app.setAppUserModelId("io.github.gridbot");

  /** @type {BrowserWindow | null} */
  let win = null;
  /** @type {Tray | null} */
  let tray = null;
  /** @type {import("../dist/server/monitor.js").Monitor | undefined} */
  let monitor;
  /** @type {import("node:http").Server | undefined} */
  let server;
  /** @type {LocalModelManager | undefined} */
  let local;
  let cleanedUp = false;
  let url = "";
  const token = randomBytes(32).toString("hex");
  let quitting = false;
  let hintShown = false;

  const configPath = process.env.GRIDBOT_CONFIG
    ? path.resolve(process.env.GRIDBOT_CONFIG)
    : path.join(app.getPath("userData"), "gridbot.yaml");

  const log = (line) => console.log(`${new Date().toLocaleString("zh-CN", { hour12: false })} ${line}`);

  app.on("second-instance", () => showWindow());
  app.on("activate", () => showWindow());
  app.on("before-quit", () => {
    quitting = true;
  });
  // 退出前结束推理进程（否则会一直占用内存），最多等几秒
  app.on("will-quit", (e) => {
    if (cleanedUp) return;
    e.preventDefault();
    cleanedUp = true;
    monitor?.stop();
    server?.close();
    // 清理完直接退出：在 will-quit 里阻止过一次后，再调用 app.quit() 不一定生效
    Promise.race([local?.dispose(), new Promise((r) => setTimeout(r, 6000))]).finally(() => app.exit(0));
  });
  // 关闭所有窗口后不退出：继续在后台监控，从托盘 / 菜单栏退出
  app.on("window-all-closed", () => {});

  app.whenReady().then(async () => {
    try {
      local = await new LocalModelManager({
        root: path.join(app.getPath("userData"), "models"),
        engineBinary: ENGINE_PATH,
        log: (line) => log(line),
      }).init();
      setBuiltinRuntime(local);
      monitor = startMonitor({ configPath, log: (line) => log(`[监控] ${line}`), tickFn: tickWithNotification });
      server = await listen();
      const { port } = /** @type {import("node:net").AddressInfo} */ (server.address());
      url = `http://${HOST}:${port}/`;
      // 会话 Cookie：只在本次运行有效，不写入磁盘
      await session.defaultSession.cookies.set({ url, name: TOKEN_COOKIE, value: token, httpOnly: true, sameSite: "strict" });
      log(`控制台：${url}  配置文件：${configPath}`);
    } catch (e) {
      dialog.showErrorBox("gridbot 启动失败", String(e?.message ?? e));
      app.exit(1);
      return;
    }
    Menu.setApplicationMenu(buildAppMenu());
    createTray();
    showWindow();
  });

  /** 优先用固定端口，被占用时由系统分配 */
  async function listen() {
    try {
      return await startServer({ configPath, host: HOST, port: PREFERRED_PORT, monitor, token, local });
    } catch (e) {
      if (e?.code !== "EADDRINUSE") throw e;
      return startServer({ configPath, host: HOST, port: 0, monitor, token, local });
    }
  }

  /** 与 gridbot run 相同的检查，有交易信号时额外弹出系统通知 */
  async function tickWithNotification(config) {
    const outcome = await tick(config);
    if (outcome.status !== "closed" && outcome.result.signalCount > 0) notifySignals(outcome.result);
    return outcome;
  }

  function notifySignals(result) {
    if (!Notification.isSupported()) return;
    const lines = [];
    for (const item of result.items) {
      for (const s of item.evaluation?.signals ?? []) {
        if (s.quiet) continue;
        const name = item.quote?.name ? `${item.quote.name}（${item.holding.symbol}）` : item.holding.symbol;
        lines.push(`${name} ${s.action === "buy" ? "买入" : "卖出"} ${s.quantity} @ ${s.price}`);
      }
    }
    if (!lines.length) return;
    const n = new Notification({
      title: `gridbot：${lines.length} 个交易信号`,
      body: lines.slice(0, 4).join("\n") + (lines.length > 4 ? `\n…等 ${lines.length} 个` : ""),
    });
    n.on("click", () => showWindow());
    n.show();
  }

  function showWindow() {
    if (!url) return;
    if (win && !win.isDestroyed()) {
      if (win.isMinimized()) win.restore();
      win.show();
      win.focus();
      return;
    }
    win = new BrowserWindow({
      width: 1200,
      height: 820,
      minWidth: 720,
      minHeight: 520,
      title: "gridbot",
      icon: path.join(ASSETS, "icon.png"),
      // 与网页的背景色一致，避免加载时闪白
      backgroundColor: nativeTheme.shouldUseDarkColors ? "#0f1115" : "#f5f6f8",
      show: false,
      webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false },
    });
    win.once("ready-to-show", () => win?.show());

    // 网页里的外部链接用系统浏览器打开，应用窗口只显示本地控制台
    win.webContents.setWindowOpenHandler(({ url: target }) => {
      if (/^https?:\/\//.test(target)) shell.openExternal(target);
      return { action: "deny" };
    });
    win.webContents.on("will-navigate", (e, target) => {
      if (!target.startsWith(url)) {
        e.preventDefault();
        if (/^https?:\/\//.test(target)) shell.openExternal(target);
      }
    });

    win.on("close", (e) => {
      if (quitting) return;
      // 关闭窗口只是隐藏，监控继续运行
      e.preventDefault();
      win?.hide();
      if (isMac) app.dock?.hide();
      if (!hintShown && Notification.isSupported()) {
        hintShown = true;
        new Notification({
          title: "gridbot 仍在后台运行",
          body: `交易时段会继续定时检查并提醒。可以从${isMac ? "菜单栏" : "托盘"}图标打开控制台或退出。`,
        }).show();
      }
    });
    win.on("show", () => {
      if (isMac) app.dock?.show();
    });
    win.loadURL(url);
  }

  function createTray() {
    const image = isMac
      ? nativeImage.createFromPath(path.join(ASSETS, "trayTemplate.png"))
      : nativeImage.createFromPath(path.join(ASSETS, "tray.png"));
    if (isMac) image.setTemplateImage(true);
    tray = new Tray(image);
    tray.setToolTip("gridbot 网格交易监控");
    tray.on("click", () => {
      if (!isMac) showWindow();
    });
    tray.on("right-click", () => tray?.popUpContextMenu());
    refreshTrayMenu();
  }

  function refreshTrayMenu() {
    if (!tray) return;
    const st = monitor?.status();
    const lastText = st?.last ? `上次：${st.last.text}` : "尚未检查";
    const nextText = st?.nextAt
      ? `下次检查：${new Date(st.nextAt).toLocaleTimeString("zh-CN", { hour12: false, hour: "2-digit", minute: "2-digit" })}`
      : "";
    const loginSupported = isMac || process.platform === "win32";
    tray.setContextMenu(
      Menu.buildFromTemplate([
        { label: "打开控制台", click: () => showWindow() },
        {
          label: st?.busy ? "正在检查…" : "立即检查",
          enabled: !st?.busy,
          click: async () => {
            await monitor?.checkNow();
            const last = monitor?.status().last;
            if (last && Notification.isSupported()) new Notification({ title: "gridbot 检查完成", body: last.text }).show();
            refreshTrayMenu();
          },
        },
        { type: "separator" },
        { label: truncate(lastText, 60), enabled: false },
        ...(nextText ? [{ label: nextText, enabled: false }] : []),
        ...modelMenu(),
        { type: "separator" },
        ...(loginSupported
          ? [
              {
                label: "开机时启动",
                type: "checkbox",
                checked: app.getLoginItemSettings().openAtLogin,
                click: (item) => app.setLoginItemSettings({ openAtLogin: item.checked, openAsHidden: true }),
              },
            ]
          : []),
        { label: "打开配置文件所在目录", click: () => shell.openPath(path.dirname(configPath)) },
        { type: "separator" },
        { label: "退出 gridbot", click: () => app.quit() },
      ]),
    );
  }
  /** 内置模型：显示是否已加载，可以立即释放内存 */
  function modelMenu() {
    const eng = local?.engineState();
    if (!eng || eng.state === "stopped") return [];
    return [
      { type: "separator" },
      { label: eng.state === "loading" ? `内置模型：正在加载 ${eng.variant ?? ""}…` : `内置模型：已加载 ${eng.variant ?? ""}`, enabled: false },
      {
        label: "释放模型内存",
        enabled: eng.state === "running" && eng.busy === 0,
        click: async () => {
          await local?.unload();
          refreshTrayMenu();
        },
      },
    ];
  }

  // 菜单里显示的监控状态定期刷新
  setInterval(refreshTrayMenu, 30_000).unref();

  function buildAppMenu() {
    /** @type {Electron.MenuItemConstructorOptions[]} */
    const template = [
      ...(isMac ? [{ role: "appMenu" }] : []),
      { role: "fileMenu" },
      { role: "editMenu" },
      {
        label: "视图",
        submenu: [
          { role: "reload", label: "刷新" },
          { role: "toggleDevTools", label: "开发者工具" },
          { type: "separator" },
          { role: "resetZoom", label: "实际大小" },
          { role: "zoomIn", label: "放大" },
          { role: "zoomOut", label: "缩小" },
          { type: "separator" },
          { role: "togglefullscreen", label: "全屏" },
        ],
      },
      { role: "windowMenu" },
      {
        role: "help",
        submenu: [
          { label: "打开配置文件所在目录", click: () => shell.openPath(path.dirname(configPath)) },
        ],
      },
    ];
    return Menu.buildFromTemplate(template);
  }

  function truncate(s, n) {
    return s.length > n ? `${s.slice(0, n - 1)}…` : s;
  }
}
