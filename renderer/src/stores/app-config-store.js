import { create } from "zustand";
import { loadConfig, saveConfig } from "../utils/config-api";

const DEFAULT_APP_CONFIG = {
  frontendProjectGroups: [],
  mockSpecPath: "",
  mockSwaggerServer: "",
  mockHost: "0.0.0.0",
  mockPort: 3002,
  mockServiceAddress: "",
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

/** 响应式：组件 re-render 跟随 appConfig 变化 */
export const useAppConfig = () => useAppConfigStore((s) => s.appConfig);

/** 首次 init 是否已完成（拿 config 做表单初值的页面用它决定何时挂载） */
export const useAppConfigLoaded = () => useAppConfigStore((s) => s.loaded);

/** 稳定函数，可在任意地方调用（不需要 useEffect 包） */
export const updateAppConfig = (patch) => useAppConfigStore.getState().update(patch);
export const replaceAppConfig = (cfg) => useAppConfigStore.getState().replace(cfg);

export { DEFAULT_APP_CONFIG };
