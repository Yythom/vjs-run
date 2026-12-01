// Mock 服务相关 IPC：按 serviceId 隔离 start/stop、查询 routes/rules、保存 rules、
// 请求历史、录制、场景管理、删除服务、用系统应用打开 rules JSON。

import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { app, BrowserWindow, dialog, shell } from "electron";
import { ipcSafe } from "../ipc/safe.js";
import { getConfig, reloadConfig } from "../config/store.js";
import { sendLog, sendStatus, sendToAllWindows } from "../ui-channel.js";
import { configUpdatesFromFlags, patchServiceConfig } from "../cli/config.js";
import { addMockService, removeMockService, useMockService } from "../cli/mock-daemon.js";
import { loadMockRules, normalizeMockRule, wrapSampleInEnvelope } from "./server.js";
import { convertSwaggerDoc, isGeneratedSpecFile } from "./generate-spec.js";
import { getRequestSchema, getResponseSchema } from "./request-schema.js";
import {
  DEFAULT_MOCK_SERVICE_ID,
  clearMockHistory,
  ensureMockRulesDir,
  fetchMockHistory,
  forgetMockClient,
  generateMockSpecs,
  getMockRouteMetas,
  getMockServicePaths,
  mockPaneId,
  normalizeRulesForSave,
  refreshAllMockStatuses,
  refreshMockStatus,
  resetMockSequence,
  resolveConfiguredMockService,
  startSwaggerMock,
  stopMockService,
} from "./service.js";
import { CURL_WRITE_OUT, parseCurlMeta } from "./curl-meta.js";
import {
  deleteScene,
  getRecordingStatus,
  listScenes,
  mergeSceneRules,
  readSceneRules,
  renameScene,
  sanitizeSceneName,
  sceneFilePath,
  startRecording,
  stopRecording,
  writeSceneRules,
} from "./recorder.js";
import {
  clearAppliedScene,
  readAppliedScene,
  recordAppliedScene,
  renameAppliedScene,
} from "./applied-scene.js";
import { parseJsonLossless } from "./json-lossless.js";
import { isRuleEntry, readRulesFile, writeRulesFile } from "./rules.js";
import { recommendResponse, resolveRoute } from "./route-info.js";
import { mockBaseUrl } from "./runtime.js";

function extractServiceId(payload) {
  if (typeof payload === "string") return payload;
  return payload?.serviceId;
}

function getServiceCtx(payload) {
  const sid = extractServiceId(payload);
  const config = getConfig();
  if (sid) {
    const exists = (config.mockServices || []).some((s) => s.id === sid);
    if (!exists) {
      throw new Error(`Mock 服务不存在或已被删除: ${sid}`);
    }
  }
  const service = resolveConfiguredMockService(sid);
  const serviceId = service?.id || DEFAULT_MOCK_SERVICE_ID;
  const paths = getMockServicePaths(serviceId);
  return {
    service,
    serviceId,
    paneId: mockPaneId(serviceId),
    paths,
    rulesFile: paths.rulesFile,
    scenesDir: path.join(path.dirname(paths.rulesFile), "scenes"),
  };
}

// 导入时避免覆盖已有场景：同名则追加 (2)(3)… 直到不冲突。
function uniqueSceneName(scenesDir, rawBase) {
  let base;
  try {
    base = sanitizeSceneName(rawBase);
  } catch {
    base = "导入场景";
  }
  const taken = new Set(listScenes(scenesDir).map((s) => s.name));
  if (!taken.has(base)) return base;
  for (let i = 2; ; i++) {
    const candidate = `${base} (${i})`;
    if (!taken.has(candidate)) return candidate;
  }
}

function runCurl(args) {
  return new Promise((resolve, reject) => {
    const child = spawn("curl", args, { stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", (chunk) => {
      output += chunk;
    });
    child.stderr.on("data", (chunk) => {
      output += chunk;
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve(output);
      else reject(new Error(output || `curl exited with code ${code}`));
    });
  });
}

function getBackendUrl(baseUrl, requestPath, params = {}) {
  const base = String(baseUrl || "").trim().replace(/\/+$/, "");
  const reqPath = String(requestPath || "").trim();
  if (!base) throw new Error("未配置后端代理地址，请先在服务配置中填写");
  if (!/^https?:\/\//i.test(base)) throw new Error("后端代理地址必须以 http:// 或 https:// 开头");
  if (!reqPath.startsWith("/")) throw new Error("path 必须以 / 开头");
  if (!params || Array.isArray(params) || typeof params !== "object") {
    throw new Error("Query Params 必须是对象");
  }
  const url = new URL(`${base}${reqPath}`);
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null) continue;
    const values = Array.isArray(value) ? value : [value];
    for (const item of values) {
      if (item !== undefined && item !== null) url.searchParams.append(key, String(item));
    }
  }
  return url.toString();
}

function resolveRouteFromPayload(payload = {}) {
  const { service } = getServiceCtx(payload);
  return resolveRoute({
    specPath: service?.specPath || "",
    serviceAddress: service?.serviceAddress || "",
    method: payload.method,
    path: payload.path,
  });
}

export function registerMockIpc() {
  ipcSafe("start-mock", async (_, payload = {}) => {
    const { service, serviceId } = getServiceCtx(payload);
    await startSwaggerMock(serviceId);
    return { url: mockBaseUrl(service.host, Number(service.port || 3002)) };
  });

  ipcSafe("stop-mock", (_, payload = {}) => {
    const { serviceId } = getServiceCtx(payload);
    return stopMockService(serviceId);
  });

  // 重新检查指定服务的 mock 后台进程
  ipcSafe("refresh-mock-status", (_, payload = {}) => {
    const { serviceId } = getServiceCtx(payload);
    return refreshMockStatus(serviceId);
  });

  // 批量刷新所有已配置 Mock 服务的运行状态
  ipcSafe("refresh-all-mock-statuses", () => refreshAllMockStatuses());

  // ── 多服务管理（直接复用 CLI 基层，保证 app 与 CLI 行为完全一致）───────────

  const syncAndBroadcastConfig = () => {
    const nextConfig = reloadConfig();
    const configPayload = { ...nextConfig, _appVersion: app.getVersion() };
    sendToAllWindows("config-changed", configPayload);
    return configPayload;
  };

  ipcSafe("add-mock-service", (_, payload = {}) => {
    const { service } = addMockService({
      userDataDir: app.getPath("userData"),
      ...payload,
    });
    return { service, config: syncAndBroadcastConfig() };
  });

  ipcSafe("update-mock-service", (_, payload = {}) => {
    const { serviceId, patch = {} } = payload;
    const configFile = path.join(app.getPath("userData"), "config.json");
    const updates = configUpdatesFromFlags(patch);
    const service = patchServiceConfig(configFile, serviceId, updates);
    return { service, config: syncAndBroadcastConfig() };
  });

  ipcSafe("set-default-mock-service", (_, payload = {}) => {
    const targetId = extractServiceId(payload);
    const { service } = useMockService({
      userDataDir: app.getPath("userData"),
      service: targetId,
    });
    return { service, config: syncAndBroadcastConfig() };
  });

  // 删除一个 Mock 服务：直接调用 CLI 基层停进程、删隔离目录并更新 config.json，随后清 UI 态
  ipcSafe("delete-mock-service", async (_, payload = {}) => {
    const targetId = extractServiceId(payload);
    const { removed } = await removeMockService({
      userDataDir: app.getPath("userData"),
      service: targetId,
    });
    stopRecording(removed.id);
    forgetMockClient(removed.id);
    sendStatus(mockPaneId(removed.id), "stopped");
    sendLog(mockPaneId(removed.id), null);
    return { config: syncAndBroadcastConfig() };
  });

  // 独立的「生成 OpenAPI JSON」操作：从 swagger 源服务器拉文档写入该服务的 specPath
  ipcSafe("generate-mock-spec", (_, payload = {}) => {
    const { serviceId } = getServiceCtx(payload);
    return generateMockSpecs(serviceId);
  });

  // 生成前给 UI 探查输出目录
  ipcSafe("inspect-spec-dir", async (_, dirPath) => {
    const target = String(dirPath || "").trim();
    if (!target) throw new Error("目录路径为空");
    if (!fs.existsSync(target)) {
      return { exists: false, staleCount: 0, foreignCount: 0 };
    }
    if (!fs.statSync(target).isDirectory()) {
      throw new Error(`不是目录: ${target}`);
    }
    const entries = fs.readdirSync(target);
    const staleCount = entries.filter(isGeneratedSpecFile).length;
    return {
      exists: true,
      staleCount,
      foreignCount: entries.length - staleCount,
    };
  });

  // 独立工具：转换单份 swagger 文档
  ipcSafe("convert-swagger-spec", async (_, { sourceType, value }) => {
    const raw = String(value || "").trim();
    if (!raw) throw new Error("请先填写地址或选择文件");

    let doc;
    if (sourceType === "url") {
      const url = /^https?:\/\//i.test(raw) ? raw : `http://${raw}`;
      const response = await fetch(url, {
        signal: AbortSignal.timeout(30_000),
      });
      if (!response.ok) {
        throw new Error(`GET ${url} → HTTP ${response.status}`);
      }
      const text = await response.text();
      try {
        doc = JSON.parse(text);
      } catch (err) {
        throw new Error(`${url} 返回的不是合法 JSON`, { cause: err });
      }
    } else {
      try {
        doc = JSON.parse(raw);
      } catch (err) {
        throw new Error(`内容不是合法 JSON: ${err.message}`, { cause: err });
      }
    }

    return convertSwaggerDoc({ doc });
  });

  ipcSafe("save-swagger-spec", async (_, { content, defaultFilename }) => {
    const { canceled, filePath } = await dialog.showSaveDialog({
      title: "保存 OpenAPI JSON",
      defaultPath: defaultFilename || "openapi.json",
      filters: [{ name: "JSON", extensions: ["json"] }],
    });
    if (canceled || !filePath) return { canceled: true };
    await fs.promises.writeFile(filePath, String(content ?? ""), "utf8");
    return { filePath };
  });

  async function executeCurl(baseUrl, payload, { service, paneId }) {
    const method = String(payload.method || "GET").toUpperCase();
    const requestPath = String(payload.path || "").trim();
    const body = String(payload.body || "");
    const url = getBackendUrl(baseUrl, requestPath, payload.params);
    const args = [
      "--silent",
      "--show-error",
      "--max-time",
      "30",
      "--write-out",
      CURL_WRITE_OUT,
      "-X",
      method,
      url,
    ];
    if (!["GET", "HEAD"].includes(method) && body) {
      JSON.parse(body);
      args.push("-H", "Content-Type: application/json", "--data-binary", body);
    }

    const vjToken = String(service?.vjToken || "").trim();
    if (vjToken) {
      args.push("-H", `Authorization: ${vjToken}`);
      args.push("-H", `Cookie: VJTOKEN=${vjToken}`);
    }

    sendLog(paneId, `\x1b[35m▶ curl ${method} ${url}\x1b[0m\n`);
    try {
      const { output, meta } = parseCurlMeta(await runCurl(args));
      const summary = meta
        ? `HTTP ${meta.status}${meta.source ? ` · ${meta.source}` : ""}${
            meta.variant ? `(${meta.variant})` : meta.sequence ? `(${meta.sequence})` : ""
          } · ${meta.timeMs}ms`
        : "";
      sendLog(
        paneId,
        `\x1b[32m✔ curl 完成${summary ? ` ${summary}` : ""}\x1b[0m\n${output}\n`,
      );
      return { output, meta };
    } catch (err) {
      sendLog(paneId, `\x1b[31m✗ curl 失败: ${err.message}\x1b[0m\n`);
      throw err;
    }
  }

  ipcSafe("execute-mock-backend-curl", (_, payload = {}) => {
    const ctx = getServiceCtx(payload);
    return executeCurl(ctx.service?.backendBaseUrl, payload, ctx);
  });

  ipcSafe("execute-mock-local-curl", (_, payload = {}) => {
    const ctx = getServiceCtx(payload);
    return executeCurl(
      mockBaseUrl(ctx.service?.host, Number(ctx.service?.port || 3002)),
      payload,
      ctx,
    );
  });

  ipcSafe(
    "get-mock-routes",
    async (_, payload = {}) => {
      const { serviceId } = getServiceCtx(payload);
      return { routes: await getMockRouteMetas(serviceId) };
    },
    { routes: [] },
  );

  ipcSafe(
    "get-mock-rules",
    (_, payload = {}) => {
      const { rulesFile } = getServiceCtx(payload);
      return {
        rulesJson: JSON.stringify(loadMockRules(rulesFile, { lossless: true })),
        file: rulesFile,
      };
    },
    { rulesJson: "[]" },
  );

  ipcSafe("save-mock-rules", (_, payload = {}) => {
    const { rulesFile } = getServiceCtx(payload);
    const rules = normalizeRulesForSave(parseJsonLossless(payload.rulesJson || "[]"));
    writeRulesFile(rulesFile, rules);
    return { file: rulesFile };
  });

  // ── 录制 ────────────────────────────────────────────────────────────────────

  ipcSafe("get-mock-recording", (_, payload = {}) => {
    const { serviceId } = getServiceCtx(payload);
    return { recording: getRecordingStatus(serviceId) };
  });

  ipcSafe("start-mock-recording", (_, payload = {}) => {
    const { serviceId, scenesDir } = getServiceCtx(payload);
    return {
      recording: startRecording({
        serviceId,
        sceneName: payload.name,
        scenesDir,
        excludeMock: !!payload.excludeMock,
      }),
    };
  });

  ipcSafe("stop-mock-recording", (_, payload = {}) => {
    const { serviceId } = getServiceCtx(payload);
    return stopRecording(serviceId);
  });

  // ── 场景 ────────────────────────────────────────────────────────────────────

  ipcSafe(
    "list-mock-scenes",
    (_, payload = {}) => {
      const { rulesFile, scenesDir } = getServiceCtx(payload);
      return {
        scenes: listScenes(scenesDir),
        appliedScene: readAppliedScene(rulesFile),
      };
    },
    { scenes: [], appliedScene: "" },
  );

  ipcSafe("save-mock-scene", (_, payload = {}) => {
    const { rulesFile, scenesDir } = getServiceCtx(payload);
    const rules = loadMockRules(rulesFile, { lossless: true });
    const name = writeSceneRules(scenesDir, payload.name, rules);
    return { name, count: rules.length };
  });

  ipcSafe("add-rules-to-mock-scene", (_, payload = {}) => {
    const { serviceId, scenesDir } = getServiceCtx(payload);
    const name = sanitizeSceneName(payload.name);
    const mode = payload.mode === "merge" ? "merge" : "create";

    const recording = getRecordingStatus(serviceId);
    if (recording.enabled && recording.sceneName === name) {
      throw new Error(`场景「${name}」正在录制中，请先停止录制再写入`);
    }

    const incoming = normalizeRulesForSave(parseJsonLossless(payload.rulesJson || "[]"));
    if (!incoming.length) throw new Error("没有可写入的规则");

    if (mode === "create") {
      if (fs.existsSync(sceneFilePath(scenesDir, name))) {
        throw new Error(`场景已存在：${name}`);
      }
      writeSceneRules(scenesDir, name, incoming);
      return { name, added: incoming.length, overwritten: 0, total: incoming.length };
    }

    const { rules, added, overwritten } = mergeSceneRules(
      readRulesFile(sceneFilePath(scenesDir, name)),
      incoming,
    );
    writeSceneRules(scenesDir, name, rules);
    return { name, added, overwritten, total: rules.length };
  });

  ipcSafe("apply-mock-scene", (_, payload = {}) => {
    const { rulesFile, scenesDir } = getServiceCtx(payload);
    const name = sanitizeSceneName(payload.name);
    const sceneFile = sceneFilePath(scenesDir, name);
    if (!fs.existsSync(sceneFile)) throw new Error(`场景不存在：${name}`);
    const rules = normalizeRulesForSave(readRulesFile(sceneFile));
    writeRulesFile(rulesFile, rules);
    recordAppliedScene(rulesFile, name);
    return { count: rules.length };
  });

  ipcSafe("delete-mock-scene", (_, payload = {}) => {
    const { rulesFile, scenesDir } = getServiceCtx(payload);
    deleteScene(scenesDir, payload.name);
    clearAppliedScene(rulesFile, sanitizeSceneName(payload.name));
  });

  ipcSafe("rename-mock-scene", (_, payload = {}) => {
    const { rulesFile, scenesDir } = getServiceCtx(payload);
    const name = renameScene(scenesDir, payload.oldName, payload.newName);
    renameAppliedScene(rulesFile, sanitizeSceneName(payload.oldName), name);
    return { name };
  });

  ipcSafe("export-mock-scene", async (_, payload = {}) => {
    const { scenesDir } = getServiceCtx(payload);
    const src = sceneFilePath(scenesDir, payload.name);
    if (!fs.existsSync(src)) {
      throw new Error(`场景文件不存在: ${src}`);
    }
    const { canceled, filePath } = await dialog.showSaveDialog(
      BrowserWindow.getFocusedWindow(),
      {
        title: "导出场景",
        defaultPath: `${payload.name}.json`,
        filters: [{ name: "JSON", extensions: ["json"] }],
      },
    );
    if (canceled || !filePath) return { canceled: true };
    fs.copyFileSync(src, filePath);
    return { canceled: false, file: filePath };
  });

  ipcSafe("import-mock-scene", async (_, payload = {}) => {
    const { scenesDir } = getServiceCtx(payload);
    const { canceled, filePaths } = await dialog.showOpenDialog(
      BrowserWindow.getFocusedWindow(),
      {
        title: "导入场景",
        properties: ["openFile"],
        filters: [{ name: "JSON", extensions: ["json"] }],
      },
    );
    if (canceled || !filePaths?.length) return { canceled: true };

    const srcFile = filePaths[0];
    let parsed;
    try {
      parsed = parseJsonLossless(fs.readFileSync(srcFile, "utf8"));
    } catch (err) {
      throw new Error(`不是合法 JSON: ${err.message}`, { cause: err });
    }
    if (!Array.isArray(parsed)) {
      throw new Error("场景文件顶层必须是规则数组");
    }
    const rules = normalizeRulesForSave(parsed);
    const base = path.basename(srcFile).replace(/\.json$/i, "");
    const name = uniqueSceneName(scenesDir, base);
    writeSceneRules(scenesDir, name, rules);
    return { canceled: false, name, count: rules.length };
  });

  ipcSafe(
    "get-mock-scene-rules",
    (_, payload = {}) => {
      const { scenesDir } = getServiceCtx(payload);
      return {
        rulesJson: JSON.stringify(
          readSceneRules(scenesDir, payload.name).filter(isRuleEntry).map(normalizeMockRule),
        ),
        file: sceneFilePath(scenesDir, payload.name),
      };
    },
    { rulesJson: "[]" },
  );

  ipcSafe("save-mock-scene-rules", (_, payload = {}) => {
    const { serviceId, scenesDir } = getServiceCtx(payload);
    const recording = getRecordingStatus(serviceId);
    if (recording.enabled && recording.sceneName === payload.name) {
      throw new Error(`场景「${payload.name}」正在录制中，请先停止录制再编辑`);
    }
    const rules = normalizeRulesForSave(parseJsonLossless(payload.rulesJson || "[]"));
    const name = writeSceneRules(scenesDir, payload.name, rules);
    return { name, file: sceneFilePath(scenesDir, name) };
  });

  ipcSafe("get-mock-request-schema", async (_, payload = {}) => {
    const route = await resolveRouteFromPayload(payload);
    return {
      ...getRequestSchema(route),
      response: getResponseSchema(route, { wrapSample: wrapSampleInEnvelope }),
    };
  });

  ipcSafe("preview-mock-response", async (_, payload = {}) =>
    recommendResponse(await resolveRouteFromPayload(payload)),
  );

  ipcSafe(
    "get-mock-history",
    async (_, payload = {}) => {
      const { serviceId } = getServiceCtx(payload);
      return { entriesJson: JSON.stringify(await fetchMockHistory(serviceId)) };
    },
    { entriesJson: "[]" },
  );

  ipcSafe("clear-mock-history", (_, payload = {}) => {
    const { serviceId } = getServiceCtx(payload);
    return clearMockHistory(serviceId);
  });

  ipcSafe("reset-mock-sequence", (_, payload = {}) => {
    const { serviceId } = getServiceCtx(payload);
    return resetMockSequence(serviceId);
  });

  ipcSafe("open-mock-rules-file", async (_, payload = {}) => {
    const { serviceId, rulesFile, scenesDir } = getServiceCtx(payload);
    let file;
    if (payload.scene) {
      file = sceneFilePath(scenesDir, payload.scene);
      if (!fs.existsSync(file)) {
        throw new Error(`场景文件不存在: ${file}`);
      }
    } else {
      ensureMockRulesDir(serviceId);
      if (!fs.existsSync(rulesFile)) {
        fs.writeFileSync(rulesFile, "[]\n");
      }
      file = rulesFile;
    }
    const err = await shell.openPath(file);
    if (err) throw new Error(err);
    return { file };
  });

  ipcSafe("open-mock-rules-folder", async (_, payload = {}) => {
    const { serviceId, rulesFile, scenesDir } = getServiceCtx(payload);
    if (payload.openScenesDir) {
      if (!fs.existsSync(scenesDir)) {
        fs.mkdirSync(scenesDir, { recursive: true });
      }
      const err = await shell.openPath(scenesDir);
      if (err) throw new Error(err);
      return { file: scenesDir };
    }

    let file;
    if (payload.scene) {
      file = sceneFilePath(scenesDir, payload.scene);
      if (!fs.existsSync(file)) {
        throw new Error(`场景文件不存在: ${file}`);
      }
    } else {
      ensureMockRulesDir(serviceId);
      if (!fs.existsSync(rulesFile)) {
        fs.writeFileSync(rulesFile, "[]\n");
      }
      file = rulesFile;
    }
    shell.showItemInFolder(file);
    return { file };
  });
}
