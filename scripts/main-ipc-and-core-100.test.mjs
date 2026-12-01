// 主进程配置存储 / Mock 核心 / IPC 全量单元测试（通过 Node 24 registerHooks 隔离模拟 Electron）：
// 覆盖 src/config/{normalize,store}.js、src/mock/{service-id,recorder,service,daemon-client,ipc}.js、
// src/ipc/{config,project,cleanup}.js。

import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import http from "node:http";
import { registerHooks } from "node:module";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const ROOT_TMP = fs.mkdtempSync(path.join(os.tmpdir(), "vjtools-main100-"));
const DOWNLOADS_TMP = path.join(ROOT_TMP, "downloads");
const CRASH_TMP = path.join(ROOT_TMP, "crashDumps");
fs.mkdirSync(DOWNLOADS_TMP, { recursive: true });
fs.mkdirSync(CRASH_TMP, { recursive: true });

const ipcHandlers = new Map();
const sentMessages = [];
const electronState = {
  userData: ROOT_TMP,
  downloads: DOWNLOADS_TMP,
  crashDumps: CRASH_TMP,
  crashDumpsThrows: false,
  storeReadThrows: false,
  relaunchCalls: 0,
  exitCodes: [],
  openExternalUrls: [],
  openPathResult: "",
  showItemPaths: [],
  saveDialogRes: { canceled: true },
  openDialogRes: { canceled: true, filePaths: [] },
  focusedWin: { id: 1, closeCalls: 0, close() { this.closeCalls++; }, webContents: { isDestroyed: () => false, send: (ch, data) => sentMessages.push({ ch, data }) }, isDestroyed: () => false },
  clearCodeCachesThrows: false,
  clearStorageThrows: false,
  clearCacheThrows: false,
  windowsOpened: [],
  startedProjects: [],
  stoppedProcesses: [],
  runningProcessIds: [],
};
globalThis.__MAIN100__ = { ipcHandlers, sentMessages, state: electronState };

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "electron") return { url: "mock:electron", shortCircuit: true };
    if (specifier === "electron-store") return { url: "mock:electron-store", shortCircuit: true };
    if (specifier.endsWith("/services/window.js")) return { url: "mock:window", shortCircuit: true };
    if (specifier.endsWith("/process-manager.js")) return { url: "mock:process-manager", shortCircuit: true };
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === "mock:electron") {
      return {
        format: "module",
        shortCircuit: true,
        source: `
          const { ipcHandlers, state } = globalThis.__MAIN100__;
          export const ipcMain = {
            handle(channel, fn) { ipcHandlers.set(channel, fn); },
          };
          export const app = {
            isPackaged: false,
            getVersion: () => "0.1.1",
            getPath(name) {
              if (name === "userData") return state.userData;
              if (name === "downloads") return state.downloads;
              if (name === "crashDumps") {
                if (state.crashDumpsThrows) throw new Error("no crashDumps");
                return state.crashDumps;
              }
              return state.userData;
            },
            relaunch() { state.relaunchCalls++; },
            exit(code) { state.exitCodes.push(code); },
          };
          export const BrowserWindow = {
            getAllWindows: () => (state.focusedWin ? [state.focusedWin] : []),
            getFocusedWindow: () => state.focusedWin,
            fromWebContents: (sender) => sender?.win ?? null,
          };
          export const dialog = {
            showSaveDialog: async () => state.saveDialogRes,
            showOpenDialog: async () => state.openDialogRes,
          };
          export const shell = {
            openExternal: async (u) => { state.openExternalUrls.push(u); },
            openPath: async () => state.openPathResult,
            showItemInFolder: (p) => { state.showItemPaths.push(p); },
          };
          export const session = {
            defaultSession: {
              clearCache: async () => { if (state.clearCacheThrows) throw new Error("cache fail"); },
              clearCodeCaches: async () => { if (state.clearCodeCachesThrows) throw new Error("code cache fail"); },
              clearStorageData: async () => { if (state.clearStorageThrows) throw new Error("storage fail"); },
            },
          };
        `,
      };
    }
    if (url === "mock:electron-store") {
      return {
        format: "module",
        shortCircuit: true,
        source: `
          import fs from "node:fs";
          import path from "node:path";
          const { state } = globalThis.__MAIN100__;
          export default class FakeStore {
            constructor({ name = "config", defaults = {} } = {}) {
              this.path = path.join(state.userData, name + ".json");
              this.defaults = defaults;
              if (!fs.existsSync(this.path)) {
                fs.mkdirSync(path.dirname(this.path), { recursive: true });
                fs.writeFileSync(this.path, JSON.stringify(defaults, null, "\\t") + "\\n");
              }
            }
            get store() {
              if (state.storeReadThrows) throw new Error("corrupt store");
              try { return JSON.parse(fs.readFileSync(this.path, "utf8")); } catch { return { ...this.defaults }; }
            }
            set store(val) {
              fs.mkdirSync(path.dirname(this.path), { recursive: true });
              fs.writeFileSync(this.path, JSON.stringify(val, null, "\\t") + "\\n");
            }
            clear() {
              fs.writeFileSync(this.path, JSON.stringify(this.defaults, null, "\\t") + "\\n");
            }
          }
        `,
      };
    }
    if (url === "mock:window") {
      return {
        format: "module",
        shortCircuit: true,
        source: `
          const { state } = globalThis.__MAIN100__;
          export function createSecondaryWindow(route) { state.windowsOpened.push(route); }
        `,
      };
    }
    if (url === "mock:process-manager") {
      return {
        format: "module",
        shortCircuit: true,
        source: `
          const { state } = globalThis.__MAIN100__;
          export function getRunningIds() { return [...state.runningProcessIds]; }
          export async function startProject(project, repo) { state.startedProjects.push({ project, repo }); }
          export function stopProcess(id) { state.stoppedProcesses.push(id); }
          export function stopAllProcesses() { state.stoppedProcesses.push("__ALL__"); }
        `,
      };
    }
    return nextLoad(url, context);
  },
});

const chokidar = (await import("chokidar")).default;
const { DEFAULT_CONFIG } = await import("../src/config/defaults.js");
DEFAULT_CONFIG.mockRulesFile = path.join(ROOT_TMP, "mock-assets", "mock-rules.json");
DEFAULT_CONFIG.mockDataDir = path.join(ROOT_TMP, "mock-assets", "mock-data");
const { applyFlatMockPatch, normalizeConfig, normalizeGroup } = await import("../src/config/normalize.js");
const storeMod = await import("../src/config/store.js");
const { createMockServiceId } = await import("../src/mock/service-id.js");
const recorderMod = await import("../src/mock/recorder.js");
const daemonClient = await import("../src/mock/daemon-client.js");
const mockServiceMod = await import("../src/mock/service.js");
const { registerConfigIpc } = await import("../src/ipc/config.js");
const { registerProjectIpc } = await import("../src/ipc/project.js");
const { registerCleanupIpc } = await import("../src/ipc/cleanup.js");
const { registerMockIpc } = await import("../src/mock/ipc.js");
const { ensureUserMockAssets } = await import("../src/mock/user-assets.js");
const { writeMockRuntime } = await import("../src/mock/runtime.js");
const { cliPaths } = await import("../src/cli/user-data.js");

function invoke(channel, ...args) {
  const fn = ipcHandlers.get(channel);
  assert.ok(fn, `IPC handler not registered: ${channel}`);
  return fn({ sender: { win: electronState.focusedWin } }, ...args);
}

async function freePort() {
  const srv = net.createServer();
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const { port } = srv.address();
  await new Promise((r) => srv.close(r));
  return port;
}

async function startHttpServer(t, handler) {
  const server = http.createServer(handler);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();
  t.after(
    () =>
      new Promise((r) => {
        server.closeAllConnections?.();
        server.close(() => r());
      }),
  );
  return { server, port, url: `http://127.0.0.1:${port}` };
}

function writeSpec(dir) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "demo.json"),
    JSON.stringify({
      openapi: "3.0.3",
      info: { title: "demo", version: "1.0.0" },
      paths: {
        "/api/ping": {
          get: {
            summary: "Ping",
            responses: {
              200: {
                description: "ok",
                content: {
                  "application/json": {
                    schema: { type: "object", properties: { ok: { type: "boolean", example: true } } },
                  },
                },
              },
            },
          },
        },
      },
    }),
  );
}

test.after(() => {
  daemonClient.detachMock();
  fs.rmSync(ROOT_TMP, { recursive: true, force: true });
});

// ─── 1. service-id.js / normalize.js / recorder.js 剩余分支 ─────────────────

test("service-id / normalize / recorder 补齐 100% 分支", (t) => {
  // service-id.js: createMockServiceId 两次碰撞进入 for 循环递进
  const nowMock = t.mock.method(Date, "now", () => 1700000000000);
  try {
    const base = `svc-${(1700000000000).toString(36)}`;
    const id = createMockServiceId([{ id: base }, { id: `${base}-2` }]);
    assert.equal(id, `${base}-3`);
  } finally {
    nowMock.mock.restore();
  }

  // normalize.js: 空白 key/name/label/host/[]、projects 含 undefined、applyFlatMockPatch 缺省 defaultMockServiceId、rangeTest 兜底
  const g = normalizeGroup({
    key: "   ",
    label: "   ",
    projects: [undefined, { key: "   ", name: "   ", command: "pnpm dev" }],
  });
  assert.equal(g.key, "repo-1");
  assert.equal(g.label, "repo-1");
  assert.equal(g.projects[0].key, "project-1");
  assert.equal(g.projects[1].key, "project-2");
  assert.equal(g.projects[1].name, "project-2");

  const cfg = normalizeConfig({
    mockServices: [
      { id: "   ", name: "   ", host: "   ", port: 3002 },
      { id: "   ", name: "   ", host: "[]", port: 3003 },
    ],
    watchedPorts: "not-array",
    rangeTest: null,
  });
  assert.equal(cfg.mockServices[0].id, "default");
  assert.equal(cfg.mockServices[1].id, "svc-2");
  assert.equal(cfg.mockServices[1].host, "0.0.0.0");

  const patched = applyFlatMockPatch(
    { mockServices: [{ id: "svc-x", port: 3002 }] },
    { mockPort: 3099 },
  );
  assert.equal(patched.mockServices[0].port, 3099);

  // recorder.js: writeRulesFile 抛错时 catch 打印错误不崩
  const scenesDir = path.join(ROOT_TMP, "rec-err-scenes");
  recorderMod.startRecording({ serviceId: "rec-err", sceneName: "s1", scenesDir });
  const renameMock = t.mock.method(fs, "renameSync", () => {
    throw new Error("disk full");
  });
  const errMock = t.mock.method(console, "error", () => {});
  try {
    recorderMod.handleRecordedEntry(
      { kind: "proxy", status: 200, method: "GET", path: "/api/x", responseIsJson: true, responseBody: { a: 1 } },
      "rec-err",
    );
    assert.ok(errMock.mock.calls.length >= 1);
  } finally {
    errMock.mock.restore();
    renameMock.mock.restore();
    recorderMod.stopRecording("rec-err");
  }
});

// ─── 2. src/config/store.js 100% ─────────────────────────────────────────────

test("config/store.js：initStore / watchExternalChanges / onExternalConfigChange / reloadConfig / resetStore / saveConfig", (t) => {
  const watchers = [];
  const watchMock = t.mock.method(chokidar, "watch", () => {
    const ee = new EventEmitter();
    ee.close = async () => {};
    watchers.push(ee);
    return ee;
  });
  const errMock = t.mock.method(console, "error", () => {});

  try {
    // 1) chokidar.watch 抛同步错走 catch（lines 43-45）
    watchMock.mock.mockImplementationOnce(() => {
      throw new Error("watch init failed");
    });
    storeMod.initStore();
    assert.ok(errMock.mock.calls.length >= 1);

    // 2) 正常 initStore + 外部修改监听 + 同内容跳过 + 异内容通知 + watcher error + unsubscribe
    storeMod.initStore();
    const w = watchers.at(-1);
    assert.ok(w);
    const changes = [];
    const unsub = storeMod.onExternalConfigChange((prev, next) => changes.push({ prev, next }));

    // 同内容触发 change → 跳过
    w.emit("change");
    assert.equal(changes.length, 0);

    // 外部改写 config.json → 触发通知
    const cfgPath = path.join(ROOT_TMP, "config.json");
    const raw = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    raw.sidebarWidth = 310;
    fs.writeFileSync(cfgPath, JSON.stringify(raw, null, "\t"));
    w.emit("change");
    assert.equal(changes.length, 1);
    assert.equal(storeMod.getConfig().sidebarWidth, 310);

    // watcher error（Error 与 字符串）
    w.emit("error", new Error("watch err"));
    w.emit("error", "raw watch err");

    unsub();

    // 3) loadFromDisk 抛错回退 normalizeConfig()
    electronState.storeReadThrows = true;
    const fallback = storeMod.reloadConfig();
    assert.equal(fallback.defaultMockServiceId, "default");
    electronState.storeReadThrows = false;

    // 4) saveConfig + reloadConfig + resetStore
    storeMod.saveConfig({ sidebarWidth: 333 });
    assert.equal(storeMod.getConfig().sidebarWidth, 333);
    assert.equal(storeMod.reloadConfig().sidebarWidth, 333);
    storeMod.resetStore();
    assert.equal(storeMod.getConfig().sidebarWidth, 248);
  } finally {
    errMock.mock.restore();
    watchMock.mock.restore();
  }
});

// ─── 3. src/ipc/config.js + src/ipc/project.js + src/ipc/cleanup.js ──────────

test("ipc/config.js + ipc/project.js + ipc/cleanup.js 全分支", async (t) => {
  const watchers = [];
  const watchMock = t.mock.method(chokidar, "watch", () => {
    const ee = new EventEmitter();
    ee.close = async () => {};
    watchers.push(ee);
    return ee;
  });

  try {
    storeMod.initStore();
    const { rulesFile: defRulesFile } = ensureUserMockAssets();
    storeMod.saveConfig({ mockRulesFile: defRulesFile });
    const w = watchers.at(-1);
    registerConfigIpc();
    registerProjectIpc();
    registerCleanupIpc();

    // ── config IPC ──
    const cfg0 = await invoke("get-config");
    assert.equal(cfg0._appVersion, "0.1.1");

    const p0 = await freePort();
    const p1 = await freePort();
    const repoDir = path.join(ROOT_TMP, "repo-web");
    fs.mkdirSync(repoDir, { recursive: true });
    const setRes = await invoke("set-config", {
      frontendProjectGroups: [
        { key: "web", label: "Web", path: repoDir, projects: [{ key: "app", name: "App", command: "pnpm dev" }] },
        { key: "empty", label: "Empty", path: repoDir, projects: [{ key: "p2", name: "P2", command: "pnpm dev" }] },
      ],
      mockServices: [
        { id: "default", name: "默认", host: "127.0.0.1", port: p0, specPath: "" },
        { id: "svc-b", name: "服务B", host: "127.0.0.1", port: p1, specPath: "" },
      ],
    });
    assert.equal(setRes.success, true);
    assert.ok(electronState.stoppedProcesses.includes("__ALL__"));

    // 外部删除 svc-b 触发 onExternalConfigChange 分支
    const cfgFile = path.join(ROOT_TMP, "config.json");
    const disk = JSON.parse(fs.readFileSync(cfgFile, "utf8"));
    disk.mockServices = [disk.mockServices[0]];
    fs.writeFileSync(cfgFile, JSON.stringify(disk, null, "\t"));
    w.emit("change");
    assert.equal(storeMod.getConfig().mockServices.length, 1);

    // ── project IPC ──
    assert.equal(typeof (await invoke("get-project-log", "web:app")), "string");
    await invoke("open-logs-window");
    await invoke("open-window", "/mock-services");
    assert.deepEqual(electronState.windowsOpened, ["/projects/logs", "/mock-services"]);

    assert.equal((await invoke("open-external", "https://example.com")).success, true);
    assert.equal((await invoke("open-external", "file:///etc/passwd")).success, false);

    await invoke("close-window");
    assert.equal(electronState.focusedWin.closeCalls, 1);
    const closeHandler = ipcHandlers.get("close-window");
    await closeHandler({ sender: {} }); // win 为 null 早退

    const projects = await invoke("get-projects");
    assert.equal(projects.length, 2);
    electronState.runningProcessIds = ["web:app"];
    assert.ok((await invoke("get-running")).includes("web:app"));

    assert.equal((await invoke("start-project", "missing")).success, false);
    // 路径未配置（通过直接改内存配置测试）
    const emptyProj = storeMod.getConfig().frontendProjectGroups[1];
    emptyProj.path = "";
    assert.equal((await invoke("start-project", "empty:p2")).success, false);
    assert.equal((await invoke("start-project", "web:app")).success, true);
    assert.equal((await invoke("stop-project", "web:app")).success, true);

    assert.equal((await invoke("open-directory", "")).success, false);
    const newDir = path.join(ROOT_TMP, "auto-created-dir");
    assert.equal((await invoke("open-directory", newDir)).success, false);
    assert.equal((await invoke("open-directory", newDir, { create: true })).success, true);
    electronState.openPathResult = "finder failed";
    assert.equal((await invoke("open-directory", newDir)).success, false);
    electronState.openPathResult = "";

    electronState.openDialogRes = { canceled: true, filePaths: [] };
    assert.equal(await invoke("select-directory"), null);
    electronState.openDialogRes = { canceled: false, filePaths: [repoDir] };
    assert.equal(await invoke("select-directory"), repoDir);

    // ── cleanup IPC ──
    fs.mkdirSync(path.join(ROOT_TMP, "Cache", "sub"), { recursive: true });
    fs.writeFileSync(path.join(ROOT_TMP, "Cache", "sub", "a.bin"), "1234");
    fs.symlinkSync("/nonexistent/broken-target", path.join(ROOT_TMP, "Cache", "broken-link"));
    fs.writeFileSync(path.join(ROOT_TMP, "Cookies"), "56");
    fs.writeFileSync(path.join(ROOT_TMP, "SharedStorage"), "78");
    fs.mkdirSync(path.join(ROOT_TMP, "Trust Tokens"), { recursive: true });
    fs.writeFileSync(path.join(ROOT_TMP, "Trust Tokens", "t"), "9");
    fs.writeFileSync(path.join(DOWNLOADS_TMP, "vjtools-0.1.0.dmg"), "dmgdata");
    fs.symlinkSync("/nonexistent/broken.dmg", path.join(DOWNLOADS_TMP, "vjtools-broken.dmg"));
    fs.writeFileSync(path.join(CRASH_TMP, "c.dmp"), "crash");
    fs.writeFileSync(path.join(ROOT_TMP, "window-state.json"), "{}");

    const infoRes = await invoke("get-cleanup-info");
    assert.equal(infoRes.success, true);
    assert.ok(infoRes.info.appCacheBytes > 0);
    assert.ok(infoRes.info.dmgInstallersBytes > 0);
    assert.ok(infoRes.info.crashReportsBytes > 0);
    assert.ok(infoRes.info.webviewStorageBytes > 0);

    // 正常清理所有项（含 config 触发 scheduleRelaunch，仅拦截 500ms 重启定时器）
    const origSetTimeout = globalThis.setTimeout;
    const stMock = t.mock.method(globalThis, "setTimeout", (fn, ms, ...args) => {
      if (ms === 500) {
        fn();
        return 0;
      }
      return origSetTimeout(fn, ms, ...args);
    });
    try {
      electronState.clearCodeCachesThrows = true;
      electronState.clearStorageThrows = true;
      const cleanRes = await invoke("run-cleanup", {
        targets: ["appCache", "dmgInstallers", "crashReports", "webviewStorage", "windowState", "mockData", "config"],
      });
      assert.equal(cleanRes.success, true);
      assert.equal(cleanRes.results.appCache.ok, true);
      assert.equal(cleanRes.results.dmgInstallers.ok, true);
      assert.equal(cleanRes.results.crashReports.ok, true);
      assert.equal(cleanRes.results.webviewStorage.ok, true);
      assert.equal(cleanRes.results.windowState.ok, true);
      assert.equal(cleanRes.results.mockData.ok, true);
      // clearStorageThrows=true 时 config 的 clearRendererLocalStorage 抛错 → 覆盖 config 失败分支
      assert.equal(cleanRes.results.config.ok, false);

      // 恢复 clearStorageThrows=false，让 config 成功并触发 scheduleRelaunch
      electronState.clearStorageThrows = false;
      electronState.clearCodeCachesThrows = false;
      const cleanCfg = await invoke("run-cleanup", { targets: ["config"] });
      assert.equal(cleanCfg.results.config.ok, true);
      assert.equal(cleanCfg.relaunching, true);
      assert.ok(electronState.relaunchCalls >= 1);

      // crashDumps 抛错回退 Crashpad + appCache 失败分支 + 非数组 targets + downloads 缺失
      electronState.crashDumpsThrows = true;
      electronState.clearCacheThrows = true;
      const origDownloads = electronState.downloads;
      electronState.downloads = path.join(ROOT_TMP, "no-such-downloads");
      const failCache = await invoke("run-cleanup", { targets: ["appCache", "crashReports", "dmgInstallers"] });
      assert.equal(failCache.results.appCache.ok, false);
      assert.equal(failCache.results.crashReports.ok, true);
      await invoke("run-cleanup", { targets: "not-array" });
      electronState.downloads = origDownloads;

      // rmSync 抛错覆盖 windowState / mockData / forceDelete / clearCrashReports / clearWebviewStorage catch 分支
      const rmMock = t.mock.method(fs, "rmSync", () => {
        throw new Error("ebusy");
      });
      try {
        electronState.clearCacheThrows = false;
        const rmErrRes = await invoke("run-cleanup", {
          targets: ["appCache", "crashReports", "webviewStorage", "windowState", "mockData"],
        });
        assert.equal(rmErrRes.results.windowState.ok, false);
        assert.equal(rmErrRes.results.mockData.ok, false);
      } finally {
        rmMock.mock.restore();
      }

      // resetMockData 时 stopMockService 抛错（端口被外部数据目录 mock 占用）→ 走 lines 129-130 catch 忽略
      const foreignSrv = await startHttpServer(t, (_req, resHttp) => {
        resHttp.writeHead(200, { "content-type": "application/json" });
        resHttp.end(
          JSON.stringify({
            ok: true,
            owner: "cli",
            pid: process.pid,
            userDataDir: "/other/cleanup-ud",
            mockRulesFile: "/other/cleanup-ud/mock-assets/mock-rules.json",
          }),
        );
      });
      storeMod.saveConfig({
        mockServices: [{ id: "default", name: "默认", host: "127.0.0.1", port: foreignSrv.port, specPath: "" }],
      });
      const foreignClean = await invoke("run-cleanup", { targets: ["mockData"] });
      assert.equal(foreignClean.results.mockData.ok, true);

      // dmgInstallers / crashReports / webviewStorage 外层 catch 分支（app.getPath 抛错）
      const { app: mockApp } = await import("electron");
      const gpMock = t.mock.method(mockApp, "getPath", () => {
        throw new Error("path unavailable");
      });
      try {
        const outerErr = await invoke("run-cleanup", {
          targets: ["dmgInstallers", "crashReports", "webviewStorage"],
        });
        assert.equal(outerErr.results.dmgInstallers.ok, false);
        assert.equal(outerErr.results.crashReports.ok, false);
        assert.equal(outerErr.results.webviewStorage.ok, false);
      } finally {
        gpMock.mock.restore();
      }
    } finally {
      electronState.crashDumpsThrows = false;
      electronState.clearCacheThrows = false;
      electronState.clearCodeCachesThrows = false;
      electronState.clearStorageThrows = false;
      stMock.mock.restore();
    }
  } finally {
    watchMock.mock.restore();
  }
});

// ─── 4. src/mock/ipc.js 全量 IPC + CLI 基层集成 ──────────────────────────────

test("mock/ipc.js：增删改默认服务（走 CLI 基层）、规则、场景、录制、curl、schema、打开目录全分支", async (t) => {
  const watchMock = t.mock.method(chokidar, "watch", () => {
    const ee = new EventEmitter();
    ee.close = async () => {};
    return ee;
  });
  try {
    storeMod.initStore();
    const { rulesFile: defRulesFile } = ensureUserMockAssets();
    storeMod.saveConfig({ mockRulesFile: defRulesFile });
    registerMockIpc();

    const specDir = path.join(ROOT_TMP, "ipc-specs");
    writeSpec(specDir);
    const p0 = await freePort();
    const p1 = await freePort();

    // 1) update-mock-service / add-mock-service / set-default-mock-service / delete-mock-service（走 CLI 基层）
    let res = await invoke("update-mock-service", {
      serviceId: "default",
      patch: { name: "主服务", host: "127.0.0.1", port: p0, specPath: specDir, mockAll: true },
    });
    assert.equal(res.success, true);
    assert.equal(res.service.name, "主服务");

    res = await invoke("add-mock-service", {
      id: "svc-ipc",
      name: "IPC服务",
      host: "127.0.0.1",
      port: p1,
      specPath: specDir,
      mockAll: true,
    });
    assert.equal(res.success, true);
    assert.equal(res.config.mockServices.length, 2);

    res = await invoke("set-default-mock-service", { serviceId: "svc-ipc" });
    assert.equal(res.success, true);
    assert.equal(res.config.defaultMockServiceId, "svc-ipc");

    // 未知 serviceId 报错
    res = await invoke("get-mock-routes", { serviceId: "does-not-exist" });
    assert.equal(res.success, false);
    assert.match(res.error, /Mock 服务不存在或已被删除/);

    // 2) routes / rules / schema / preview（含裸字符串 serviceId 与缺省 payload）
    res = await invoke("get-mock-routes");
    assert.equal(res.success, true);
    res = await invoke("get-mock-routes", "svc-ipc");
    assert.equal(res.success, true);
    assert.equal(res.routes.length, 1);

    res = await invoke("save-mock-rules", { serviceId: "svc-ipc" });
    assert.equal(res.success, true);
    res = await invoke("save-mock-rules", {
      serviceId: "svc-ipc",
      rulesJson: JSON.stringify([{ method: "GET", path: "/api/ping", response: { ok: true } }]),
    });
    assert.equal(res.success, true);

    res = await invoke("get-mock-rules", "svc-ipc");
    assert.equal(res.success, true);
    assert.equal(JSON.parse(res.rulesJson).length, 1);

    res = await invoke("get-mock-request-schema", { serviceId: "svc-ipc", method: "GET", path: "/api/ping" });
    assert.equal(res.success, true);
    res = await invoke("preview-mock-response", { serviceId: "svc-ipc", method: "GET", path: "/api/ping" });
    assert.equal(res.success, true);

    // 3) recording + scenes（含 create / merge / recording guard / apply / rename / export / import / edit / delete）
    res = await invoke("start-mock-recording", { serviceId: "svc-ipc", name: "录屏场景", excludeMock: true });
    assert.equal(res.success, true);
    res = await invoke("get-mock-recording", { serviceId: "svc-ipc" });
    assert.equal(res.recording.enabled, true);

    // 录制中禁止写入或编辑该场景
    res = await invoke("add-rules-to-mock-scene", {
      serviceId: "svc-ipc",
      name: "录屏场景",
      rulesJson: JSON.stringify([{ method: "GET", path: "/a", response: {} }]),
    });
    assert.equal(res.success, false);
    res = await invoke("save-mock-scene-rules", {
      serviceId: "svc-ipc",
      name: "录屏场景",
      rulesJson: "[]",
    });
    assert.equal(res.success, false);

    res = await invoke("stop-mock-recording", { serviceId: "svc-ipc" });
    assert.equal(res.success, true);

    res = await invoke("save-mock-scene", { serviceId: "svc-ipc", name: "场景一" });
    assert.equal(res.success, true);
    res = await invoke("add-rules-to-mock-scene", {
      serviceId: "svc-ipc",
      name: "场景一",
      mode: "create",
      rulesJson: JSON.stringify([{ method: "GET", path: "/a", response: {} }]),
    });
    assert.equal(res.success, false); // 已存在
    res = await invoke("add-rules-to-mock-scene", {
      serviceId: "svc-ipc",
      name: "场景一",
      mode: "merge",
      rulesJson: JSON.stringify([{ method: "GET", path: "/b", response: { b: 1 } }]),
    });
    assert.equal(res.success, true);
    res = await invoke("add-rules-to-mock-scene", { serviceId: "svc-ipc", name: "场景二", mode: "create" });
    assert.equal(res.success, false);
    res = await invoke("add-rules-to-mock-scene", {
      serviceId: "svc-ipc",
      name: "场景二",
      mode: "create",
      rulesJson: JSON.stringify([{ method: "GET", path: "/c", response: { c: 1 } }]),
    });
    assert.equal(res.success, true);

    res = await invoke("list-mock-scenes", { serviceId: "svc-ipc" });
    assert.ok(res.scenes.length >= 2);
    res = await invoke("get-mock-scene-rules", { serviceId: "svc-ipc", name: "场景二" });
    assert.equal(res.success, true);
    res = await invoke("save-mock-scene-rules", { serviceId: "svc-ipc", name: "场景二" });
    assert.equal(res.success, true);
    res = await invoke("save-mock-scene-rules", {
      serviceId: "svc-ipc",
      name: "场景二",
      rulesJson: JSON.stringify([{ method: "GET", path: "/c", response: { c: 2 } }]),
    });
    assert.equal(res.success, true);

    res = await invoke("apply-mock-scene", { serviceId: "svc-ipc", name: "不存在" });
    assert.equal(res.success, false);
    res = await invoke("apply-mock-scene", { serviceId: "svc-ipc", name: "场景二" });
    assert.equal(res.success, true);

    res = await invoke("rename-mock-scene", { serviceId: "svc-ipc", oldName: "场景二", newName: "场景二改" });
    assert.equal(res.success, true);

    // export / import scene
    const exportedFile = path.join(ROOT_TMP, "exported.json");
    electronState.saveDialogRes = { canceled: true };
    assert.equal((await invoke("export-mock-scene", { serviceId: "svc-ipc", name: "场景二改" })).canceled, true);
    electronState.saveDialogRes = { canceled: false, filePath: exportedFile };
    assert.equal((await invoke("export-mock-scene", { serviceId: "svc-ipc", name: "场景二改" })).canceled, false);
    assert.equal((await invoke("export-mock-scene", { serviceId: "svc-ipc", name: "不存在" })).success, false);

    electronState.openDialogRes = { canceled: true, filePaths: [] };
    assert.equal((await invoke("import-mock-scene", { serviceId: "svc-ipc" })).canceled, true);
    electronState.openDialogRes = { canceled: false, filePaths: [exportedFile] };
    assert.equal((await invoke("import-mock-scene", { serviceId: "svc-ipc" })).canceled, false);
    // 再次导入同名 → uniqueSceneName 追加 (2)
    const imp2 = await invoke("import-mock-scene", { serviceId: "svc-ipc" });
    assert.equal(imp2.name, "exported (2)");

    const badJsonFile = path.join(ROOT_TMP, "bad.json");
    fs.writeFileSync(badJsonFile, "{bad");
    electronState.openDialogRes = { canceled: false, filePaths: [badJsonFile] };
    assert.equal((await invoke("import-mock-scene", { serviceId: "svc-ipc" })).success, false);

    const objJsonFile = path.join(ROOT_TMP, "obj.json");
    fs.writeFileSync(objJsonFile, "{}");
    electronState.openDialogRes = { canceled: false, filePaths: [objJsonFile] };
    assert.equal((await invoke("import-mock-scene", { serviceId: "svc-ipc" })).success, false);

    // 文件名全是非法字符 → uniqueSceneName catch 回退「导入场景」
    const weirdNameFile = path.join(ROOT_TMP, "<<<.json");
    fs.writeFileSync(weirdNameFile, JSON.stringify([{ method: "GET", path: "/w", response: { ok: 1 } }]));
    electronState.openDialogRes = { canceled: false, filePaths: [weirdNameFile] };
    const impWeird = await invoke("import-mock-scene", { serviceId: "svc-ipc" });
    assert.equal(impWeird.name, "导入场景");

    res = await invoke("delete-mock-scene", { serviceId: "svc-ipc", name: "场景二改" });
    assert.equal(res.success, true);

    // 4) inspect-spec-dir / convert-swagger-spec / save-swagger-spec
    assert.equal((await invoke("inspect-spec-dir", "")).success, false);
    assert.equal((await invoke("inspect-spec-dir", path.join(ROOT_TMP, "missing-dir"))).exists, false);
    assert.equal((await invoke("inspect-spec-dir", exportedFile)).success, false);
    const insp = await invoke("inspect-spec-dir", specDir);
    assert.equal(insp.exists, true);

    assert.equal((await invoke("convert-swagger-spec", { sourceType: "text", value: "" })).success, false);
    assert.equal((await invoke("convert-swagger-spec", { sourceType: "text", value: "{bad" })).success, false);
    const docText = fs.readFileSync(path.join(specDir, "demo.json"), "utf8");
    assert.equal((await invoke("convert-swagger-spec", { sourceType: "text", value: docText })).success, true);

    const docSrv = await startHttpServer(t, (req, resHttp) => {
      if (req.url === "/ok") {
        resHttp.writeHead(200, { "content-type": "application/json" });
        resHttp.end(docText);
      } else if (req.url === "/badjson") {
        resHttp.writeHead(200);
        resHttp.end("{bad");
      } else {
        resHttp.writeHead(500);
        resHttp.end("err");
      }
    });
    assert.equal((await invoke("convert-swagger-spec", { sourceType: "url", value: `${docSrv.url}/ok` })).success, true);
    assert.equal((await invoke("convert-swagger-spec", { sourceType: "url", value: `127.0.0.1:${docSrv.port}/ok` })).success, true);
    assert.equal((await invoke("convert-swagger-spec", { sourceType: "url", value: `${docSrv.url}/badjson` })).success, false);
    assert.equal((await invoke("convert-swagger-spec", { sourceType: "url", value: `${docSrv.url}/500` })).success, false);

    electronState.saveDialogRes = { canceled: true };
    assert.equal((await invoke("save-swagger-spec", { content: "{}" })).canceled, true);
    const savedSpec = path.join(ROOT_TMP, "saved-spec.json");
    electronState.saveDialogRes = { canceled: false, filePath: savedSpec };
    assert.equal((await invoke("save-swagger-spec", {})).filePath, savedSpec);
    assert.equal((await invoke("save-swagger-spec", { content: "{}", defaultFilename: "x.json" })).filePath, savedSpec);

    // 5) open-mock-rules-file / open-mock-rules-folder（含缺失自动创建与 openPath 报错）
    const svcPaths = cliPaths(ROOT_TMP, "svc-ipc");
    fs.rmSync(svcPaths.rulesFile, { force: true });
    assert.equal((await invoke("open-mock-rules-file", { serviceId: "svc-ipc" })).success, true);
    assert.equal((await invoke("open-mock-rules-file", { serviceId: "svc-ipc", scene: "场景一" })).success, true);
    assert.equal((await invoke("open-mock-rules-file", { serviceId: "svc-ipc", scene: "不存在" })).success, false);
    fs.rmSync(svcPaths.rulesFile, { force: true });
    assert.equal((await invoke("open-mock-rules-folder", { serviceId: "svc-ipc" })).success, true);
    const svcScenesDir = path.join(path.dirname(svcPaths.rulesFile), "scenes");
    const savedScenes = fs.readdirSync(svcScenesDir).map((f) => [f, fs.readFileSync(path.join(svcScenesDir, f))]);
    fs.rmSync(svcScenesDir, { recursive: true, force: true });
    assert.equal((await invoke("open-mock-rules-folder", { serviceId: "svc-ipc", openScenesDir: true })).success, true);
    for (const [f, content] of savedScenes) fs.writeFileSync(path.join(svcScenesDir, f), content);
    assert.equal((await invoke("open-mock-rules-folder", { serviceId: "svc-ipc", scene: "场景一" })).success, true);
    assert.equal((await invoke("open-mock-rules-folder", { serviceId: "svc-ipc", scene: "不存在" })).success, false);
    electronState.openPathResult = "cannot open";
    assert.equal((await invoke("open-mock-rules-file", { serviceId: "svc-ipc" })).success, false);
    assert.equal((await invoke("open-mock-rules-folder", { serviceId: "svc-ipc", openScenesDir: true })).success, false);
    electronState.openPathResult = "";

    // 6) execute-mock-backend-curl / execute-mock-local-curl（正常、variant/sequence/无 source 头、无 token、ftp 协议、校验失败、连接失败）
    let echoHeaderMode = "plain";
    const echoSrv = await startHttpServer(t, (req, resHttp) => {
      const headers = { "content-type": "application/json" };
      if (echoHeaderMode === "variant") {
        headers["x-mock-source"] = "rule-variant";
        headers["x-mock-variant"] = "vip";
      } else if (echoHeaderMode === "sequence") {
        headers["x-mock-source"] = "rule-sequence";
        headers["x-mock-sequence"] = "1/2";
      }
      resHttp.writeHead(200, headers);
      resHttp.end(JSON.stringify({ url: req.url, auth: req.headers.authorization || "" }));
    });
    assert.equal((await invoke("execute-mock-backend-curl", { serviceId: "svc-ipc", method: "GET", path: "/echo" })).success, false);
    // 非 http/https 后端地址被 getBackendUrl 拒绝
    const svcObj = storeMod.getConfig().mockServices.find((s) => s.id === "svc-ipc");
    svcObj.backendBaseUrl = "ftp://127.0.0.1:9000";
    assert.equal((await invoke("execute-mock-backend-curl", { serviceId: "svc-ipc", method: "GET", path: "/echo" })).success, false);
    await invoke("update-mock-service", {
      serviceId: "svc-ipc",
      patch: { backendBaseUrl: echoSrv.url, vjToken: "" },
    });
    assert.equal((await invoke("execute-mock-backend-curl", { serviceId: "svc-ipc", method: "GET", path: "no-slash" })).success, false);
    assert.equal((await invoke("execute-mock-backend-curl", { serviceId: "svc-ipc", method: "GET", path: "/echo", params: [] })).success, false);
    // 无 token + 缺省 method(GET) + scalar/null/array params + 无 x-mock-source 头
    assert.equal(
      (await invoke("execute-mock-backend-curl", { serviceId: "svc-ipc", path: "/echo", params: { k: "v", n: undefined, arr: [null, "2"] } })).success,
      true,
    );
    // 带 token + variant / sequence 响应头日志格式化
    await invoke("update-mock-service", {
      serviceId: "svc-ipc",
      patch: { vjToken: "Bearer t1" },
    });
    echoHeaderMode = "variant";
    const curlRes = await invoke("execute-mock-backend-curl", {
      serviceId: "svc-ipc",
      method: "POST",
      path: "/echo",
      params: { a: ["1", "2"], b: null },
      body: JSON.stringify({ x: 1 }),
    });
    assert.equal(curlRes.success, true);
    assert.match(curlRes.output, /Bearer t1/);
    echoHeaderMode = "sequence";
    assert.equal((await invoke("execute-mock-backend-curl", { serviceId: "svc-ipc", method: "GET", path: "/echo" })).success, true);
    // local curl 对未启动端口触发 curl 失败分支
    assert.equal((await invoke("execute-mock-local-curl", { serviceId: "svc-ipc", method: "GET", path: "/api/ping" })).success, false);

    // 7) start-mock / stop-mock / generate-mock-spec / refresh / history / reset-sequence / delete-mock-service
    assert.equal((await invoke("generate-mock-spec", { serviceId: "svc-ipc" })).success, false);
    assert.equal((await invoke("start-mock", { serviceId: "svc-ipc" })).success, true);
    t.after(() => invoke("stop-mock", { serviceId: "svc-ipc" }).catch(() => {}));
    assert.equal((await invoke("execute-mock-local-curl", { serviceId: "svc-ipc", method: "GET", path: "/api/ping" })).success, true);
    assert.equal((await invoke("stop-mock", { serviceId: "svc-ipc" })).success, true);
    assert.equal((await invoke("refresh-mock-status", { serviceId: "svc-ipc" })).success, true);
    assert.equal((await invoke("refresh-all-mock-statuses")).success, true);
    assert.equal((await invoke("get-mock-history", { serviceId: "svc-ipc" })).success, true);
    assert.equal((await invoke("clear-mock-history", { serviceId: "svc-ipc" })).success, true);
    assert.equal((await invoke("reset-mock-sequence", { serviceId: "svc-ipc" })).success, true);

    // 删除 svc-ipc（走 CLI removeMockService，自动切回 default）
    const delRes = await invoke("delete-mock-service", { serviceId: "svc-ipc" });
    assert.equal(delRes.success, true);
    assert.equal(delRes.config.mockServices.length, 1);
    assert.equal(delRes.config.defaultMockServiceId, "default");
  } finally {
    watchMock.mock.restore();
  }
});

// ─── 5. src/mock/daemon-client.js + src/mock/service.js 100% 剩余分支 ───────

test("mock/daemon-client.js + mock/service.js 剩余异常/边界分支", async (t) => {
  const watchMock = t.mock.method(chokidar, "watch", () => {
    const ee = new EventEmitter();
    ee.close = async () => {};
    return ee;
  });
  try {
    storeMod.initStore();
    const { rulesFile: defRulesFile } = ensureUserMockAssets();
    const specDir = path.join(ROOT_TMP, "dc-specs");
    writeSpec(specDir);

    // 假 SSE/health/history 服务器，测试：
    // - handleEvent 非法 JSON（lines 414-416）
    // - streamEvents 500 rejected + body.cancel reject（line 381）
    // - streamEvents 404 unsupported → waitUntilGone（lines 367-369）
    // - replayLogFile 文件不存在（lines 275-277）
    // - replayMissedLog 截断 + 中间换行 / 无换行（lines 284-298）
    // - stopMock foreign other（lines 160-162）
    // - fetchMockHistory / clearMockHistory / resetMockSequence 网络异常（lines 438-439, 447, 455-456）
    let eventsMode = "bad-json-then-close";
    let historyStatus = 500;
    let healthOwner = "cli";
    let healthRulesFile = "";
    const dcSrv = await startHttpServer(t, (req, resHttp) => {
      if (req.url === "/__mock/health") {
        resHttp.writeHead(200, { "content-type": "application/json" });
        resHttp.end(
          JSON.stringify({
            ok: true,
            owner: healthOwner,
            pid: process.pid,
            serviceId: "default",
            userDataDir: healthOwner === "cli" && healthRulesFile ? "/other/ud" : ROOT_TMP,
            mockRulesFile: healthRulesFile || cliPaths(ROOT_TMP, "default").rulesFile,
          }),
        );
        return;
      }
      if (req.url === "/__mock/events") {
        if (eventsMode === "500") {
          resHttp.writeHead(500);
          resHttp.end("err");
          return;
        }
        if (eventsMode === "404") {
          resHttp.writeHead(404);
          resHttp.end("no events");
          return;
        }
        resHttp.writeHead(200, { "content-type": "text/event-stream" });
        resHttp.write("event: log\ndata: {invalid-json\n\n");
        resHttp.write("event: log\ndata: \"hello\"\n\n");
        resHttp.end();
        return;
      }
      if (req.url === "/__mock/history") {
        resHttp.writeHead(historyStatus);
        resHttp.end("err");
        return;
      }
      if (req.url === "/__mock/sequence/reset") {
        resHttp.writeHead(500);
        resHttp.end("err");
        return;
      }
      resHttp.writeHead(404);
      resHttp.end();
    });

    storeMod.saveConfig({
      mockRulesFile: defRulesFile,
      mockServices: [
        { id: "default", name: "默认", host: "127.0.0.1", port: dcSrv.port, specPath: specDir, mockAll: true },
      ],
      defaultMockServiceId: "default",
    });

    // (a) attach 遇到不存在的 logFile + 收到坏 JSON SSE 事件 + 断线后 waitForMock 超时 + replayMissedLog（文件不存在、截断、行中截断有/无换行）
    const missingLog = path.join(ROOT_TMP, "no-such.log");
    writeMockRuntime(cliPaths(ROOT_TMP, "default").mockAssetsDir, {
      owner: "cli",
      serviceId: "default",
      pid: process.pid,
      host: "127.0.0.1",
      port: dcSrv.port,
      logFile: missingLog,
    });

    // mock Date.now 让 waitForMock 快速超时（先移走 mock-runtime.json 使 findLiveMockRuntime 为 null，覆盖 line 351）
    let nowJump = false;
    const origNow = Date.now;
    const nowMock = t.mock.method(Date, "now", () => (nowJump ? origNow() + 120_000 : origNow()));
    try {
      await daemonClient.attachIfRunning("default");
      await new Promise((r) => setTimeout(r, 80));
      fs.rmSync(path.join(cliPaths(ROOT_TMP, "default").mockAssetsDir, "mock-runtime.json"), { force: true });
      nowJump = true;
      await new Promise((r) => setTimeout(r, 420));
    } finally {
      nowMock.mock.restore();
      daemonClient.detachMock("default");
    }

    // (b) replayMissedLog 截断 + 行中对齐（有换行与无换行）
    const logFile = path.join(ROOT_TMP, "missed.log");
    fs.writeFileSync(logFile, "abc\n");
    writeMockRuntime(cliPaths(ROOT_TMP, "default").mockAssetsDir, {
      owner: "cli",
      serviceId: "default",
      pid: process.pid,
      host: "127.0.0.1",
      port: dcSrv.port,
      logFile,
    });
    eventsMode = "bad-json-then-close";
    await daemonClient.attachIfRunning("default");
    await new Promise((r) => setTimeout(r, 60));
    // 截断文件（buf.length < offset）触发 offset 重置为 0，并让下一轮再行中截断
    fs.writeFileSync(logFile, "x");
    await new Promise((r) => setTimeout(r, 380));
    // 写无换行的更长内容使 buf[start - 1] !== 0x0a 且无后续换行
    fs.writeFileSync(logFile, "abcdef");
    await new Promise((r) => setTimeout(r, 380));
    // 写带后续换行的内容使 buf[start - 1] !== 0x0a 且有后续换行
    fs.writeFileSync(logFile, "abcdefghij\nnextline\n");
    await new Promise((r) => setTimeout(r, 380));
    daemonClient.detachMock("default");

    // (c) streamEvents 404 → waitUntilGone 轮询一次后 detach
    eventsMode = "404";
    await daemonClient.attachIfRunning("default");
    await new Promise((r) => setTimeout(r, 80));
    daemonClient.detachMock("default");

    // (d) fetchMockHistory / clearMockHistory / resetMockSequence HTTP 错误 & 连接失败
    eventsMode = "500";
    await daemonClient.attachIfRunning("default");
    await new Promise((r) => setTimeout(r, 50));
    assert.deepEqual(await daemonClient.fetchMockHistory("default"), []);
    await daemonClient.clearMockHistory("default");
    await assert.rejects(() => daemonClient.resetMockSequence("default"), /HTTP 500/);

    const origFetch = globalThis.fetch;
    const fetchMock = t.mock.method(globalThis, "fetch", (url, opts) => {
      if (String(url).includes("/__mock/history") || String(url).includes("/__mock/sequence/reset")) {
        return Promise.reject(new Error("net fail"));
      }
      return origFetch(url, opts);
    });
    try {
      assert.deepEqual(await daemonClient.fetchMockHistory("default"), []);
      await daemonClient.clearMockHistory("default");
      await assert.rejects(() => daemonClient.resetMockSequence("default"), /连接不上 mock/);
    } finally {
      fetchMock.mock.restore();
      daemonClient.detachMock("default");
    }

    // (e) stopMock foreign owner="other" + 前台 serve(logFile: null) 重连 + streamEvents body=null / body.cancel reject
    {
      writeMockRuntime(cliPaths(ROOT_TMP, "default").mockAssetsDir, {
        owner: "cli",
        serviceId: "default",
        pid: process.pid,
        host: "127.0.0.1",
        port: dcSrv.port,
        logFile: null,
      });
      const origFetch2 = globalThis.fetch;
      let sseStep = 0;
      const fm2 = t.mock.method(globalThis, "fetch", (url, opts) => {
        if (String(url).includes("/__mock/events")) {
          sseStep++;
          if (sseStep === 1) {
            // 触发 res.body?.cancel().catch(() => {}) (anonymous_34@L381)
            return Promise.resolve({
              ok: false,
              status: 500,
              body: { cancel: () => Promise.reject(new Error("cancel boom")) },
            });
          }
          // 触发 if (!res.body) return { outcome: "closed" } (L384) + replayMissedLog(client, null) (L284)
          return Promise.resolve({ ok: true, status: 200, body: null });
        }
        return origFetch2(url, opts);
      });
      try {
        await daemonClient.attachIfRunning("default");
        await new Promise((r) => setTimeout(r, 1150));
        await new Promise((r) => setTimeout(r, 380));
      } finally {
        fm2.mock.restore();
        daemonClient.detachMock("default");
      }
    }

    fs.rmSync(path.join(cliPaths(ROOT_TMP, "default").mockAssetsDir, "mock-runtime.json"), { force: true });
    healthRulesFile = "/other/ud/mock-assets/mock-rules.json";
    await assert.rejects(() => daemonClient.stopMock("default"), /不是这个数据目录的/);
    // attachIfRunning 在 owner=other 时返回 null
    assert.equal(await daemonClient.attachIfRunning("default"), null);
    healthRulesFile = "";

    // (f) startMock 缺省 serviceId + already 分支 + 启动失败并发 stopMock（命中 startPromise.catch）
    const pReal = await freePort();
    storeMod.saveConfig({
      mockRulesFile: defRulesFile,
      mockServices: [
        { id: "default", name: "默认", host: "127.0.0.1", port: pReal, specPath: specDir, mockAll: true },
      ],
      defaultMockServiceId: "default",
    });
    await daemonClient.startMock(); // 不传 serviceId 走默认服务
    t.after(() => daemonClient.stopMock("default").catch(() => {}));
    // 已在跑时再调 startMock → status === "already" 分支（line 133）
    daemonClient.detachMock("default");
    await daemonClient.startMock("default");

    // (g) service.js: generateMockSpecs 在 isMockRunning("default") === true 时打印「路由将自动热更新」（line 102）
    const swSrv = await startHttpServer(t, (req, resHttp) => {
      if (req.url.endsWith("/errors/api-ecs")) {
        resHttp.writeHead(200, { "content-type": "application/json" });
        resHttp.end(JSON.stringify({}));
        return;
      }
      resHttp.writeHead(200, { "content-type": "application/json" });
      resHttp.end(
        JSON.stringify({
          openapi: "3.0.3",
          info: { title: "gen", version: "1.0.0" },
          components: { schemas: {} },
          paths: { "/ok": { get: { responses: { 200: { description: "ok" } } } } },
        }),
      );
    });
    const outSpecDir = path.join(ROOT_TMP, "gen-running-specs");
    storeMod.saveConfig({
      mockRulesFile: defRulesFile,
      mockServices: [
        {
          id: "default",
          name: "默认",
          host: "127.0.0.1",
          port: pReal,
          specPath: outSpecDir,
          swaggerServer: swSrv.url,
          mockAll: true,
        },
      ],
      defaultMockServiceId: "default",
    });
    assert.equal(daemonClient.isMockRunning("default"), true);
    const genRes = await mockServiceMod.generateMockSpecs("default");
    assert.equal(genRes.generated.length, 6);
    await daemonClient.stopMock("default");

    // startMock 启动失败的同时调用 stopMock → 命中 startPromise.catch(() => {}) (anonymous_12@L155)
    storeMod.saveConfig({
      mockRulesFile: defRulesFile,
      mockServices: [
        { id: "default", name: "默认", host: "127.0.0.1", port: pReal, specPath: "", mockAll: true },
      ],
      defaultMockServiceId: "default",
    });
    const failStart = daemonClient.startMock("default");
    const stopDuringFail = daemonClient.stopMock("default");
    await assert.rejects(() => failStart);
    await stopDuringFail;

    assert.ok(mockServiceMod.getMockServicePaths("default").rulesFile);
  } finally {
    daemonClient.detachMock();
    watchMock.mock.restore();
  }
});
