// CLI 读写 config.json 里的 mock 字段。
//
// 只做「按字段打补丁」，不走 normalizeConfig 整体重写：CLI 和 app 可能版本不同，
// 整体 normalize 会把 CLI 不认识的新字段（app 新版加的）静默丢掉。app 监听 config.json，
// 自己会 normalize 一遍。字段默认值与 normalize.js 保持一致。

import { randomUUID } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { DEFAULT_CONFIG, DEFAULT_MOCK_SERVICE } from "../config/defaults.js";
import { stripBom } from "../mock/json-text.js";
import {
  DEFAULT_MOCK_SERVICE_ID,
  DEFAULT_MOCK_SERVICE_NAME,
  createMockServiceId,
  isValidMockServiceId,
  nextAvailableMockPort,
} from "../mock/service-id.js";
import { normalizeBackendBaseUrl } from "../url-utils.js";
import { CliError } from "./util.js";

// 与 src/ipc/config.js 对应（这里用 toMockConfig 后的键名）
export const MOCK_RESTART_FIELDS = [
  "specPath",
  "host",
  "port",
  "serviceAddress",
  "backendBaseUrl",
  "mockAll",
];

const FLAT_TO_SVC_KEY = {
  mockSpecPath: "specPath",
  mockSwaggerServer: "swaggerServer",
  mockHost: "host",
  mockPort: "port",
  mockServiceAddress: "serviceAddress",
  mockBackendBaseUrl: "backendBaseUrl",
  mockAll: "mockAll",
  mockVjToken: "vjToken",
};

const SVC_TO_FLAT_KEY = Object.fromEntries(
  Object.entries(FLAT_TO_SVC_KEY).map(([flat, svc]) => [svc, flat]),
);

export function readRawConfig(configFile) {
  if (!fs.existsSync(configFile)) return {};
  let raw;
  try {
    raw = JSON.parse(stripBom(fs.readFileSync(configFile, "utf8")));
  } catch (err) {
    throw new CliError(`config.json 不是合法 JSON：${configFile}\n  ${err.message}`);
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new CliError(`config.json 顶层必须是对象：${configFile}`);
  }
  return raw;
}

function normalizeCliHost(raw) {
  const host = String(raw || DEFAULT_MOCK_SERVICE.host).trim() || DEFAULT_MOCK_SERVICE.host;
  return host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
}

function normalizeCliService(raw = {}, index = 0) {
  const id =
    String(raw.id || (index === 0 ? DEFAULT_MOCK_SERVICE_ID : `svc-${index + 1}`)).trim() ||
    (index === 0 ? DEFAULT_MOCK_SERVICE_ID : `svc-${index + 1}`);
  const name =
    String(raw.name || (id === DEFAULT_MOCK_SERVICE_ID ? DEFAULT_MOCK_SERVICE_NAME : id)).trim() ||
    id;
  return {
    id,
    name,
    specPath: String(raw.specPath || "").trim(),
    swaggerServer: String(raw.swaggerServer || "").trim(),
    host: normalizeCliHost(raw.host),
    port: Number(raw.port || DEFAULT_MOCK_SERVICE.port),
    serviceAddress: raw.serviceAddress || DEFAULT_MOCK_SERVICE.serviceAddress,
    backendBaseUrl: normalizeBackendBaseUrl(raw.backendBaseUrl ?? DEFAULT_MOCK_SERVICE.backendBaseUrl),
    mockAll: raw.mockAll === undefined ? DEFAULT_MOCK_SERVICE.mockAll : Boolean(raw.mockAll),
    vjToken: String(raw.vjToken || "").trim(),
  };
}

function flatToService(raw = {}) {
  return normalizeCliService(
    {
      id: DEFAULT_MOCK_SERVICE_ID,
      name: DEFAULT_MOCK_SERVICE_NAME,
      specPath: raw.mockSpecPath,
      swaggerServer: raw.mockSwaggerServer,
      host: raw.mockHost ?? DEFAULT_CONFIG.mockHost,
      port: raw.mockPort ?? DEFAULT_CONFIG.mockPort,
      serviceAddress: raw.mockServiceAddress ?? DEFAULT_CONFIG.mockServiceAddress,
      backendBaseUrl: raw.mockBackendBaseUrl ?? DEFAULT_CONFIG.mockBackendBaseUrl,
      mockAll: raw.mockAll ?? DEFAULT_CONFIG.mockAll,
      vjToken: raw.mockVjToken,
    },
    0,
  );
}

export function extractMockServices(raw = {}) {
  const services =
    Array.isArray(raw.mockServices) && raw.mockServices.length > 0
      ? raw.mockServices.map((svc, idx) => normalizeCliService(svc, idx))
      : [flatToService(raw)];
  const requestedDefault = String(raw.defaultMockServiceId || "").trim();
  const defaultServiceId = services.some((s) => s.id === requestedDefault)
    ? requestedDefault
    : services.some((s) => s.id === DEFAULT_MOCK_SERVICE_ID)
      ? DEFAULT_MOCK_SERVICE_ID
      : services[0].id;
  return { services, defaultServiceId };
}

export function listMockServices(configFile) {
  return extractMockServices(readRawConfig(configFile));
}

/** 按 --service / VJTOOLS_MOCK_SERVICE 解析目标服务；不传则用默认服务 */
export function resolveMockService(configFile, selector) {
  const { services, defaultServiceId } = listMockServices(configFile);
  return resolveMockServiceFromList(services, defaultServiceId, selector);
}

export function resolveMockServiceFromList(services, defaultServiceId, selector) {
  // 显式传了 --service "" 时直接报错（如脚本里 --service "$SVC" 变量为空），避免静默操作到默认服务
  if (selector !== undefined && selector !== null) {
    const explicit = String(selector).trim();
    if (!explicit) {
      throw new CliError("--service 不能为空（传了空值；不想指定就别传 --service）");
    }
  }
  const rawSelector =
    selector !== undefined && selector !== null
      ? selector
      : process.env.VJTOOLS_MOCK_SERVICE || "";
  const query = String(rawSelector).trim();
  if (!query) {
    const service = services.find((s) => s.id === defaultServiceId) || services[0];
    return { service, services, defaultServiceId };
  }
  const byId = services.find((s) => s.id === query);
  if (byId) return { service: byId, services, defaultServiceId };
  const byName = services.filter((s) => s.name === query);
  if (byName.length === 1) return { service: byName[0], services, defaultServiceId };
  if (byName.length > 1) {
    throw new CliError(
      `存在多个同名 Mock 服务「${query}」，请改用服务 ID 指定（${byName.map((s) => s.id).join(", ")}）`,
    );
  }
  throw new CliError(`未找到 Mock 服务：${query}\n  查看所有服务：vjtools mock ls`);
}

export function toMockConfig(raw = {}, serviceSelector) {
  const { services, defaultServiceId } = extractMockServices(raw);
  return resolveMockServiceFromList(services, defaultServiceId, serviceSelector).service;
}

export function readMockConfig(configFile, serviceSelector) {
  return toMockConfig(readRawConfig(configFile), serviceSelector);
}

function writeRawConfig(configFile, next) {
  fs.mkdirSync(path.dirname(configFile), { recursive: true });
  // 临时文件名各进程独立：几个 vjtools mock config 同时跑时不会抢同一个 .tmp（见 rules.js 的 writeRulesFile）
  const tmp = `${configFile}.${process.pid}-${randomUUID()}.tmp`;
  try {
    // electron-store 默认用 tab 缩进，保持一致免得 app 和 CLI 来回改格式
    fs.writeFileSync(tmp, `${JSON.stringify(next, null, "\t")}\n`);
    fs.renameSync(tmp, configFile);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
  return next;
}

/** updates 是 config.json 的原始键（mockSpecPath 等），其余字段原样保留 */
export function patchRawConfig(configFile, updates) {
  const next = { ...readRawConfig(configFile), ...updates };
  return writeRawConfig(configFile, next);
}

function serviceToFlatFields(service) {
  return {
    mockSpecPath: service.specPath,
    mockSwaggerServer: service.swaggerServer,
    mockHost: service.host,
    mockPort: service.port,
    mockServiceAddress: service.serviceAddress,
    mockBackendBaseUrl: service.backendBaseUrl,
    mockAll: service.mockAll,
    mockVjToken: service.vjToken,
  };
}

/**
 * 按服务维度打补丁写回 config.json：
 * - 旧版没有 mockServices 且改的是默认服务（且未改名）时，保持直接改顶层扁平字段（完全兼容老格式）；
 * - 已有 mockServices（或改了默认服务名）时，只改对应服务并校验端口不与其它服务冲突；若是默认服务则同步镜像顶层字段。
 */
export function patchServiceConfig(configFile, serviceId, updates) {
  const raw = readRawConfig(configFile);
  const hasArray = Array.isArray(raw.mockServices) && raw.mockServices.length > 0;

  // updates 兼容传 mockSpecPath（扁平键）或 specPath（服务键）
  const svcUpdates = {};
  const flatUpdates = {};
  for (const [k, v] of Object.entries(updates)) {
    if (FLAT_TO_SVC_KEY[k]) {
      svcUpdates[FLAT_TO_SVC_KEY[k]] = v;
      flatUpdates[k] = v;
    } else if (SVC_TO_FLAT_KEY[k]) {
      svcUpdates[k] = v;
      flatUpdates[SVC_TO_FLAT_KEY[k]] = v;
    } else if (k === "name") {
      svcUpdates.name = v;
    }
  }

  if (!hasArray && !svcUpdates.name && (!serviceId || serviceId === DEFAULT_MOCK_SERVICE_ID)) {
    const next = writeRawConfig(configFile, { ...raw, ...flatUpdates });
    return toMockConfig(next, DEFAULT_MOCK_SERVICE_ID);
  }

  const { services, defaultServiceId } = extractMockServices(raw);
  const sid = serviceId || defaultServiceId;
  const idx = services.findIndex((s) => s.id === sid);
  if (idx < 0) {
    throw new CliError(`未找到 Mock 服务：${sid}\n  查看所有服务：vjtools mock ls`);
  }

  const updatedService = { ...services[idx], ...svcUpdates };
  const conflict = services.find(
    (s, i) => i !== idx && Number(s.port) === Number(updatedService.port),
  );
  if (conflict) {
    throw new CliError(
      `端口 ${updatedService.port} 已被另一个 Mock 服务「${conflict.name}」（${conflict.id}）占用，请换一个端口`,
    );
  }

  const baseRawServices = hasArray ? raw.mockServices : services;
  const nextServices = baseRawServices.map((rawSvc, i) =>
    i === idx ? { ...rawSvc, ...updatedService } : rawSvc,
  );
  const nextRaw = {
    ...raw,
    mockServices: nextServices,
    defaultMockServiceId: defaultServiceId,
    ...(sid === defaultServiceId ? flatUpdates : {}),
  };
  writeRawConfig(configFile, nextRaw);
  return updatedService;
}

/** 新增一个 Mock 服务并写入 config.json，返回创建后的服务与当前默认服务 ID */
export function addMockServiceConfig(configFile, options = {}) {
  const raw = readRawConfig(configFile);
  const hasArray = Array.isArray(raw.mockServices) && raw.mockServices.length > 0;
  const { services, defaultServiceId } = extractMockServices(raw);

  let id;
  if (options.id !== undefined) {
    id = String(requireValue("id", options.id)).trim();
    if (!isValidMockServiceId(id)) {
      throw new CliError(`Mock 服务 ID 非法（仅允许字母、数字、-、_，最多 48 字符）：${id}`);
    }
    if (services.some((s) => s.id === id)) {
      throw new CliError(`Mock 服务 ID 已存在：${id}\n  查看所有服务：vjtools mock ls`);
    }
  } else {
    id = createMockServiceId(services);
  }

  const base =
    options.copyFrom !== undefined
      ? resolveMockServiceFromList(services, defaultServiceId, requireValue("copy-from", options.copyFrom)).service
      : DEFAULT_MOCK_SERVICE;

  const updates = configUpdatesFromFlags(options);
  const svcOverrides = {};
  for (const [k, v] of Object.entries(updates)) {
    if (FLAT_TO_SVC_KEY[k]) svcOverrides[FLAT_TO_SVC_KEY[k]] = v;
    else svcOverrides.name = v;
  }

  const port =
    svcOverrides.port !== undefined
      ? svcOverrides.port
      : nextAvailableMockPort(services, base.port);
  const conflict = services.find((s) => Number(s.port) === Number(port));
  if (conflict) {
    throw new CliError(
      `端口 ${port} 已被另一个 Mock 服务「${conflict.name}」（${conflict.id}）占用，请换一个端口`,
    );
  }

  const service = normalizeCliService(
    {
      ...base,
      ...svcOverrides,
      id,
      name: svcOverrides.name || id,
      port,
    },
    services.length,
  );

  const nextDefaultId = options.setDefault ? service.id : defaultServiceId;
  const nextRawServices = [...(hasArray ? raw.mockServices : services), service];
  const nextRaw = {
    ...raw,
    mockServices: nextRawServices,
    defaultMockServiceId: nextDefaultId,
    ...(options.setDefault ? serviceToFlatFields(service) : {}),
  };
  writeRawConfig(configFile, nextRaw);
  return { service, defaultServiceId: nextDefaultId };
}

/** 从 config.json 移除指定 Mock 服务（至少保留 1 个），返回被删服务与最新默认服务 ID */
export function removeMockServiceConfig(configFile, serviceSelector) {
  const raw = readRawConfig(configFile);
  const { services, defaultServiceId } = extractMockServices(raw);
  const { service: target } = resolveMockServiceFromList(services, defaultServiceId, serviceSelector);
  if (services.length <= 1) {
    throw new CliError("至少需要保留一个 Mock 服务");
  }
  const nextRawServices = raw.mockServices.filter((_, i) => services[i].id !== target.id);
  const remaining = services.filter((s) => s.id !== target.id);
  const nextDefaultId = defaultServiceId === target.id ? remaining[0].id : defaultServiceId;
  const defaultService = remaining.find((s) => s.id === nextDefaultId);
  const nextRaw = {
    ...raw,
    mockServices: nextRawServices,
    defaultMockServiceId: nextDefaultId,
    ...serviceToFlatFields(defaultService),
  };
  writeRawConfig(configFile, nextRaw);
  return { removed: target, defaultServiceId: nextDefaultId };
}

/** 切换默认 Mock 服务，同步镜像顶层兼容字段 */
export function setDefaultMockServiceConfig(configFile, serviceSelector) {
  const raw = readRawConfig(configFile);
  const { services, defaultServiceId } = extractMockServices(raw);
  const { service: target } = resolveMockServiceFromList(services, defaultServiceId, serviceSelector);
  if (target.id === defaultServiceId) {
    return { service: target, changed: false };
  }
  const nextRaw = {
    ...raw,
    mockServices: raw.mockServices,
    defaultMockServiceId: target.id,
    ...serviceToFlatFields(target),
  };
  writeRawConfig(configFile, nextRaw);
  return { service: target, changed: true };
}

// ─── 命令行参数 → config.json 补丁 ─────────────────────────────────────────────

// 参数在 index.js 里声明成 [value] 可选值：缺值时 commander 给 true，这里统一挡掉，
// 免得把字符串 "true" 当成目录 / 端口写进配置
function requireValue(flag, value) {
  if (value === true) throw new CliError(`--${flag} 需要一个值`);
  return value;
}

function httpUrl(flag, value) {
  if (value === true) throw new CliError(`--${flag} 需要一个地址（传 "" 表示清空）`);
  const text = String(value).trim();
  if (!text) return "";
  let url;
  try {
    url = new URL(text);
  } catch {
    throw new CliError(`--${flag} 不是合法 URL：${text}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new CliError(`--${flag} 只支持 http/https：${text}`);
  }
  // 两个地址都是「前缀」，后面还要拼接口路径（后端还会补尾部 /），带了 query / hash 会拼成坏地址
  if (url.search || url.hash || /[?#]/.test(text)) {
    throw new CliError(`--${flag} 不能带 ? 或 #，只填到路径前缀：${text}`);
  }
  return text;
}

const HOSTNAME_RE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/i;

// server.listen 要的是裸地址：[::1] 去掉方括号；带协议 / 端口的（http://…、127.0.0.1:3002）直接拒绝，
// 否则 listen 报 ENOTFOUND，拼出来的访问地址也是 http://[127.0.0.1:3002]:3002 这种非法 URL
function listenHost(raw) {
  let host = raw.trim();
  if (!host) throw new CliError("--host 不能为空");
  if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
  if (!net.isIP(host) && !HOSTNAME_RE.test(host)) {
    throw new CliError(
      `--host 只填地址本身，不带协议和端口（如 127.0.0.1、0.0.0.0、::1、localhost；端口用 --port）：${raw}`,
    );
  }
  return host;
}

export function configUpdatesFromFlags(values) {
  const updates = {};
  if (values.name !== undefined) {
    const name = String(requireValue("name", values.name)).trim();
    if (!name) throw new CliError("--name 不能为空");
    updates.name = name;
  }
  const specDir = values["spec-dir"] ?? values.specDir ?? values.specPath;
  if (specDir !== undefined) {
    const dir = String(requireValue("spec-dir", specDir)).trim();
    updates.mockSpecPath = dir ? path.resolve(dir) : "";
  }
  const swaggerServer = values["swagger-server"] ?? values.swaggerServer;
  if (swaggerServer !== undefined) {
    updates.mockSwaggerServer = httpUrl("swagger-server", swaggerServer);
  }
  const backend = values.backend ?? values.backendBaseUrl;
  if (backend !== undefined) {
    updates.mockBackendBaseUrl = normalizeBackendBaseUrl(httpUrl("backend", backend));
  }
  if (values.vjToken !== undefined) {
    updates.mockVjToken = String(values.vjToken).trim();
  }
  if (values.host !== undefined) {
    updates.mockHost = listenHost(String(requireValue("host", values.host)));
  }
  if (values.port !== undefined) {
    // 只认十进制数字：Number() 会把 1e3、0x10 也当成端口
    const text = String(requireValue("port", values.port)).trim();
    const port = Number(text);
    if (!/^\d+$/.test(text) || port <= 0 || port > 65535) {
      throw new CliError(`--port 必须是 1–65535 的整数：${values.port}`);
    }
    updates.mockPort = port;
  }
  const serviceAddress = values["service-address"] ?? values.serviceAddress;
  if (serviceAddress !== undefined) {
    updates.mockServiceAddress = String(requireValue("service-address", serviceAddress)).trim();
  }
  const mockAll = values["mock-all"] ?? values.mockAll;
  if (mockAll !== undefined) {
    const text = String(mockAll).trim().toLowerCase();
    if (!["true", "false", "1", "0"].includes(text)) {
      throw new CliError(`--mock-all 只能是 true / false：${mockAll}`);
    }
    updates.mockAll = text === "true" || text === "1";
  }
  return updates;
}

/** 启动 / 列路由前的 spec 检查，给出下一步该敲的命令 */
export function assertSpecReady(config) {
  const svcFlag =
    config.id && config.id !== DEFAULT_MOCK_SERVICE_ID ? ` --service ${config.id}` : "";
  if (!config.specPath) {
    throw new CliError(
      "还没有 OpenAPI spec。二选一：\n" +
        `  · 从 Swagger 拉取：vjtools mock config${svcFlag} --swagger-server <url> && vjtools mock gen${svcFlag}\n` +
        `  · 用已有文件：     vjtools mock config${svcFlag} --spec-dir <OpenAPI JSON 所在目录>`,
    );
  }
  if (!fs.existsSync(config.specPath)) {
    throw new CliError(
      `spec 目录不存在：${config.specPath}\n` +
        `  · 从 Swagger 拉取：vjtools mock config${svcFlag} --swagger-server <url> && vjtools mock gen${svcFlag}\n` +
        `  · 用已有文件：     vjtools mock config${svcFlag} --spec-dir <OpenAPI JSON 所在目录>`,
    );
  }
  if (fs.statSync(config.specPath).isDirectory() && !hasSpecFiles(config.specPath)) {
    throw new CliError(
      `spec 目录里还没有 OpenAPI 文件：${config.specPath}\n` +
        `  · 从 Swagger 拉取：vjtools mock config${svcFlag} --swagger-server <url> && vjtools mock gen${svcFlag}\n` +
        "  · 或把 OpenAPI JSON / YAML 文件放进这个目录",
    );
  }
}

/** 目录第一层有没有 OpenAPI 文件（加载时也只看第一层） */
export function hasSpecFiles(dir) {
  try {
    return fs.readdirSync(dir).some((name) => /\.(json|ya?ml)$/i.test(name));
  } catch {
    return false;
  }
}
