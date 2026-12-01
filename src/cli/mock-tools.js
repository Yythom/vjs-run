// 不涉及进程生命周期的 mock 命令：config / init / gen / routes / describe / sample / history。
// 规则 / 场景的增删改在 rule.js。

import fs from "node:fs";
import { URLSearchParams } from "node:url";
import { buildRoutes, loadOpenApiSources, routeToMeta, wrapSampleInEnvelope } from "../mock/server.js";
import { recommendResponse, resolveRoute } from "../mock/route-info.js";
import { getRequestSchema, getResponseSchema } from "../mock/request-schema.js";
import { seedMockAssets } from "../mock/seed-assets.js";
import { parseJsonLossless } from "../mock/json-lossless.js";
import { DEFAULT_MOCK_SERVICE_ID } from "../mock/service-id.js";
import {
  MOCK_RESTART_FIELDS,
  assertSpecReady,
  configUpdatesFromFlags,
  hasSpecFiles,
  patchServiceConfig,
  readMockConfig,
} from "./config.js";
import {
  NOT_RUNNING_EXIT_CODE,
  detectRunningMock,
  detectRunningMockLenient,
  ownerLabel,
  resolveCliServiceContext,
  resolveCliServiceContextLenient,
  waitForDaemonRestart,
} from "./mock-daemon.js";
import { CliError, clockTime, printJson } from "./util.js";

// ─── config ──────────────────────────────────────────────────────────────────

function printConfig(paths, config) {
  console.log(`# ${paths.configFile}  [${config.name} (${config.id})]`);
  console.log(`  spec 目录         --spec-dir         ${config.specPath || "(未设置)"}`);
  console.log(`  Swagger 源服务器  --swagger-server   ${config.swaggerServer || "(未设置)"}`);
  console.log(`  后端代理地址      --backend          ${config.backendBaseUrl || "(未设置)"}`);
  console.log(`  监听地址          --host / --port    ${config.host}:${config.port}`);
  console.log(`  服务前缀          --service-address  ${config.serviceAddress || "(无)"}`);
  console.log(`  全量 mock         --mock-all         ${config.mockAll}`);
  console.log(`  规则文件                             ${paths.rulesFile}`);
}

function configJson(paths, config) {
  return { ...config, configFile: paths.configFile, rulesFile: paths.rulesFile };
}

/**
 * 应用 flags，返回改前 / 改后的 mock 配置；没有任何 flag 时不写盘。
 * 写盘前先记下在跑的 mock（running）：reportRestart 靠运行记录的 startedAt 变化判断它按新配置重启完没有
 */
async function applyConfigFlags(paths, serviceId, values) {
  const updates = configUpdatesFromFlags(values);
  const before = readMockConfig(paths.configFile, serviceId);
  if (!Object.keys(updates).length) return { before, config: before, running: null, changed: false };
  const running = await detectRunningMock(paths, before);
  const next = patchServiceConfig(paths.configFile, serviceId, updates);
  return { before, config: next, running, changed: true };
}

/** 守护进程监听 config.json 自动重启：改了影响 server 的字段就等它重启完，失败如实报错 */
async function reportRestart(paths, running, before, after, quiet) {
  if (!running || !MOCK_RESTART_FIELDS.some((key) => before[key] !== after[key])) return;
  if (running.owner === "other" || running.owner === "other-service") {
    if (!quiet) console.log(`  端口上的 mock 属于${ownerLabel(running)}，这里的配置改动对它不生效。`);
    return;
  }
  if (running.owner !== "cli") {
    if (!quiet) console.log("  mock 由 vjtools app 运行：软件会自动重新加载配置，必要时重启 mock。");
    return;
  }
  const next = await waitForDaemonRestart({ paths, running });
  if (!quiet) console.log(`  mock 已按新配置重启：${next.url}`);
}

export async function config(values = {}) {
  const { service, paths } = resolveCliServiceContext(values.service);
  const { before, config: nextConfig, running, changed } = await applyConfigFlags(
    paths,
    service.id,
    values,
  );
  if (values.json) {
    printJson(configJson(paths, nextConfig));
  } else {
    if (changed) console.log("✔ 配置已更新");
    printConfig(paths, nextConfig);
  }
  if (changed) await reportRestart(paths, running, before, nextConfig, values.json);
  return 0;
}

// ─── gen ─────────────────────────────────────────────────────────────────────

/** spec 目录没配时落到默认目录（顺手建好，免得紧接着 routes / start 报「目录不存在」），并写回 config.json */
function ensureSpecDir(paths, serviceId, config) {
  if (config.specPath) return config;
  fs.mkdirSync(paths.defaultSpecDir, { recursive: true });
  patchServiceConfig(paths.configFile, serviceId, { mockSpecPath: paths.defaultSpecDir });
  console.log(`  spec 目录未设置，使用默认目录：${paths.defaultSpecDir}`);
  return { ...config, specPath: paths.defaultSpecDir };
}

export async function gen(values = {}) {
  const { service, paths } = resolveCliServiceContext(values.service);
  let config = service;
  const svcFlag =
    service.id && service.id !== DEFAULT_MOCK_SERVICE_ID ? ` --service ${service.id}` : "";
  if (!config.swaggerServer) {
    throw new CliError(`未配置 Swagger 源服务器：vjtools mock config${svcFlag} --swagger-server <url>`);
  }
  config = ensureSpecDir(paths, service.id, config);
  if (/\.(json|ya?ml)$/i.test(config.specPath)) {
    throw new CliError(`spec 路径必须是目录，当前指向单个文件：${config.specPath}`);
  }

  console.log(`▶ 从 ${config.swaggerServer} 生成 OpenAPI JSON → ${config.specPath}`);
  // jieba-wasm 体积大，只有 gen 用得到，按需加载
  const { generateSwaggerSpecs } = await import("../mock/generate-spec.js");
  try {
    const { generated } = await generateSwaggerSpecs({
      serverUrl: config.swaggerServer,
      outputDir: config.specPath,
      onLog: (message) => console.log(`  ${message}`),
    });

    console.log(`✔ 已生成：${generated.join(", ")}`);
    const running = await detectRunningMock(paths, config);
    if (running && running.owner !== "other" && running.owner !== "other-service") {
      console.log("  mock 运行中，路由会自动热更新。");
    }
    return 0;
  } catch (err) {
    throw new CliError(err.message);
  }
}

// ─── init ────────────────────────────────────────────────────────────────────

export async function init(values = {}) {
  const { service, paths } = resolveCliServiceContext(values.service);
  const svcFlag =
    service.id && service.id !== DEFAULT_MOCK_SERVICE_ID ? ` --service ${service.id}` : "";
  seedMockAssets(paths.userDataDir, service.id);
  const applied = await applyConfigFlags(paths, service.id, values);
  const config = ensureSpecDir(paths, service.id, applied.config);
  console.log(`✔ 数据目录：${paths.userDataDir}`);
  printConfig(paths, config);
  // 和 config 一样：mock 在跑、改了端口等字段时等它按新配置重启完，失败如实报错
  if (applied.changed) await reportRestart(paths, applied.running, applied.before, config, false);

  if (config.swaggerServer && !hasSpecFiles(config.specPath)) {
    console.log("");
    await gen({ service: service.id });
  }

  console.log("");
  if (!hasSpecFiles(config.specPath)) {
    console.log(`下一步：vjtools mock config${svcFlag} --swagger-server <url> && vjtools mock gen${svcFlag}`);
    console.log(`    或：vjtools mock config${svcFlag} --spec-dir <已有 OpenAPI JSON 目录>`);
  } else {
    console.log(`下一步：vjtools mock start${svcFlag}`);
  }
  return 0;
}

// ─── routes ──────────────────────────────────────────────────────────────────

export async function routes(keyword, values = {}) {
  const { service: config } = resolveCliServiceContext(values.service);
  assertSpecReady(config);

  const sources = await loadOpenApiSources(config.specPath);
  let metas = sources
    .flatMap(({ spec, sourcePath }) => buildRoutes(spec, sourcePath, config.serviceAddress))
    .map(routeToMeta);

  const total = metas.length;
  if (values.method) {
    const method = values.method.toUpperCase();
    metas = metas.filter((meta) => meta.method === method);
  }
  // 多个词各自命中任一字段即可（`GET /api/users`、`用户 列表`），不要求整串出现在同一个字段里
  const words = keyword.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length) {
    metas = metas.filter((meta) => {
      const text = [meta.method, meta.path, meta.openapiPath, meta.summary, meta.operationId, meta.source]
        .filter(Boolean)
        .join(" ")
        .toLowerCase();
      return words.every((word) => text.includes(word));
    });
  }
  const matched = metas.length;
  const limit = parseLimit(values.limit, 50);
  const shown = metas.slice(0, limit);

  if (values.json) {
    printJson({ total, matched, routes: shown });
    return 0;
  }
  for (const meta of shown) {
    console.log(`${meta.method.padEnd(6)} ${meta.path}${meta.summary ? `  ${meta.summary}` : ""}`);
  }
  console.log(
    `— ${matched} 条匹配（共 ${total} 条）${matched > shown.length ? `，显示前 ${shown.length} 条，--limit 调整` : ""}`,
  );
  return 0;
}

// ─── describe / sample ───────────────────────────────────────────────────────
// 与 app 规则编辑器里的「参数表」「推荐数据」是同一份实现（route-info.js / request-schema.js）

async function resolveCliRoute(values) {
  const { service: config } = resolveCliServiceContext(values.service);
  assertSpecReady(config);
  if (typeof values.method !== "string" || !values.method.trim()) {
    throw new CliError("缺少 --method（如 --method GET）");
  }
  if (typeof values.path !== "string" || !values.path.trim()) {
    throw new CliError("缺少 --path（routes 里看到的完整路径，或带 {param} 的模板）");
  }
  try {
    return await resolveRoute({
      specPath: config.specPath,
      serviceAddress: config.serviceAddress,
      method: values.method,
      path: values.path,
    });
  } catch (err) {
    throw new CliError(`${err.message}\n  先用 vjtools mock routes <关键词> 找到准确的 method 和路径`);
  }
}

function formatExample(value) {
  if (value === undefined) return "";
  const text = JSON.stringify(value);
  return text.length > 60 ? `${text.slice(0, 57)}...` : text;
}

function printFields(fields, descriptions = {}) {
  // 按最长的字段路径对齐（封顶 48，再长的就让它顶出去）
  const width = Math.min(48, Math.max(...fields.map((field) => field.path.length)));
  for (const field of fields) {
    const desc = field.description || descriptions[field.path] || "";
    const example = formatExample(field.example);
    console.log(
      `  ${field.path.padEnd(width)}  ${String(field.type).padEnd(8)}${desc ? ` ${desc}` : ""}  例: ${example}`,
    );
  }
}

/** 接口的请求参数、请求体和响应结构：写变体条件、造数据前先看这个 */
export async function describe(values) {
  const route = await resolveCliRoute(values);
  const request = getRequestSchema(route);
  const response = getResponseSchema(route, { wrapSample: wrapSampleInEnvelope });
  let recommended = null;
  try {
    recommended = recommendResponse(route).json;
  } catch {
    // swagger 没定义响应 schema：只展示请求侧
  }

  if (values.json) {
    printJson({
      ...request,
      openapiPath: route.openapiPath,
      source: route.sourceName,
      response: response && {
        status: response.status,
        contentType: response.contentType,
        fields: response.fields,
      },
      sample: recommended,
    });
    return 0;
  }

  console.log(`${request.method} ${request.path}${request.summary ? `  ${request.summary}` : ""}`);
  console.log(`  来源 ${route.sourceName}${request.operationId ? ` · operationId ${request.operationId}` : ""}`);

  console.log("\n参数（query / path / header）：");
  if (!request.parameters.length) console.log("  (无)");
  for (const p of request.parameters) {
    const example = formatExample(p.example);
    console.log(
      `  ${p.in.padEnd(6)} ${p.name.padEnd(20)} ${p.type.padEnd(8)}${p.required ? " 必填" : ""}${p.description ? ` ${p.description}` : ""}${example ? `  例: ${example}` : ""}`,
    );
  }

  console.log(`\n请求体${request.body ? `（${request.body.contentType}）` : ""}：`);
  if (!request.body?.fields?.length) console.log("  (无)");
  else printFields(request.body.fields);

  console.log(`\n响应${response ? `（${response.status}）` : ""}：`);
  if (!response?.fields?.length) console.log("  (swagger 没有定义响应结构)");
  else printFields(response.fields, response.descriptions);

  console.log("\n变体条件：--when-query <参数>=<值>、--when-header <名>=<值>、--when-body <请求体字段路径>=<值>");
  if (recommended) {
    console.log(`推荐响应：vjtools mock sample --method ${request.method} --path '${request.path}'（输出完整 JSON，改完喂给 rule set）`);
  }
  return 0;
}

/** 按 swagger schema 生成一份推荐响应 JSON，输出到 stdout，方便改完直接喂给 rule set */
export async function sample(values) {
  const route = await resolveCliRoute(values);
  let recommended;
  try {
    recommended = recommendResponse(route);
  } catch (err) {
    throw new CliError(err.message);
  }
  console.log(JSON.stringify(recommended.json, null, 2));
  return 0;
}

// ─── history ─────────────────────────────────────────────────────────────────

function parseLimit(raw, fallback) {
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) throw new CliError(`--limit 必须是正整数：${raw}`);
  return n;
}

function describeSource(entry) {
  if (entry.kind !== "mock") return entry.kind;
  const source = entry.source ? `:${entry.source}` : "";
  const detail = entry.variant ? `(${entry.variant})` : entry.sequence ? `(${entry.sequence})` : "";
  return `mock${source}${detail}`;
}

function queryString(query) {
  if (!query || typeof query !== "object") return "";
  const text = new URLSearchParams(query).toString();
  return text ? `?${text}` : "";
}

const HISTORY_KINDS = ["mock", "proxy", "proxy-error", "miss"];

export async function history(values = {}) {
  if (values.kind !== undefined && !HISTORY_KINDS.includes(values.kind)) {
    throw new CliError(`--kind 只能是 ${HISTORY_KINDS.join(" / ")}：${values.kind}`);
  }
  const { paths } = resolveCliServiceContextLenient(values.service);
  const running = await detectRunningMockLenient(paths, paths.serviceId);
  if (!running) throw new CliError("mock 未在运行，没有请求历史。", NOT_RUNNING_EXIT_CODE);
  if (running.owner === "other" || running.owner === "other-service") {
    throw new CliError(`这个服务的 mock 没在运行，端口上的是${ownerLabel(running)}。`, NOT_RUNNING_EXIT_CODE);
  }

  const res = await fetch(`${running.url}/__mock/history`).catch(() => null);
  if (!res?.ok) {
    throw new CliError(
      res?.status === 404
        ? "当前运行的 mock 不支持查询历史（旧版 vjtools app），升级 app 或改用 vjtools mock start。"
        : `读取请求历史失败：${res ? `HTTP ${res.status}` : "连接失败"}`,
    );
  }
  // 无损解析：--id / --json 输出里的雪花 ID 不被舍入
  let entries = parseJsonLossless(await res.text());

  if (values.id !== undefined) {
    const entry = entries.find((item) => String(item.id) === String(values.id));
    if (!entry) throw new CliError(`没有 id 为 ${values.id} 的请求（历史只保留最近 300 条）`);
    printJson(entry);
    return 0;
  }

  if (values.kind) entries = entries.filter((entry) => entry.kind === values.kind);
  if (values.path) {
    const needle = values.path.toLowerCase();
    entries = entries.filter((entry) => String(entry.path).toLowerCase().includes(needle));
  }
  entries = entries.slice(-parseLimit(values.limit, 20)).reverse();

  if (values.json) {
    printJson(entries);
    return 0;
  }
  if (!entries.length) {
    console.log("没有符合条件的请求。");
    return 0;
  }
  for (const entry of entries) {
    console.log(
      `#${entry.id} ${clockTime(entry.ts)} ${String(entry.method).padEnd(6)} ${entry.status} ` +
        `${describeSource(entry)} ${entry.durationMs}ms ${entry.path}${queryString(entry.query)}`,
    );
  }
  console.log("— 最新在上；看单条的请求体 / 响应体：vjtools mock history --id <编号>");
  return 0;
}

// ─── reset-sequence ──────────────────────────────────────────────────────────

/** 按次返回的计数清零：所有规则的 sequence 下一次请求都从第 1 项开始 */
export async function resetSequence(values = {}) {
  const { paths } = resolveCliServiceContextLenient(values.service);
  const running = await detectRunningMockLenient(paths, paths.serviceId);
  // 计数只在运行中的 mock 内存里，没在跑就谈不上清零：下次启动本来就从头开始
  if (!running) {
    console.log("mock 未在运行，不用清零：下次启动后按次返回从第 1 项开始。");
    return 0;
  }
  if (running.owner === "other" || running.owner === "other-service") {
    throw new CliError(`这个服务的 mock 没在运行，端口上的是${ownerLabel(running)}。`, NOT_RUNNING_EXIT_CODE);
  }

  const res = await fetch(`${running.url}/__mock/sequence/reset`, { method: "POST" }).catch(() => null);
  if (!res?.ok) {
    throw new CliError(
      res?.status === 404
        ? "当前运行的 mock 不支持按次返回（旧版本），用 vjtools mock restart 换成新版本。"
        : `清零失败：${res ? `HTTP ${res.status}` : "连接失败"}`,
    );
  }
  console.log("✔ 已清零：所有规则的按次返回下一次请求从第 1 项开始");
  return 0;
}
