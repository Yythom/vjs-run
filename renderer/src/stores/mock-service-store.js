import { create } from "zustand";
import { useAppConfig } from "./app-config-store";
import {
  DEFAULT_MOCK_SERVICE_ID,
  findMockService,
} from "../../../src/mock/service-id.js";

const STORAGE_KEY = "vjtools.selectedMockServiceId";

export function readInitialSelectedId() {
  try {
    return window.localStorage.getItem(STORAGE_KEY) || "";
  } catch {
    return "";
  }
}

/**
 * 当前在 UI 里选中的 Mock 服务 ID（规则配置 / 请求历史 / 服务设置共享）。
 * 只存最小状态 selectedServiceId，服务对象始终在渲染时从 appConfig.mockServices 推导。
 */
const useMockServiceSelectionStore = create((set) => ({
  selectedServiceId: readInitialSelectedId(),

  select: (serviceId) => {
    const next = String(serviceId || "").trim();
    try {
      window.localStorage.setItem(STORAGE_KEY, next);
    } catch {}
    set({ selectedServiceId: next });
  },
}));

export function selectMockService(serviceId) {
  useMockServiceSelectionStore.getState().select(serviceId);
}

export function getSelectedMockServiceId() {
  return useMockServiceSelectionStore.getState().selectedServiceId || DEFAULT_MOCK_SERVICE_ID;
}

/** 返回当前选中的 Mock 服务完整配置（删除/不存在时自动回落到默认服务） */
export function useActiveMockService() {
  const appConfig = useAppConfig();
  const selectedId = useMockServiceSelectionStore((s) => s.selectedServiceId);
  return findMockService(appConfig, selectedId);
}
