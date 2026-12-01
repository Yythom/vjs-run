// 应用清理 IPC：列出可清理项的体积（get-cleanup-info），按用户勾选执行清理（run-cleanup）。
//
// 可清理项分两类：
//   - 安全（删了自动重建 / 仅内存）：appCache（Chromium 缓存）、windowState（窗口位置）
//   - 破坏性（丢用户数据，需二次确认）：mockData（mock 规则与数据）、config（全部配置）
// 「所有面板日志」是渲染层内存数据，由渲染层自己清，不走这里。

import fs from "node:fs";
import path from "node:path";
import { app, session } from "electron";
import { ipcSafe } from "./safe.js";
import { getConfig, resetStore } from "../config/store.js";
import { ensureUserMockAssets } from "../mock/user-assets.js";
import { seedMockAssets } from "../mock/seed-assets.js";
import { stopRecording } from "../mock/recorder.js";
import { stopMockService } from "../mock/service.js";

function userDataDir() {
  return app.getPath("userData");
}

// Chromium 及应用的相关缓存项（目录或文件）：删除后会自动重建或仅影响临时状态，清理安全。
const CACHE_ITEMS = [
  "Cache",
  "Code Cache",
  "GPUCache",
  "DawnWebGPUCache",
  "DawnGraphiteCache",
  "Shared Dictionary",
  "blob_storage",
  "Local Storage",
  "Session Storage",
  "Cookies",
  "Cookies-journal",
  "Network Persistent State",
  "DIPS",
  "DIPS-wal",
];

function dirSize(dir) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  let total = 0;
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    try {
      total += entry.isDirectory() ? dirSize(full) : fs.statSync(full).size;
    } catch {
      // 读不到的条目跳过，不影响整体统计
    }
  }
  return total;
}

function getItemSize(name) {
  const fullPath = path.join(userDataDir(), name);
  try {
    const stat = fs.statSync(fullPath);
    if (stat.isDirectory()) {
      return dirSize(fullPath);
    }
    return stat.size;
  } catch {
    return 0;
  }
}

function appCacheBytes() {
  return CACHE_ITEMS.reduce((sum, name) => sum + getItemSize(name), 0);
}

function mockAssetsBytes() {
  return dirSize(path.join(userDataDir(), "mock-assets"));
}

async function clearAppCache() {
  // 清理前的体积作为「释放量」估值：clearCache 是异步删盘，事后立刻量大小不准
  const before = appCacheBytes();
  const ses = session.defaultSession;
  
  // 1. 清理 Chromium 的网络 HTTP 缓存和 V8 代码缓存
  await ses.clearCache();
  try {
    await ses.clearCodeCaches({ urls: [] });
  } catch {
    // 个别 Electron 版本无此 API，HTTP 缓存已清即可
  }

  // 2. 清理 Chromium 存储数据（LocalStorage、SessionStorage、Cookies、IndexedDB 等）
  try {
    await ses.clearStorageData();
  } catch {
    // 忽略异常继续
  }

  // 3. 针对某些本地文件在运行期间可能被锁的，在安全可删的缓存文件上尝试进行物理强制删除，进一步释盘
  const forceDeleteList = [
    "DIPS",
    "DIPS-wal",
    "Cookies-journal",
  ];
  for (const name of forceDeleteList) {
    try {
      fs.rmSync(path.join(userDataDir(), name), { force: true });
    } catch {
      // 忽略锁文件报错
    }
  }

  return before;
}

function resetWindowState() {
  fs.rmSync(path.join(userDataDir(), "window-state.json"), { force: true });
}

async function resetMockData({ reseedConfigured = true } = {}) {
  const services = getConfig().mockServices || [];
  // 先停掉全部正在运行的 mock 后台进程与录制会话，避免删掉 mock-assets 后留下孤儿进程或残留录制态
  for (const svc of services) {
    stopRecording(svc.id);
    try {
      await stopMockService(svc.id);
    } catch {
      // 未运行或外部来源时忽略
    }
  }
  fs.rmSync(path.join(userDataDir(), "mock-assets"), {
    recursive: true,
    force: true,
  });
  ensureUserMockAssets(); // 重新种子化默认服务
  if (reseedConfigured) {
    for (const svc of services) {
      seedMockAssets(userDataDir(), svc.id);
    }
  }
}

// 清空渲染层 localStorage（zustand persist 的 project-tabs-store、sidebar.repoCollapsed
// 等 UI 状态）。这些不在 config.json 里，只清 config.json 的话重启后 UI 会从
// localStorage 恢复出残留状态，让「恢复出厂」看起来没生效。
async function clearRendererLocalStorage() {
  await session.defaultSession.clearStorageData({ storages: ["localstorage"] });
}

// 恢复出厂后自动重启：exit(0) 强杀渲染进程，避免其退出时把内存里的 localStorage
// 副本 flush 回盘、覆盖掉刚清空的结果。延迟一拍让 IPC 响应先回到渲染层。
function scheduleRelaunch() {
  setTimeout(() => {
    app.relaunch();
    app.exit(0);
  }, 500);
}

function getDmgInstallers() {
  const downloadsDir = app.getPath("downloads");
  try {
    const files = fs.readdirSync(downloadsDir);
    return files
      .filter((file) => /^vjtools.*\.dmg$/i.test(file))
      .map((file) => path.join(downloadsDir, file));
  } catch {
    return [];
  }
}

function dmgInstallersBytes() {
  const paths = getDmgInstallers();
  return paths.reduce((sum, filepath) => {
    try {
      return sum + fs.statSync(filepath).size;
    } catch {
      return sum;
    }
  }, 0);
}

function clearDmgInstallers() {
  const paths = getDmgInstallers();
  let reclaimed = 0;
  for (const filepath of paths) {
    try {
      const size = fs.statSync(filepath).size;
      fs.rmSync(filepath, { force: true });
      reclaimed += size;
    } catch {
      // ignore
    }
  }
  return reclaimed;
}

function crashReportsDir() {
  try {
    return app.getPath("crashDumps");
  } catch {
    return path.join(userDataDir(), "Crashpad");
  }
}

function crashReportsBytes() {
  return dirSize(crashReportsDir());
}

function clearCrashReports() {
  const dir = crashReportsDir();
  try {
    const before = dirSize(dir);
    fs.rmSync(dir, { recursive: true, force: true });
    return before;
  } catch {
    return 0;
  }
}

const WEBVIEW_STORAGE_ITEMS = [
  "SharedStorage",
  "Trust Tokens",
  "Trust Tokens-journal",
  "TransportSecurity",
];

function webviewStorageBytes() {
  return WEBVIEW_STORAGE_ITEMS.reduce((sum, name) => {
    const fullPath = path.join(userDataDir(), name);
    try {
      const stat = fs.statSync(fullPath);
      return sum + (stat.isDirectory() ? dirSize(fullPath) : stat.size);
    } catch {
      return sum;
    }
  }, 0);
}

function clearWebviewStorage() {
  const before = webviewStorageBytes();
  for (const name of WEBVIEW_STORAGE_ITEMS) {
    try {
      fs.rmSync(path.join(userDataDir(), name), { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
  return before;
}

export function registerCleanupIpc() {
  // 返回各可清理项的当前体积，供弹窗展示
  ipcSafe("get-cleanup-info", () => ({
    info: {
      appCacheBytes: appCacheBytes(),
      mockAssetsBytes: mockAssetsBytes(),
      dmgInstallersBytes: dmgInstallersBytes(),
      crashReportsBytes: crashReportsBytes(),
      webviewStorageBytes: webviewStorageBytes(),
    },
  }));

  // 按勾选执行清理；逐项捕获错误，单项失败不影响其余项
  ipcSafe("run-cleanup", async (_, { targets = [] } = {}) => {
    const set = new Set(Array.isArray(targets) ? targets : []);
    const results = {};
    let reclaimedBytes = 0;
    let needsRestart = false;

    if (set.has("appCache")) {
      try {
        const bytes = await clearAppCache();
        reclaimedBytes += bytes;
        results.appCache = { ok: true, reclaimedBytes: bytes };
      } catch (err) {
        results.appCache = { ok: false, error: err.message };
      }
    }

    if (set.has("dmgInstallers")) {
      try {
        const bytes = clearDmgInstallers();
        reclaimedBytes += bytes;
        results.dmgInstallers = { ok: true, reclaimedBytes: bytes };
      } catch (err) {
        results.dmgInstallers = { ok: false, error: err.message };
      }
    }

    if (set.has("crashReports")) {
      try {
        const bytes = clearCrashReports();
        reclaimedBytes += bytes;
        results.crashReports = { ok: true, reclaimedBytes: bytes };
      } catch (err) {
        results.crashReports = { ok: false, error: err.message };
      }
    }

    if (set.has("webviewStorage")) {
      try {
        const bytes = clearWebviewStorage();
        reclaimedBytes += bytes;
        results.webviewStorage = { ok: true, reclaimedBytes: bytes };
      } catch (err) {
        results.webviewStorage = { ok: false, error: err.message };
      }
    }

    if (set.has("windowState")) {
      try {
        resetWindowState();
        needsRestart = true;
        results.windowState = { ok: true };
      } catch (err) {
        results.windowState = { ok: false, error: err.message };
      }
    }

    if (set.has("mockData")) {
      try {
        await resetMockData();
        needsRestart = true;
        results.mockData = { ok: true };
      } catch (err) {
        results.mockData = { ok: false, error: err.message };
      }
    }

    // 「恢复出厂」= 完整重置：config.json + mock 规则/场景 + 窗口位置 + 渲染层
    // localStorage，随后自动重启，避免任何一处残留让用户以为「没生效」。
    let relaunching = false;
    if (set.has("config")) {
      try {
        await resetMockData({ reseedConfigured: false });
        resetStore();
        resetWindowState();
        await clearRendererLocalStorage();
        needsRestart = true;
        results.config = { ok: true };
      } catch (err) {
        results.config = { ok: false, error: err.message };
      }
    }

    // config 成功即安排自动重启（放在响应返回之后触发）
    if (results.config?.ok) {
      relaunching = true;
      scheduleRelaunch();
    }

    return { results, reclaimedBytes, needsRestart, relaunching };
  });
}
