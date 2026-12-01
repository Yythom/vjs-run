// 渲染层多服务状态管理与工具函数全分支单元测试（纯 Node，零 Electron 依赖）：
// 覆盖 mock-url / status-store / log-store / mock-history-store / mock-recording-store /
// mock-service-store / app-config-store / runner-store。

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const RENDERER_SRC = path.join(REPO_ROOT, "renderer", "src");

// 为 renderer/src 下无扩展名相对 import 与 zustand / sonner 提供轻量 Node 解析钩子
const toastCalls = [];
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "zustand") {
      return { url: "mock:zustand", shortCircuit: true };
    }
    if (specifier === "sonner") {
      return { url: "mock:sonner", shortCircuit: true };
    }
    if (
      (specifier.startsWith("./") || specifier.startsWith("../")) &&
      context.parentURL?.startsWith(pathToFileURL(RENDERER_SRC).href) &&
      !path.extname(specifier)
    ) {
      const base = path.resolve(path.dirname(fileURLToPath(context.parentURL)), specifier);
      for (const ext of [".js", ".jsx"]) {
        if (fs.existsSync(`${base}${ext}`)) {
          return { url: pathToFileURL(`${base}${ext}`).href, shortCircuit: true };
        }
      }
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === "mock:zustand") {
      // 精简版 zustand create()：完整支持 getState / setState / subscribe / selector 调用
      return {
        format: "module",
        shortCircuit: true,
        source: `
          export function create(initializer) {
            let state;
            const listeners = new Set();
            const setState = (partial) => {
              const next = typeof partial === "function" ? partial(state) : partial;
              if (next === state || next == null) return;
              state = Object.assign({}, state, next);
              for (const fn of listeners) fn(state);
            };
            const getState = () => state;
            state = initializer(setState, getState);
            const useStore = (selector = (s) => s) => selector(state);
            useStore.getState = getState;
            useStore.setState = setState;
            useStore.subscribe = (fn) => {
              listeners.add(fn);
              return () => listeners.delete(fn);
            };
            return useStore;
          }
        `,
      };
    }
    if (url === "mock:sonner") {
      return {
        format: "module",
        shortCircuit: true,
        source: `
          const record = (type) => (msg) => globalThis.__TEST_TOASTS__.push({ type, msg });
          export const toast = {
            success: record("success"),
            error: record("error"),
            warning: record("warning"),
            info: record("info"),
          };
        `,
      };
    }
    return nextLoad(url, context);
  },
});

globalThis.__TEST_TOASTS__ = toastCalls;

// 构造受控 window.electronAPI 与 localStorage，在首次 import store 前挂好
const listeners = {
  configChanged: [],
  processLog: [],
  processStatus: [],
  mockRequest: [],
  mockRecording: [],
};
const storageMap = new Map();
let storageThrows = false;
const apiImpl = {
  getConfig: async () => ({
    defaultMockServiceId: "default",
    mockServices: [
      { id: "default", name: "服务A", host: "127.0.0.1", port: 3002, specPath: "/a", vjToken: "" },
      { id: "svc-b", name: "服务B", host: "127.0.0.1", port: 3003, specPath: "/b", vjToken: "" },
    ],
  }),
  setConfig: async (partial) => ({ success: true, config: partial }),
  addMockService: async () => ({ success: true, config: null }),
  updateMockService: async () => ({ success: true, config: null }),
  setDefaultMockService: async () => ({ success: true, config: null }),
  deleteMockService: async () => ({ success: true, config: null }),
  getProjects: async () => [{ id: "repo:web", name: "Web" }],
  getRunning: async () => ["__mock__:svc-b"],
  startProject: async () => ({ success: true }),
  stopProject: async () => ({ success: true }),
  runProjectCommand: async () => ({ success: true }),
  startMock: async () => ({ success: true }),
  stopMock: async () => ({ success: true }),
  refreshMockStatus: async () => ({ success: true, status: "running", running: { url: "http://127.0.0.1:3002", ownerLabel: "命令行" } }),
  refreshAllMockStatuses: async () => ({ success: true, default: { status: "running" }, "svc-b": { status: "stopped" } }),
  generateMockSpec: async () => ({ success: true, generated: ["api.json"], failed: [] }),
  getMockHistory: async () => ({ success: true, entriesJson: "[]" }),
  clearMockHistory: async () => ({ success: true }),
  getMockRecording: async () => ({ success: true, recording: { enabled: false } }),
  startMockRecording: async (name) => ({ success: true, recording: { enabled: true, sceneName: name, count: 0 } }),
  stopMockRecording: async () => ({ success: true, sceneName: "s1", count: 2 }),
  onConfigChanged: (cb) => {
    listeners.configChanged.push(cb);
    return () => {};
  },
  onProcessLog: (cb) => {
    listeners.processLog.push(cb);
    return () => {};
  },
  onProcessStatus: (cb) => {
    listeners.processStatus.push(cb);
    return () => {};
  },
  onMockRequest: (cb) => {
    listeners.mockRequest.push(cb);
    return () => {};
  },
  onMockRecording: (cb) => {
    listeners.mockRecording.push(cb);
    return () => {};
  },
};

globalThis.window = {
  electronAPI: apiImpl,
  localStorage: {
    getItem: (k) => {
      if (storageThrows) throw new Error("quota");
      return storageMap.has(k) ? storageMap.get(k) : null;
    },
    setItem: (k, v) => {
      if (storageThrows) throw new Error("quota");
      storageMap.set(k, String(v));
    },
  },
};

const { mockLocalUrl } = await import("../renderer/src/utils/mock-url.js");
const statusStore = await import("../renderer/src/stores/status-store.js");
const logStore = await import("../renderer/src/stores/log-store.js");
const mockHistoryStore = await import("../renderer/src/stores/mock-history-store.js");
const mockRecordingStore = await import("../renderer/src/stores/mock-recording-store.js");
const appConfigStore = await import("../renderer/src/stores/app-config-store.js");
const mockServiceStore = await import("../renderer/src/stores/mock-service-store.js");
const runnerStore = await import("../renderer/src/stores/runner-store.js");

test("mock-url.js 全分支：IPv4 / 0.0.0.0 / :: / ::1 / [::1] / 缺省端口", () => {
  assert.equal(mockLocalUrl("", 3002), "http://127.0.0.1:3002");
  assert.equal(mockLocalUrl("0.0.0.0", 3003), "http://127.0.0.1:3003");
  assert.equal(mockLocalUrl("::", 3004), "http://127.0.0.1:3004");
  assert.equal(mockLocalUrl("::1", 3005), "http://[::1]:3005");
  assert.equal(mockLocalUrl("[::1]", 3006), "http://[::1]:3006");
  assert.equal(mockLocalUrl("127.0.0.1"), "http://127.0.0.1:3002");
});

test("status-store.js 全分支：set / setMany 去重 / useStatus / useRunningCount", () => {
  assert.equal(statusStore.get("nonexistent"), "stopped");
  statusStore.set("p1", "running");
  statusStore.set("p1", "running"); // 幂等不触发变更
  assert.equal(statusStore.useStatus("p1"), "running");
  statusStore.setMany([
    ["p1", "running"],
    ["p2", "running"],
    ["p3", "starting"],
  ]);
  statusStore.setMany([["p1", "running"]]); // 无脏变化分支
  assert.equal(statusStore.useRunningCount(["p1", "p2", "p3", "p4"]), 2);
});

test("log-store.js 全分支：append / clear / clearAll / 500KB 截断 / onProcessLog(null) 清空", () => {
  const events = [];
  const off = logStore.subscribe("__mock__:svc-b", (chunk, full) => events.push({ chunk, full }));

  // IPC 推送普通日志与 null 清空日志（回归验证曾吞掉 null 的 bug）
  listeners.processLog.forEach((cb) => cb({ projectId: "__mock__:svc-b", data: "hello\n" }));
  assert.equal(logStore.get("__mock__:svc-b"), "hello\n");
  listeners.processLog.forEach((cb) => cb({ projectId: "__mock__:svc-b", data: null }));
  assert.equal(logStore.get("__mock__:svc-b"), "");
  assert.equal(events.at(-1).chunk, null);

  // 空 chunk / 空 id 守卫
  logStore.append("__mock__:svc-b", "");
  logStore.clear("");

  // 超过 500_000 字节触发 capBuffer 截断到换行后，以及无换行直接截断
  logStore.append("__mock__:svc-b", `${"a".repeat(260_000)}\n${"b".repeat(260_000)}\n`);
  assert.ok(logStore.get("__mock__:svc-b").length <= 300_000);
  logStore.append("no-nl", "z".repeat(510_000));
  assert.equal(logStore.get("no-nl").length, 300_000);

  logStore.clearAll();
  assert.equal(logStore.get("__mock__:svc-b"), "");
  off();
  off(); // 重复取消订阅走 !set 早退
});

test("mock-history-store.js 全分支：多服务隔离、同进程去重、重启 seq 回落重置、300 条上限", async () => {
  // 推送不同服务的请求互不串桶
  listeners.mockRequest.forEach((cb) =>
    cb(JSON.stringify({ id: 1, ts: 1000, serviceId: "default", path: "/a1" })),
  );
  listeners.mockRequest.forEach((cb) =>
    cb(JSON.stringify({ id: 1, ts: 1000, serviceId: "svc-b", path: "/b1" })),
  );
  // 同进程重复推送（id<=last.id 且 ts<=last.ts）应去重忽略
  listeners.mockRequest.forEach((cb) =>
    cb(JSON.stringify({ id: 1, ts: 1000, serviceId: "default", path: "/dup" })),
  );
  assert.equal(mockHistoryStore.useMockHistory("default").length, 1);
  assert.equal(mockHistoryStore.useMockHistory("default")[0].path, "/a1");
  assert.equal(mockHistoryStore.useMockHistory("svc-b")[0].path, "/b1");

  // 同进程推进到 id=5，随后模拟后台进程重启（id 回落到 1 且 ts 更新）：必须重置而不是静默丢弃
  listeners.mockRequest.forEach((cb) =>
    cb(JSON.stringify({ id: 5, ts: 2000, serviceId: "default", path: "/a5" })),
  );
  listeners.mockRequest.forEach((cb) =>
    cb(JSON.stringify({ id: 1, ts: 5000, serviceId: "default", path: "/after-restart" })),
  );
  assert.equal(mockHistoryStore.useMockHistory("default").length, 1);
  assert.equal(mockHistoryStore.useMockHistory("default")[0].path, "/after-restart");

  // 超过 MAX_ENTRIES (300) 自动裁剪保留最新 300 条
  for (let i = 2; i <= 310; i++) {
    listeners.mockRequest.forEach((cb) =>
      cb(JSON.stringify({ id: i, ts: 5000 + i, serviceId: "default", path: `/p${i}` })),
    );
  }
  assert.equal(mockHistoryStore.useMockHistory("default").length, 300);
  assert.equal(mockHistoryStore.useMockHistory("default").at(-1).id, 310);

  // loadMockHistory & clearMockHistory（成功、空字符串回落、失败、无 serviceId 事件）
  assert.deepEqual(mockHistoryStore.useMockHistory("nonexistent"), []);
  listeners.mockRequest.forEach((cb) =>
    cb(JSON.stringify({ id: 999, ts: 999999, path: "/no-sid" })),
  );
  apiImpl.getMockHistory = async () => ({
    success: true,
    entriesJson: "",
  });
  await mockHistoryStore.loadMockHistory("svc-empty");
  assert.deepEqual(mockHistoryStore.useMockHistory("svc-empty"), []);

  apiImpl.getMockHistory = async () => ({
    success: true,
    entriesJson: JSON.stringify([{ id: 1, ts: 9000, path: "/loaded" }]),
  });
  await mockHistoryStore.loadMockHistory("svc-b");
  assert.equal(mockHistoryStore.useMockHistory("svc-b")[0].path, "/loaded");

  apiImpl.getMockHistory = async () => ({ success: false });
  await mockHistoryStore.loadMockHistory("svc-b");
  assert.equal(mockHistoryStore.useMockHistory("svc-b")[0].path, "/loaded");

  apiImpl.clearMockHistory = async () => ({ success: true });
  await mockHistoryStore.clearMockHistory("svc-b");
  assert.deepEqual(mockHistoryStore.useMockHistory("svc-b"), []);
});

test("mock-recording-store.js 全分支：按服务分桶加载 / 启停 / 推送事件", async () => {
  assert.equal(mockRecordingStore.useMockRecording("svc-b").enabled, false);
  await mockRecordingStore.startMockRecording("场景B", true, "svc-b");
  assert.equal(mockRecordingStore.useMockRecording("svc-b").enabled, true);
  assert.equal(mockRecordingStore.useMockRecording("default").enabled, false);

  // startMockRecording / loadMockRecording 返回无 recording 字段 + 推送 null 事件兜底
  const origStartRec = apiImpl.startMockRecording;
  apiImpl.startMockRecording = async () => ({ success: true });
  await mockRecordingStore.startMockRecording("空", false, "svc-b");
  assert.equal(mockRecordingStore.useMockRecording("svc-b").enabled, false);
  apiImpl.startMockRecording = origStartRec;

  listeners.mockRecording.forEach((cb) =>
    cb({ serviceId: "svc-b", enabled: true, sceneName: "场景B", count: 3 }),
  );
  assert.equal(mockRecordingStore.useMockRecording("svc-b").count, 3);
  listeners.mockRecording.forEach((cb) => cb(null));
  assert.equal(mockRecordingStore.useMockRecording("default").enabled, false);

  await mockRecordingStore.stopMockRecording("svc-b");
  assert.equal(mockRecordingStore.useMockRecording("svc-b").enabled, false);

  apiImpl.getMockRecording = async () => ({ success: true });
  await mockRecordingStore.loadMockRecording("default");
  assert.equal(mockRecordingStore.useMockRecording("default").enabled, false);

  apiImpl.getMockRecording = async () => ({
    success: true,
    recording: { enabled: true, sceneName: "恢复", count: 1 },
  });
  await mockRecordingStore.loadMockRecording("default");
  assert.equal(mockRecordingStore.useMockRecording("default").sceneName, "恢复");
});

test("app-config-store.js + mock-service-store.js 全分支：并发写串行防丢更新、删除服务、localStorage 容错", async () => {
  let serverCfg = {
    defaultMockServiceId: "default",
    mockServices: [
      { id: "default", name: "服务A", host: "127.0.0.1", port: 3002, specPath: "/a", vjToken: "" },
      { id: "svc-b", name: "服务B", host: "127.0.0.1", port: 3003, specPath: "/b", vjToken: "" },
    ],
  };
  apiImpl.getConfig = async () => structuredClone(serverCfg);
  apiImpl.setConfig = async (partial) => {
    await new Promise((r) => setTimeout(r, 15));
    serverCfg = { ...serverCfg, ...partial };
    return { success: true, config: structuredClone(serverCfg) };
  };
  apiImpl.updateMockService = async (id, patch) => {
    // 模拟异步写盘延迟，检验并发 updateMockServiceConfig 是否串行化而不丢更新
    await new Promise((r) => setTimeout(r, 15));
    serverCfg = {
      ...serverCfg,
      mockServices: serverCfg.mockServices.map((s) => (s.id === id ? { ...s, ...patch } : s)),
    };
    return { success: true, config: structuredClone(serverCfg) };
  };
  apiImpl.addMockService = async (service) => {
    serverCfg = { ...serverCfg, mockServices: [...serverCfg.mockServices, service] };
    return { success: true, service, config: structuredClone(serverCfg) };
  };
  apiImpl.setDefaultMockService = async (id) => {
    serverCfg = { ...serverCfg, defaultMockServiceId: id };
    return { success: true, config: structuredClone(serverCfg) };
  };

  await appConfigStore.useAppConfigStore.getState().init();
  assert.equal(appConfigStore.useAppConfigLoaded(), true);

  // 并发修改服务A 与 服务B：必须两个改动都保留
  await Promise.all([
    appConfigStore.updateMockServiceConfig("default", { vjToken: "tok-a" }),
    appConfigStore.updateMockServiceConfig("svc-b", { vjToken: "tok-b" }),
  ]);
  const afterConcurrent = appConfigStore.useAppConfig().mockServices;
  assert.equal(afterConcurrent.find((s) => s.id === "default").vjToken, "tok-a");
  assert.equal(afterConcurrent.find((s) => s.id === "svc-b").vjToken, "tok-b");

  // 新增 & 设为默认（含失败报错分支）
  await appConfigStore.addMockServiceConfig({ id: "svc-c", name: "服务C", host: "127.0.0.1", port: 3004 });
  assert.equal(appConfigStore.useAppConfig().mockServices.length, 3);
  await appConfigStore.setDefaultMockService("svc-c");
  assert.equal(appConfigStore.useAppConfig().defaultMockServiceId, "svc-c");

  const origUpdate = apiImpl.updateMockService;
  const origAdd = apiImpl.addMockService;
  const origSetDef = apiImpl.setDefaultMockService;
  apiImpl.updateMockService = async () => ({ success: false });
  apiImpl.addMockService = async () => ({ success: false });
  apiImpl.setDefaultMockService = async () => ({ success: false });
  await assert.rejects(() => appConfigStore.updateMockServiceConfig("default", { port: 3004 }), /保存 Mock 服务配置失败/);
  await assert.rejects(() => appConfigStore.addMockServiceConfig({ id: "svc-c" }), /新建 Mock 服务失败/);
  await assert.rejects(() => appConfigStore.setDefaultMockService("missing"), /切换默认 Mock 服务失败/);
  apiImpl.updateMockService = origUpdate;
  apiImpl.addMockService = origAdd;
  apiImpl.setDefaultMockService = origSetDef;

  // updateAppConfig（含 setConfig 返回空回落 DEFAULT_APP_CONFIG）/ init(null) / replaceAppConfig(null)
  await appConfigStore.updateAppConfig({ sidebarWidth: 300 });
  assert.equal(appConfigStore.useAppConfig().sidebarWidth, 300);
  const origSetCfg = apiImpl.setConfig;
  apiImpl.setConfig = async () => ({ success: true, config: null });
  await appConfigStore.updateAppConfig({ sidebarWidth: 320 });
  apiImpl.setConfig = origSetCfg;
  const origGetCfg = apiImpl.getConfig;
  apiImpl.getConfig = async () => null;
  await appConfigStore.useAppConfigStore.getState().init();
  assert.equal(appConfigStore.useAppConfig().defaultMockServiceId, "default");
  apiImpl.getConfig = origGetCfg;
  await appConfigStore.useAppConfigStore.getState().init();
  appConfigStore.replaceAppConfig(null);
  assert.equal(appConfigStore.useAppConfig().defaultMockServiceId, "default");
  appConfigStore.replaceAppConfig(structuredClone(serverCfg));

  storageThrows = true;
  assert.equal(mockServiceStore.readInitialSelectedId(), "");
  storageThrows = false;
  storageMap.set("vjtools.selectedMockServiceId", "svc-b");
  assert.equal(mockServiceStore.readInitialSelectedId(), "svc-b");
  mockServiceStore.selectMockService("");
  assert.equal(mockServiceStore.getSelectedMockServiceId(), "default");
  assert.equal(statusStore.useStatus("never-seen-pane"), "stopped");

  // mock-service-store 选中、localStorage 容错、外部 config-changed 删除后自动回落默认服务
  mockServiceStore.selectMockService("svc-b");
  assert.equal(mockServiceStore.getSelectedMockServiceId(), "svc-b");
  assert.equal(mockServiceStore.useActiveMockService().id, "svc-b");

  storageThrows = true;
  mockServiceStore.selectMockService("svc-b"); // 写入失败不抛错
  storageThrows = false;

  // 删除服务成功与失败分支（含默认报错文案）
  apiImpl.deleteMockService = async () => ({ success: false });
  await assert.rejects(() => appConfigStore.deleteMockServiceConfig("svc-b"), /删除 Mock 服务失败/);
  apiImpl.deleteMockService = async () => ({ success: false, error: "至少保留一个" });
  await assert.rejects(() => appConfigStore.deleteMockServiceConfig("svc-b"), /至少保留一个/);

  apiImpl.deleteMockService = async (id) => {
    serverCfg = {
      ...serverCfg,
      mockServices: serverCfg.mockServices.filter((s) => s.id !== id),
    };
    return { success: true, config: structuredClone(serverCfg) };
  };
  await appConfigStore.deleteMockServiceConfig("svc-b");
  // svc-b 被删后，useActiveMockService 自动回落到当前 defaultMockServiceId (svc-c)
  assert.equal(mockServiceStore.useActiveMockService().id, "svc-c");

  // onConfigChanged 推送更新
  listeners.configChanged.forEach((cb) => cb({ ...serverCfg, defaultMockServiceId: "default" }));
  assert.equal(appConfigStore.useAppConfig().defaultMockServiceId, "default");
});

test("runner-store.js 全分支：startMock / stopMock 失败与双击防重入 / refresh / generateMockSpec", async () => {
  toastCalls.length = 0;
  appConfigStore.replaceAppConfig({
    defaultMockServiceId: "default",
    mockServices: [
      { id: "default", name: "服务A", host: "127.0.0.1", port: 3002 },
      { id: "svc-b", name: "服务B", host: "127.0.0.1", port: 3003 },
    ],
  });

  // startMock 失败 → 置 error；成功 → toast
  apiImpl.startMock = async () => ({ success: false, error: "端口占用" });
  await runnerStore.startMock("default");
  assert.equal(statusStore.get("__mock__"), "error");

  apiImpl.startMock = async () => ({ success: true });
  await runnerStore.startMock("default");
  listeners.processStatus.forEach((cb) => cb({ projectId: "__mock__", status: "running" }));
  assert.equal(statusStore.get("__mock__"), "running");

  // stopMock 失败时不提前改成 stopped
  apiImpl.stopMock = async () => ({ success: false, error: "无权停止" });
  await runnerStore.stopMock("default");
  assert.equal(statusStore.get("__mock__"), "running");

  // stopMock 并发双击防重入：只发一次 IPC
  let stopCalls = 0;
  apiImpl.stopMock = async () => {
    stopCalls++;
    await new Promise((r) => setTimeout(r, 20));
    return { success: true };
  };
  await Promise.all([runnerStore.stopMock("default"), runnerStore.stopMock("default")]);
  assert.equal(stopCalls, 1);
  assert.equal(statusStore.get("__mock__"), "stopped");

  // refreshMockStatus & refreshAllMockStatuses
  apiImpl.refreshMockStatus = async () => ({
    success: true,
    status: "running",
    running: { url: "http://127.0.0.1:3002", ownerLabel: "命令行" },
  });
  await runnerStore.refreshMockStatus("default");
  assert.equal(statusStore.get("__mock__"), "running");

  apiImpl.refreshMockStatus = async () => ({
    success: true,
    status: "running",
    running: {},
  });
  statusStore.set("__mock__", "stopped");
  await runnerStore.refreshMockStatus("default");
  assert.equal(statusStore.get("__mock__"), "running");

  apiImpl.refreshMockStatus = async () => ({ success: false, error: "boom" });
  await runnerStore.refreshMockStatus("default");

  // refreshAllMockStatuses：失败、部分缺项、新接上 toast、mockServices 缺省
  apiImpl.refreshAllMockStatuses = async () => ({ success: false });
  await runnerStore.refreshAllMockStatuses();

  statusStore.set("__mock__:svc-b", "stopped");
  apiImpl.refreshAllMockStatuses = async () => ({
    success: true,
    "svc-b": { status: "running" },
  });
  await runnerStore.refreshAllMockStatuses();
  assert.equal(statusStore.get("__mock__:svc-b"), "running");

  // generateMockSpec 并发防重入 + 部分失败警告 + 全部成功 + 完全失败报错
  let genCalls = 0;
  apiImpl.generateMockSpec = async () => {
    genCalls++;
    await new Promise((r) => setTimeout(r, 15));
    return { success: true, generated: null, failed: [{ type: "b" }] };
  };
  await Promise.all([runnerStore.generateMockSpec("svc-b"), runnerStore.generateMockSpec("svc-b")]);
  assert.equal(genCalls, 1);
  assert.equal(runnerStore.useGeneratingMockSpec("svc-b"), false);

  apiImpl.generateMockSpec = async () => ({ success: true, generated: ["a.json"], failed: [] });
  await runnerStore.generateMockSpec("svc-b");

  apiImpl.generateMockSpec = async () => ({ success: false, error: "超时" });
  await runnerStore.generateMockSpec("svc-b");

  // onProcessStatus error 写红色提示条 + CLEAN_ID 提示
  listeners.processStatus.forEach((cb) => cb({ projectId: "__mock__:svc-b", status: "error" }));
  assert.equal(statusStore.get("__mock__:svc-b"), "error");
  assert.match(logStore.get("__mock__:svc-b"), /启动失败/);
  listeners.processStatus.forEach((cb) => cb({ projectId: "__clean__", status: "stopped" }));
  listeners.processStatus.forEach((cb) => cb({ projectId: "__clean__", status: "error" }));

  // project 相关 action + debugCommand（含无 error 走 code）+ 未知项目 + 空 mockServices 兜底
  await runnerStore.refreshProjects();
  assert.equal(runnerStore.useProjects().length, 1);
  runnerStore.setDebugCommand("pnpm lint");
  assert.equal(runnerStore.useDebugCommand(), "pnpm lint");
  apiImpl.runProjectCommand = async () => ({ success: false, code: 2 });
  await runnerStore.runDebugCommand("repo:web");
  await runnerStore.runDebugCommand("", "");
  apiImpl.startProject = async () => ({ success: false, error: "fail" });
  await runnerStore.startProject("repo:web");
  await runnerStore.startProject("unknown:proj");
  assert.equal(statusStore.get("repo:web"), "error");
  apiImpl.stopProject = async () => ({ success: true });
  await runnerStore.stopProject("repo:web");
  await runnerStore.stopProject("unknown:proj");
  assert.equal(statusStore.get("repo:web"), "stopped");
  apiImpl.stopProject = async () => ({ success: false, error: "err" });
  await runnerStore.stopProject("repo:web");

  // appConfig.mockServices 缺省 + getProjects/getRunning 返回 null + resolveService 缺省兜底
  appConfigStore.replaceAppConfig({ defaultMockServiceId: "default" });
  apiImpl.startMock = async () => ({ success: true });
  await runnerStore.startMock();
  await runnerStore.startMock("ghost");
  apiImpl.getProjects = async () => null;
  apiImpl.getRunning = async () => null;
  await runnerStore.refreshProjects();
  apiImpl.refreshAllMockStatuses = async () => ({ success: true });
  await runnerStore.refreshAllMockStatuses();
});
