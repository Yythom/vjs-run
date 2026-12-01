import { create } from "zustand";
import { loadConfig, saveConfig } from "../utils/config-api";
import {
  DEFAULT_MOCK_SERVICE_ID,
  DEFAULT_MOCK_SERVICE_NAME,
} from "../../../src/mock/service-id.js";

const DEFAULT_MOCK_SERVICE = {
  id: DEFAULT_MOCK_SERVICE_ID,
  name: DEFAULT_MOCK_SERVICE_NAME,
  specPath: "",
  swaggerServer: "",
  host: "0.0.0.0",
  port: 3002,
  serviceAddress: "",
  backendBaseUrl: "",
  mockAll: false,
  vjToken: "",
};

const DEFAULT_APP_CONFIG = {
  frontendProjectGroups: [],
  mockServices: [{ ...DEFAULT_MOCK_SERVICE }],
  defaultMockServiceId: DEFAULT_MOCK_SERVICE_ID,
  mockSpecPath: "",
  mockSwaggerServer: "",
  mockHost: "0.0.0.0",
  mockPort: 3002,
  mockServiceAddress: "",
  mockBackendBaseUrl: "",
  mockAll: false,
  mockVjToken: "",
  sidebarWidth: 248,
  watchedPorts: [3000, 3001, 5173, 3002],
  rangeTest: {
    provider: "magpie",
    model: "commandcode/deepseek/deepseek-v4.1-flash-fast[1m]",
    recordsDir: "~/test-records",
    skillDir: "~/.claude/skills/commit-range-test",
  },
};

/**
 * 应用配置 store。模块级单例，任何地方 import 即用，不需要 Provider。
 *   - useAppConfig() —— 响应式读取 appConfig 对象
 *   - updateAppConfig(patch) —— 增量写入 + 落盘
 */
export const useAppConfigStore = create((set) => ({
  appConfig: DEFAULT_APP_CONFIG,
  // 首次 init 完成前 appConfig 还是 DEFAULT。需要拿它做表单初值的页面
  // （初值只在挂载时读一次）必须等这个标志为 true 再挂载。
  loaded: false,

  /** 启动时从主进程加载一次。main.jsx 调用。 */
  init: async () => {
    const cfg = await loadConfig();
    set({ appConfig: cfg || DEFAULT_APP_CONFIG, loaded: true });
    // config.json 被外部（如 AI 走 CLI）改写后，主进程推送最新配置
    window.electronAPI?.onConfigChanged?.((next) => {
      if (next) set({ appConfig: next });
    });
  },

  /** patch 进去 + 立即落盘，返回服务端规整后的 config。 */
  update: async (patch) => {
    const next = await saveConfig(patch);
    const resolved = next || DEFAULT_APP_CONFIG;
    set({ appConfig: resolved });
    return resolved;
  },

  /** 兼容 SettingsPage 保存后直接覆盖整段 config 的旧用法。 */
  replace: (nextConfig) => set({ appConfig: nextConfig || DEFAULT_APP_CONFIG }),
}));

// ─── 便捷 API ────────────────────────────────────────────────────────────────

export const useAppConfig = () => useAppConfigStore((s) => s.appConfig);
export const useAppConfigLoaded = () => useAppConfigStore((s) => s.loaded);

export const updateAppConfig = (patch) => useAppConfigStore.getState().update(patch);
export const replaceAppConfig = (cfg) => useAppConfigStore.getState().replace(cfg);

// 串行化针对 mockServices 数组的读改写，避免并发修改不同服务时后一次基于旧快照覆盖前一次
let configWriteChain = Promise.resolve();

function enqueueConfigWrite(task) {
  const next = configWriteChain.then(task, task);
  configWriteChain = next.catch(() => {});
  return next;
}

/** 更新指定 Mock 服务的配置字段并落盘（走主进程 CLI 基层） */
export function updateMockServiceConfig(serviceId, patch) {
  return enqueueConfigWrite(async () => {
    const result = await window.electronAPI.updateMockService(serviceId, patch);
    if (!result?.success) {
      throw new Error(result?.error || "保存 Mock 服务配置失败");
    }
    if (result.config) replaceAppConfig(result.config);
    return result.config;
  });
}

/** 新增一个 Mock 服务并落盘（走主进程 CLI 基层） */
export function addMockServiceConfig(service) {
  return enqueueConfigWrite(async () => {
    const result = await window.electronAPI.addMockService(service);
    if (!result?.success) {
      throw new Error(result?.error || "新建 Mock 服务失败");
    }
    if (result.config) replaceAppConfig(result.config);
    return result.config;
  });
}

/** 设为默认 Mock 服务（走主进程 CLI 基层） */
export async function setDefaultMockService(serviceId) {
  const result = await window.electronAPI.setDefaultMockService(serviceId);
  if (!result?.success) {
    throw new Error(result?.error || "切换默认 Mock 服务失败");
  }
  if (result.config) replaceAppConfig(result.config);
  return result.config;
}

/** 删除一个 Mock 服务（走主进程 CLI 基层停掉后台进程并清理其目录） */
export async function deleteMockServiceConfig(serviceId) {
  const result = await window.electronAPI.deleteMockService(serviceId);
  if (!result?.success) {
    throw new Error(result?.error || "删除 Mock 服务失败");
  }
  if (result.config) replaceAppConfig(result.config);
  return result.config;
}

export { DEFAULT_APP_CONFIG, DEFAULT_MOCK_SERVICE };
