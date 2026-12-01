import { create } from "zustand";
import { CLEAN_ID } from "../constants";
import * as logStore from "./log-store";
import * as statusStore from "./status-store";
import { useAppConfigStore } from "./app-config-store";
import { showToast } from "../utils/toast";
import {
  DEFAULT_MOCK_SERVICE_ID,
  findMockService,
  mockPaneId,
} from "../../../src/mock/service-id.js";

const stoppingMocks = new Set();

function resolveService(serviceId) {
  const cfg = useAppConfigStore.getState().appConfig;
  const svc = findMockService(cfg, serviceId);
  const id = svc?.id || serviceId || DEFAULT_MOCK_SERVICE_ID;
  return { id, name: svc?.name || "Swagger Mock", paneId: mockPaneId(id) };
}

/**
 * 进程层 store。模块级单例，IPC 监听在文件首次 import 时挂一次。
 *
 * 状态：projects 列表 + debugCommand（受控输入） + 各 mock 服务生成 spec 的进行中状态
 * 行为：启停项目 / 多实例 mock、清理日志、刷新列表
 *
 * 日志统一走 logStore；status 统一走 statusStore，组件分别用各自的 hook 订阅。
 */
export const useRunnerStore = create((set, get) => ({
  projects: [],
  debugCommand: "",
  generatingMockSpecs: {}, // serviceId -> boolean

  setDebugCommand: (debugCommand) => set({ debugCommand }),

  startProject: async (id) => {
    const projectId = String(id);
    const project = get().projects.find((p) => p.id === projectId);

    statusStore.set(projectId, "starting");
    logStore.append(projectId, "\x1b[36m══════════════════════════════\x1b[0m\n");
    logStore.append(projectId, `\x1b[36m▶ 启动 ${project?.name || projectId}\x1b[0m\n`);
    logStore.append(projectId, "\x1b[36m══════════════════════════════\x1b[0m\n");

    const result = await window.electronAPI.startProject(projectId);
    if (!result.success) {
      statusStore.set(projectId, "error");
      showToast(`启动失败: ${result.error}`, "error");
    }
  },

  stopProject: async (id) => {
    const projectId = String(id);
    const project = get().projects.find((p) => p.id === projectId);

    statusStore.set(projectId, "stopped");
    const result = await window.electronAPI.stopProject(projectId);

    showToast(
      result.success
        ? `已停止 ${project?.name || projectId}`
        : `停止失败: ${result.error}`,
      result.success ? "success" : "error",
    );
  },

  runDebugCommand: async (projectId) => {
    const debugCommand = get().debugCommand;
    if (!projectId || !debugCommand.trim()) return;
    const result = await window.electronAPI.runProjectCommand(
      projectId,
      debugCommand.trim(),
    );
    if (!result.success) {
      showToast(
        `命令执行失败: ${result.error || `exit ${result.code}`}`,
        "error",
      );
    }
  },

  startMock: async (serviceId) => {
    const { id, name, paneId } = resolveService(serviceId);
    statusStore.set(paneId, "starting");
    logStore.append(paneId, "\x1b[35m══════════════════════════════\x1b[0m\n");
    logStore.append(paneId, `\x1b[35m▶ 启动 ${name}\x1b[0m\n`);
    logStore.append(paneId, "\x1b[35m══════════════════════════════\x1b[0m\n");

    const result = await window.electronAPI.startMock(id);
    showToast(
      result.success ? `${name} 已启动` : `启动失败: ${result.error}`,
      result.success ? "success" : "error",
    );
    if (!result.success) {
      statusStore.set(paneId, "error");
    }
  },

  stopMock: async (serviceId) => {
    const { id, name, paneId } = resolveService(serviceId);
    if (stoppingMocks.has(id)) return;
    stoppingMocks.add(id);
    try {
      const result = await window.electronAPI.stopMock(id);
      if (result.success) {
        statusStore.set(paneId, "stopped");
      }
      showToast(
        result.success ? `${name} 已停止` : `停止失败: ${result.error}`,
        result.success ? "success" : "error",
      );
    } finally {
      stoppingMocks.delete(id);
    }
  },

  /**
   * 重新检查指定服务的 mock 后台进程：app 开着时在终端 vjtools mock start 的，手动点刷新时接上。
   */
  refreshMockStatus: async (serviceId) => {
    const { id, name, paneId } = resolveService(serviceId);
    const prev = statusStore.get(paneId);
    const result = await window.electronAPI.refreshMockStatus(id);
    if (!result.success) {
      showToast(`检查 ${name} 状态失败: ${result.error}`, "error");
      return;
    }
    statusStore.set(paneId, result.status);
    if (result.status === "running" && prev !== "running") {
      const from = result.running?.ownerLabel ? `（${result.running.ownerLabel}）` : "";
      showToast(`已接上运行中的 ${name} ${result.running?.url || ""}${from}`, "success");
    }
  },

  /** 批量刷新全部 Mock 服务的运行状态 */
  refreshAllMockStatuses: async () => {
    const services = useAppConfigStore.getState().appConfig.mockServices || [];
    const prevMap = new Map(services.map((s) => [s.id, statusStore.get(mockPaneId(s.id))]));
    const result = await window.electronAPI.refreshAllMockStatuses();
    if (!result?.success) {
      showToast(`检查 Mock 状态失败: ${result?.error || "未知错误"}`, "error");
      return;
    }
    let newlyAttached = 0;
    const entries = [];
    for (const svc of services) {
      const item = result[svc.id];
      if (!item) continue;
      entries.push([mockPaneId(svc.id), item.status]);
      if (item.status === "running" && prevMap.get(svc.id) !== "running") {
        newlyAttached++;
      }
    }
    if (entries.length) statusStore.setMany(entries);
    if (newlyAttached > 0) {
      showToast(`已接上 ${newlyAttached} 个运行中的 Mock 服务`, "success");
    }
  },

  /** 独立操作：从 swagger 源服务器生成 OpenAPI JSON 到指定服务的 specPath 目录 */
  generateMockSpec: async (serviceId) => {
    const { id } = resolveService(serviceId);
    if (get().generatingMockSpecs[id]) return;
    set((s) => ({
      generatingMockSpecs: { ...s.generatingMockSpecs, [id]: true },
    }));
    try {
      const result = await window.electronAPI.generateMockSpec(id);
      if (result.success) {
        const failedNote = result.failed?.length
          ? `（失败: ${result.failed.map((f) => f.type).join(", ")}）`
          : "";
        showToast(
          `OpenAPI JSON 已生成: ${(result.generated || []).join(", ")}${failedNote}`,
          result.failed?.length ? "warning" : "success",
        );
      } else {
        showToast(`生成失败: ${result.error}`, "error");
      }
    } finally {
      set((s) => ({
        generatingMockSpecs: { ...s.generatingMockSpecs, [id]: false },
      }));
    }
  },

  refreshProjects: async () => {
    const projectData = await window.electronAPI.getProjects();
    const nextProjects = projectData || [];
    set({ projects: nextProjects });

    const mockServices = useAppConfigStore.getState().appConfig.mockServices || [];
    const mockEntries = mockServices.map((s) => {
      const pid = mockPaneId(s.id);
      return [pid, statusStore.get(pid)];
    });

    statusStore.setMany([
      ...mockEntries,
      [CLEAN_ID, statusStore.get(CLEAN_ID)],
      ...nextProjects.map((p) => [p.id, statusStore.get(p.id)]),
    ]);

    const running = await window.electronAPI.getRunning();
    if ((running || []).length > 0) {
      statusStore.setMany(running.map((id) => [id, "running"]));
    }
  },
}));

// ─── 模块初始化：IPC 监听 + 首次拉项目列表 ────────────────────────────────────

if (typeof window !== "undefined" && window.electronAPI && !window.__RUNNER_WIRED__) {
  window.electronAPI.onProcessStatus(({ projectId, status }) => {
    const prev = statusStore.get(projectId);

    if (status === "error" && prev !== "error") {
      logStore.append(
        projectId,
        "\n\x1b[1;41;97m  ✗ 启动失败 / 进程异常退出，请向上查看错误日志  \x1b[0m\n\n",
      );
    }
    statusStore.set(projectId, status);

    if (projectId === CLEAN_ID && status === "stopped") {
      showToast("Monorepo 清理完成 ✨", "success");
    }
    if (projectId === CLEAN_ID && status === "error") {
      showToast("清理出错，请查看日志", "error");
    }
  });

  useRunnerStore.getState().refreshProjects();

  window.__RUNNER_WIRED__ = true;
}

// ─── 便捷 API ────────────────────────────────────────────────────────────────

export const useProjects = () => useRunnerStore((s) => s.projects);
export const useDebugCommand = () => useRunnerStore((s) => s.debugCommand);

export const setDebugCommand = (v) => useRunnerStore.getState().setDebugCommand(v);
export const startProject = (id) => useRunnerStore.getState().startProject(id);
export const stopProject = (id) => useRunnerStore.getState().stopProject(id);
export const runDebugCommand = (id) => useRunnerStore.getState().runDebugCommand(id);
export const startMock = (serviceId) => useRunnerStore.getState().startMock(serviceId);
export const stopMock = (serviceId) => useRunnerStore.getState().stopMock(serviceId);
export const refreshMockStatus = (serviceId) =>
  useRunnerStore.getState().refreshMockStatus(serviceId);
export const refreshAllMockStatuses = () =>
  useRunnerStore.getState().refreshAllMockStatuses();
export const generateMockSpec = (serviceId) =>
  useRunnerStore.getState().generateMockSpec(serviceId);
export const useGeneratingMockSpec = (serviceId = DEFAULT_MOCK_SERVICE_ID) =>
  useRunnerStore((s) => Boolean(s.generatingMockSpecs[serviceId]));
export const refreshProjects = () => useRunnerStore.getState().refreshProjects();
