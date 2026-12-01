import { create } from "zustand";
import { DEFAULT_MOCK_SERVICE_ID } from "../../../src/mock/service-id.js";

/**
 * Mock 录制状态 store（按 serviceId 分桶隔离）。
 * 主进程在开始/停止/新录到一条时推送 mock-recording 事件（携带 serviceId）。
 */

const IDLE_RECORDING = { enabled: false };

const useMockRecordingStore = create(() => ({
  recordingsByService: {},
}));

export const useMockRecording = (serviceId = DEFAULT_MOCK_SERVICE_ID) =>
  useMockRecordingStore((s) => s.recordingsByService[serviceId] || IDLE_RECORDING);

export async function loadMockRecording(serviceId = DEFAULT_MOCK_SERVICE_ID) {
  const result = await window.electronAPI.getMockRecording(serviceId);
  if (result?.success) {
    useMockRecordingStore.setState((s) => ({
      recordingsByService: {
        ...s.recordingsByService,
        [serviceId]: result.recording || IDLE_RECORDING,
      },
    }));
  }
  return result;
}

export async function startMockRecording(
  name,
  excludeMock = false,
  serviceId = DEFAULT_MOCK_SERVICE_ID,
) {
  const result = await window.electronAPI.startMockRecording(
    name,
    excludeMock,
    serviceId,
  );
  if (result?.success) {
    useMockRecordingStore.setState((s) => ({
      recordingsByService: {
        ...s.recordingsByService,
        [serviceId]: result.recording || IDLE_RECORDING,
      },
    }));
  }
  return result;
}

export async function stopMockRecording(serviceId = DEFAULT_MOCK_SERVICE_ID) {
  const result = await window.electronAPI.stopMockRecording(serviceId);
  if (result?.success) {
    useMockRecordingStore.setState((s) => ({
      recordingsByService: {
        ...s.recordingsByService,
        [serviceId]: IDLE_RECORDING,
      },
    }));
  }
  return result;
}

// ─── IPC 接线（模块首次 import 时执行一次，防 HMR 重复 attach）──────────────────
if (
  typeof window !== "undefined" &&
  window.electronAPI?.onMockRecording &&
  !window.__MOCK_RECORDING_WIRED__
) {
  window.electronAPI.onMockRecording((status) => {
    const sid = status?.serviceId || DEFAULT_MOCK_SERVICE_ID;
    useMockRecordingStore.setState((s) => ({
      recordingsByService: {
        ...s.recordingsByService,
        [sid]: status || IDLE_RECORDING,
      },
    }));
  });
  window.__MOCK_RECORDING_WIRED__ = true;
}
