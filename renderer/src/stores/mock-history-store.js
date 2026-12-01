import { create } from "zustand";
import { parseJsonLossless } from "../../../src/mock/json-lossless.js";
import { DEFAULT_MOCK_SERVICE_ID } from "../../../src/mock/service-id.js";

/**
 * Mock 请求历史 store（按 serviceId 分桶隔离）。
 * 增量靠 preload 的 mock-request 事件推送，全量在面板打开时通过 loadMockHistory(serviceId) 拉取兜底。
 */

const MAX_ENTRIES = 300;
const EMPTY_ENTRIES = [];

const useMockHistoryStore = create(() => ({
  entriesByService: {},
}));

export const useMockHistory = (serviceId = DEFAULT_MOCK_SERVICE_ID) =>
  useMockHistoryStore((s) => s.entriesByService[serviceId] || EMPTY_ENTRIES);

export async function loadMockHistory(serviceId = DEFAULT_MOCK_SERVICE_ID) {
  const result = await window.electronAPI.getMockHistory(serviceId);
  if (!result?.success) return result;
  const parsed = parseJsonLossless(result.entriesJson || "[]");
  useMockHistoryStore.setState((s) => ({
    entriesByService: { ...s.entriesByService, [serviceId]: parsed },
  }));
  return result;
}

export async function clearMockHistory(serviceId = DEFAULT_MOCK_SERVICE_ID) {
  const result = await window.electronAPI.clearMockHistory(serviceId);
  if (result?.success) {
    useMockHistoryStore.setState((s) => ({
      entriesByService: { ...s.entriesByService, [serviceId]: [] },
    }));
  }
  return result;
}

function appendEntry(entry) {
  const sid = entry?.serviceId || DEFAULT_MOCK_SERVICE_ID;
  useMockHistoryStore.setState((s) => {
    const prev = s.entriesByService[sid] || EMPTY_ENTRIES;
    const last = prev[prev.length - 1];
    if (last && last.id >= entry.id) {
      // 后台进程重启后内存 seq 从 1 重新计数：时间更新且 id 回落说明是新进程，重置该服务历史
      if (entry.id < last.id && entry.ts > last.ts) {
        return {
          entriesByService: { ...s.entriesByService, [sid]: [entry] },
        };
      }
      // 同一进程下全量拉取与事件推送交错导致的重复条目，跳过
      return s;
    }
    const next = [...prev, entry];
    return {
      entriesByService: {
        ...s.entriesByService,
        [sid]: next.length > MAX_ENTRIES ? next.slice(-MAX_ENTRIES) : next,
      },
    };
  });
}

// ─── IPC 接线（模块首次 import 时执行一次，防 HMR 重复 attach）──────────────────
if (
  typeof window !== "undefined" &&
  window.electronAPI?.onMockRequest &&
  !window.__MOCK_HISTORY_WIRED__
) {
  window.electronAPI.onMockRequest((entryJson) =>
    appendEntry(parseJsonLossless(entryJson)),
  );
  window.__MOCK_HISTORY_WIRED__ = true;
}
