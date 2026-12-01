// 配置形状对齐 + 校验。所有外部（磁盘 / IPC partial）传入的 raw
// 都过这一道，下游代码可以信任 config 各字段都是干净的。

import { DEFAULT_CONFIG, DEFAULT_MOCK_SERVICE } from "./defaults.js";
import { normalizeBackendBaseUrl } from "../url-utils.js";
import {
  DEFAULT_MOCK_SERVICE_ID,
  DEFAULT_MOCK_SERVICE_NAME,
  isValidMockServiceId,
} from "../mock/service-id.js";

export function buildProjectId(groupKey, project) {
  return `${groupKey}:${project.key || project.name}`;
}



function normalizeProject(project = {}, index = 0) {
  const key =
    String(project.key || project.name || `project-${index + 1}`).trim() ||
    `project-${index + 1}`;
  const name = String(project.name || key).trim() || key;
  return {
    key,
    name,
    command: String(project.command || "").trim(),
  };
}

export function normalizeGroup(group = {}, index = 0) {
  const key =
    String(group.key || `repo-${index + 1}`).trim() || `repo-${index + 1}`;
  return {
    key,
    label: String(group.label || key).trim() || key,
    path: String(group.path || group.defaultPath || "").trim(),
    projects: Array.isArray(group.projects)
      ? group.projects.map((project, projectIndex) =>
          normalizeProject(project, projectIndex),
        )
      : [],
  };
}

function validateFrontendProjectGroups(groups = []) {
  const seenGroupKeys = new Set();
  for (const group of groups) {
    if (!group.key) throw new Error("Repo key 不能为空");
    if (!group.label) throw new Error(`Repo ${group.key} 的名称不能为空`);
    if (!group.path) throw new Error(`Repo ${group.label} 的路径不能为空`);
    if (seenGroupKeys.has(group.key)) {
      throw new Error(`Repo key 重复: ${group.key}`);
    }
    seenGroupKeys.add(group.key);

    const seenProjectIds = new Set();
    for (const project of group.projects || []) {
      if (!project.key) {
        throw new Error(`Repo ${group.label} 存在项目 key 为空`);
      }
      if (!project.name) {
        throw new Error(`Repo ${group.label} 存在项目名称为空`);
      }
      if (!project.command) {
        throw new Error(
          `Repo ${group.label} 下项目 ${project.name} 的命令不能为空`,
        );
      }
      const projectId = buildProjectId(group.key, project);
      if (seenProjectIds.has(projectId)) {
        throw new Error(`Repo ${group.label} 下项目 id 重复: ${projectId}`);
      }
      seenProjectIds.add(projectId);
    }
  }
}

function normalizeSidebarWidth(value) {
  const width = Number(value || DEFAULT_CONFIG.sidebarWidth);
  if (!Number.isFinite(width)) return DEFAULT_CONFIG.sidebarWidth;
  return Math.min(480, Math.max(220, width));
}

const FLAT_MOCK_KEY_MAP = {
  mockSpecPath: "specPath",
  mockSwaggerServer: "swaggerServer",
  mockHost: "host",
  mockPort: "port",
  mockServiceAddress: "serviceAddress",
  mockBackendBaseUrl: "backendBaseUrl",
  mockAll: "mockAll",
  mockVjToken: "vjToken",
};

function flatMockFieldsToService(raw = {}) {
  return normalizeMockService(
    {
      id: DEFAULT_MOCK_SERVICE_ID,
      name: DEFAULT_MOCK_SERVICE_NAME,
      specPath: raw.mockSpecPath,
      swaggerServer: raw.mockSwaggerServer,
      host: raw.mockHost,
      port: raw.mockPort,
      serviceAddress: raw.mockServiceAddress,
      backendBaseUrl: raw.mockBackendBaseUrl,
      mockAll: raw.mockAll,
      vjToken: raw.mockVjToken,
    },
    0,
  );
}

export function normalizeMockService(raw = {}, index = 0) {
  const id =
    String(
      raw.id || (index === 0 ? DEFAULT_MOCK_SERVICE_ID : `svc-${index + 1}`),
    ).trim() || (index === 0 ? DEFAULT_MOCK_SERVICE_ID : `svc-${index + 1}`);
  if (!isValidMockServiceId(id)) {
    throw new Error(`Mock 服务 ID 非法（仅允许字母、数字、-、_，最多 48 字符）: ${id}`);
  }
  const name =
    String(
      raw.name || (id === DEFAULT_MOCK_SERVICE_ID ? DEFAULT_MOCK_SERVICE_NAME : id),
    ).trim() || id;
  const rawPort =
    raw.port === undefined || raw.port === null || raw.port === ""
      ? DEFAULT_MOCK_SERVICE.port
      : raw.port;
  const port = Number(rawPort);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error(`Mock 服务「${name}」的端口必须是 1–65535 的整数: ${raw.port}`);
  }
  const rawHost =
    String(raw.host || DEFAULT_MOCK_SERVICE.host).trim() || DEFAULT_MOCK_SERVICE.host;
  const host =
    rawHost.startsWith("[") && rawHost.endsWith("]") ? rawHost.slice(1, -1) : rawHost;
  return {
    id,
    name,
    specPath: String(raw.specPath || "").trim(),
    swaggerServer: String(raw.swaggerServer || "").trim(),
    host: host || DEFAULT_MOCK_SERVICE.host,
    port,
    serviceAddress: String(raw.serviceAddress || "").trim(),
    backendBaseUrl: normalizeBackendBaseUrl(
      raw.backendBaseUrl === undefined
        ? DEFAULT_MOCK_SERVICE.backendBaseUrl
        : raw.backendBaseUrl,
    ),
    mockAll:
      raw.mockAll === undefined ? DEFAULT_MOCK_SERVICE.mockAll : Boolean(raw.mockAll),
    vjToken: String(raw.vjToken || "").trim(),
  };
}

function validateMockServices(services) {
  if (!services.length) {
    throw new Error("至少需要保留一个 Mock 服务");
  }
  const seenIds = new Set();
  const seenPorts = new Map();
  for (const svc of services) {
    if (seenIds.has(svc.id)) {
      throw new Error(`Mock 服务 ID 重复: ${svc.id}`);
    }
    seenIds.add(svc.id);
    const conflict = seenPorts.get(svc.port);
    if (conflict) {
      throw new Error(
        `Mock 服务端口冲突：端口 ${svc.port} 同时被「${conflict.name}」和「${svc.name}」使用`,
      );
    }
    seenPorts.set(svc.port, svc);
  }
}

/**
 * 兼容旧版调用方只传扁平 mock* 字段做增量保存（如 saveConfig({ mockPort: 3005 })）：
 * 如果原配置已经存在 mockServices，且 partial 没有直接传 mockServices，就把扁平字段同步落到默认服务上。
 */
export function applyFlatMockPatch(baseRaw = {}, partial = {}) {
  const merged = { ...baseRaw, ...partial };
  if (partial.mockServices !== undefined) return merged;
  if (!Array.isArray(baseRaw.mockServices) || !baseRaw.mockServices.length) return merged;

  const svcPatch = {};
  let hasFlatMock = false;
  for (const [flatKey, svcKey] of Object.entries(FLAT_MOCK_KEY_MAP)) {
    if (partial[flatKey] !== undefined) {
      svcPatch[svcKey] = partial[flatKey];
      hasFlatMock = true;
    }
  }
  if (!hasFlatMock) return merged;

  const defaultId =
    merged.defaultMockServiceId ||
    baseRaw.defaultMockServiceId ||
    DEFAULT_MOCK_SERVICE_ID;
  let patched = false;
  merged.mockServices = baseRaw.mockServices.map((svc, idx) => {
    const isTarget = svc?.id === defaultId || (!patched && idx === 0 && !baseRaw.mockServices.some((s) => s?.id === defaultId));
    if (!isTarget) return svc;
    patched = true;
    return { ...svc, ...svcPatch };
  });
  return merged;
}

/**
 * 把任意来源的 raw 配置归一化为下游可信赖的形状。
 * 校验失败抛错；调用方（loadConfig / set-config IPC）负责接住。
 *
 * 注意：specPath 只在「真正启动 mock」时校验是否存在，这里允许空字符串，
 * 避免首次启动用户还没填路径就把整个 config 加载链炸掉。
 */
export function normalizeConfig(raw = {}) {
  const frontendProjectGroups = Array.isArray(raw.frontendProjectGroups)
    ? raw.frontendProjectGroups.map((group, index) => normalizeGroup(group, index))
    : [];

  validateFrontendProjectGroups(frontendProjectGroups);

  const mockServices = Array.isArray(raw.mockServices)
    ? raw.mockServices.map((svc, index) => normalizeMockService(svc, index))
    : [flatMockFieldsToService(raw)];

  validateMockServices(mockServices);

  const requestedDefault = String(raw.defaultMockServiceId || "").trim();
  const defaultMockServiceId = mockServices.some((s) => s.id === requestedDefault)
    ? requestedDefault
    : mockServices.some((s) => s.id === DEFAULT_MOCK_SERVICE_ID)
      ? DEFAULT_MOCK_SERVICE_ID
      : mockServices[0].id;

  const primary =
    mockServices.find((s) => s.id === defaultMockServiceId) || mockServices[0];

  const watchedPorts = Array.isArray(raw.watchedPorts)
    ? [...new Set(raw.watchedPorts.map(Number).filter((n) => Number.isInteger(n) && n > 0 && n <= 65535))]
    : DEFAULT_CONFIG.watchedPorts;

  return {
    frontendProjectGroups,
    mockServices,
    defaultMockServiceId,
    // 兼容旧版顶层 mock 字段：与默认服务保持一致
    mockSpecPath: primary.specPath,
    mockSwaggerServer: primary.swaggerServer,
    mockHost: primary.host,
    mockPort: primary.port,
    mockServiceAddress: primary.serviceAddress,
    // 这两个走 DEFAULT_CONFIG 当前值（启动期 ensureUserMockAssets 已经覆盖到 userData 路径）
    mockDataDir: DEFAULT_CONFIG.mockDataDir,
    mockRulesFile: DEFAULT_CONFIG.mockRulesFile,
    mockBackendBaseUrl: primary.backendBaseUrl,
    mockAll: primary.mockAll,
    mockVjToken: primary.vjToken,
    sidebarWidth: normalizeSidebarWidth(raw.sidebarWidth),
    watchedPorts,
    rangeTest: normalizeRangeTest(raw.rangeTest),
  };
}

// 改动测试台设置：几项都是字符串，留空就回默认（provider 和 model 要成对才有意义）
export function normalizeRangeTest(raw = {}) {
  const def = DEFAULT_CONFIG.rangeTest;
  const pick = (v, fallback) => String(v ?? "").trim() || fallback;
  const provider = pick(raw?.provider, "");
  const model = pick(raw?.model, "");
  const paired = provider && model;
  return {
    provider: paired ? provider : def.provider,
    model: paired ? model : def.model,
    recordsDir: pick(raw?.recordsDir, def.recordsDir),
    // skill 的安装位置因机器而异（经常是软链到 ~/.config/magpie/…），允许用户改
    skillDir: pick(raw?.skillDir, def.skillDir),
  };
}
