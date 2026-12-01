// Mock 服务标识与查找的纯工具（无 Node / Electron 依赖，主进程、CLI、渲染层共用）。

export const DEFAULT_MOCK_SERVICE_ID = "default";
export const DEFAULT_MOCK_SERVICE_NAME = "默认服务";
export const MOCK_ID = "__mock__";

const SERVICE_ID_RE = /^[a-zA-Z0-9_-]{1,48}$/;

export function isValidMockServiceId(value) {
  return SERVICE_ID_RE.test(String(value || "").trim());
}

export function normalizeMockServiceId(value) {
  const trimmed = String(value || "").trim();
  if (!trimmed) return DEFAULT_MOCK_SERVICE_ID;
  return trimmed;
}

/** 日志 / 状态面板用的唯一键：默认服务沿用 __mock__ 保持向后兼容，其余为 __mock__:<id> */
export function mockPaneId(serviceId = DEFAULT_MOCK_SERVICE_ID) {
  const sid = normalizeMockServiceId(serviceId);
  return sid === DEFAULT_MOCK_SERVICE_ID ? MOCK_ID : `${MOCK_ID}:${sid}`;
}

/** 从 paneId 反解出 serviceId；不是 mock pane 返回 null */
export function parseMockPaneId(paneId) {
  if (paneId === MOCK_ID) return DEFAULT_MOCK_SERVICE_ID;
  if (typeof paneId === "string" && paneId.startsWith(`${MOCK_ID}:`)) {
    return paneId.slice(MOCK_ID.length + 1) || DEFAULT_MOCK_SERVICE_ID;
  }
  return null;
}

/** 从 config 中按 id 找到对应 mock 服务；找不到时回落到默认服务或第一个服务 */
export function findMockService(config, serviceId) {
  const list = Array.isArray(config?.mockServices) ? config.mockServices : [];
  if (!list.length) return null;
  if (serviceId) {
    const exact = list.find((item) => item.id === serviceId);
    if (exact) return exact;
  }
  const defaultId = config?.defaultMockServiceId || DEFAULT_MOCK_SERVICE_ID;
  return list.find((item) => item.id === defaultId) || list[0];
}

/** 生成不与已有服务冲突的新服务 id */
export function createMockServiceId(existingServices = []) {
  const taken = new Set(existingServices.map((s) => s.id));
  const base = `svc-${Date.now().toString(36)}`;
  if (!taken.has(base)) return base;
  for (let i = 2; ; i++) {
    const candidate = `${base}-${i}`;
    if (!taken.has(candidate)) return candidate;
  }
}

/** 推荐下一个未被已有服务占用的端口（从 start 起顺延，到 65535 后从 3002 回绕） */
export function nextAvailableMockPort(existingServices = [], start = 3002) {
  const used = new Set(existingServices.map((s) => Number(s.port)).filter(Number.isInteger));
  const parsedStart = Number(start);
  let port =
    Number.isInteger(parsedStart) && parsedStart >= 1 && parsedStart <= 65535
      ? parsedStart
      : 3002;
  while (used.has(port) && port < 65535) port++;
  if (used.has(port)) {
    port = 3002;
    while (used.has(port) && port < 65535) port++;
  }
  return port;
}
