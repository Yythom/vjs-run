// Mock 服务：启停（转给后台进程客户端）/ 生成 OpenAPI JSON / 路由与规则查询。
// 支持多实例：所有方法均接受可选 serviceId，默认指向默认服务。

import fs from "node:fs";
import path from "node:path";
import { sendLog } from "../ui-channel.js";
import { buildRoutes, loadOpenApiSources, routeToMeta } from "./server.js";
import { getConfig } from "../config/store.js";
import { generateSwaggerSpecs } from "./generate-spec.js";
import {
  DEFAULT_MOCK_SERVICE_ID,
  daemonPaths,
  isMockRunning,
  mockPaneId,
  startMock,
  stopMock,
} from "./daemon-client.js";
import { findMockService, normalizeMockServiceId, parseMockPaneId } from "./service-id.js";

export {
  DEFAULT_MOCK_SERVICE_ID,
  MOCK_ID,
  attachIfRunning,
  clearMockHistory,
  daemonPaths,
  detachMock,
  fetchMockHistory,
  forgetMockClient,
  getMockUserDataDir,
  getRunningMockPaneIds,
  isMockRunning,
  mockPaneId,
  refreshAllMockStatuses,
  refreshMockStatus,
  resetMockSequence,
} from "./daemon-client.js";

function toServiceId(id) {
  if (!id) {
    return normalizeMockServiceId(
      getConfig().defaultMockServiceId || DEFAULT_MOCK_SERVICE_ID,
    );
  }
  return normalizeMockServiceId(parseMockPaneId(id) || id);
}

export function resolveConfiguredMockService(serviceId) {
  const config = getConfig();
  return findMockService(config, toServiceId(serviceId));
}

export function getMockServicePaths(serviceId) {
  const service = resolveConfiguredMockService(serviceId);
  return daemonPaths(service?.id || DEFAULT_MOCK_SERVICE_ID);
}

export async function startSwaggerMock(serviceId) {
  await startMock(toServiceId(serviceId));
}

export async function stopMockService(serviceId) {
  await stopMock(toServiceId(serviceId));
}

// 独立操作：从 swagger 源服务器生成 OpenAPI JSON 到对应服务的 specPath 目录。
export async function generateMockSpecs(serviceId) {
  const sid = toServiceId(serviceId);
  const service = resolveConfiguredMockService(sid);
  const paneId = mockPaneId(service?.id || sid);
  const swaggerServer = (service?.swaggerServer || "").trim();
  const specPath = service?.specPath || "";

  if (!swaggerServer) {
    throw new Error("未配置 Swagger 源服务器地址，请到服务设置中填写");
  }
  if (!specPath) {
    throw new Error("Mock spec 目录未配置，请到服务设置中填写");
  }
  if (/\.(json|ya?ml)$/i.test(specPath)) {
    throw new Error("mockSpecPath 必须是目录，当前配置指向单个文件");
  }

  const startMsg = `▶ 从 ${swaggerServer} 生成 OpenAPI JSON (输出目录: ${specPath})`;
  console.log(startMsg);
  sendLog(paneId, `\x1b[35m▶ 从 ${swaggerServer} 生成 OpenAPI JSON\x1b[0m\n`);
  sendLog(paneId, `\x1b[2m输出目录: ${specPath}\x1b[0m\n`);

  try {
    const { generated, failed } = await generateSwaggerSpecs({
      serverUrl: swaggerServer,
      outputDir: specPath,
      onLog: (message) => {
        console.log(`[Generate Spec] ${message}`);
        sendLog(paneId, `\x1b[2m${message}\x1b[0m\n`);
      },
    });
    const doneMsg = `✔ OpenAPI JSON 生成完成: ${generated.join(", ")}`;
    console.log(doneMsg);
    sendLog(
      paneId,
      `\x1b[32m${doneMsg}\x1b[0m\n` +
        (isMockRunning(service?.id || sid)
          ? `\x1b[2mmock 运行中，路由将自动热更新\x1b[0m\n`
          : ""),
    );
    return { generated, failed };
  } catch (err) {
    const failMsg = `✗ OpenAPI JSON 生成失败: ${err.message}`;
    console.error(failMsg, err);
    sendLog(paneId, `\x1b[31m✗ OpenAPI JSON 生成失败: ${err.message}\x1b[0m\n`);
    throw err;
  }
}

export async function getMockRouteMetas(serviceId) {
  const service = resolveConfiguredMockService(serviceId);
  if (!service?.specPath) return [];
  const sources = await loadOpenApiSources(service.specPath);
  return sources
    .flatMap(({ spec, sourcePath }) =>
      buildRoutes(spec, sourcePath, service.serviceAddress || ""),
    )
    .map(routeToMeta);
}

export function ensureMockRulesDir(serviceId) {
  const { rulesFile } = getMockServicePaths(serviceId);
  const rulesDir = path.dirname(rulesFile);
  if (!fs.existsSync(rulesDir)) {
    fs.mkdirSync(rulesDir, { recursive: true });
  }
}

// 规则保存校验的实现在 rules.js（与 vjtools CLI 共用），这里保留导出，调用方不用改
export { normalizeRulesForSave } from "./rules.js";
