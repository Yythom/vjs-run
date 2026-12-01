// app 作为 mock 后台进程的客户端：按 serviceId 独立管理启动 / 停止 / 接上 / 断线重连。
//
// 每个 mock 服务对应一个独立的后台进程（`vjtools mock serve --daemon --service <id>`），
// 各自拥有独立的规则、场景、历史、日志与运行记录。app 用自带的 Electron（ELECTRON_RUN_AS_NODE）
// 拉起它们，再各自订阅 `/__mock/events`，把事件转成 process-status / process-log / mock-request。
//
// app 退出时只断开订阅、不停后台进程——AI / 终端还在用，下次打开 app 直接接上。
//
// 不 import electron：userData 由 mockRulesFile（固定在 <userData>/mock-assets/ 下）推出来，
// 方便在纯 node 里测。

import fs from "node:fs";
import path from "node:path";
import { TextDecoder } from "node:util";
import { getConfig } from "../config/store.js";
import { sendLog, sendMockRequest, sendStatus } from "../ui-channel.js";
import { parseJsonLossless } from "./json-lossless.js";
import { handleRecordedEntry } from "./recorder.js";
import { findLiveMockRuntime, isPidAlive } from "./runtime.js";
import { cliPaths } from "../cli/user-data.js";
import { toMockConfig } from "../cli/config.js";
import { detectRunningMock, otherDataDirHint, ownerLabel, startDaemon, stopDaemon } from "../cli/mock-daemon.js";
import {
  DEFAULT_MOCK_SERVICE_ID,
  MOCK_ID,
  findMockService,
  mockPaneId,
  normalizeMockServiceId,
  parseMockPaneId,
} from "./service-id.js";

export { DEFAULT_MOCK_SERVICE_ID, MOCK_ID, mockPaneId };

// 改配置触发的重启要重新加载全部 spec，留足时间
const RECONNECT_TIMEOUT_MS = 60_000;
const RECONNECT_POLL_MS = 300;
// 事件订阅被拒（HTTP 403 等）时的重试退避上限
const REJECTED_RETRY_MAX_MS = 30_000;
const REPLAY_LOG_LINES = 200;

// serviceId -> { serviceId, paneId, status, current, watching, shownLog }
const clients = new Map();

function resolveServiceId(rawId) {
  if (!rawId) {
    return normalizeMockServiceId(
      getConfig().defaultMockServiceId || DEFAULT_MOCK_SERVICE_ID,
    );
  }
  const fromPane = parseMockPaneId(rawId);
  return normalizeMockServiceId(fromPane || rawId);
}

function getClient(rawId) {
  const serviceId = resolveServiceId(rawId);
  let client = clients.get(serviceId);
  if (!client) {
    client = {
      serviceId,
      paneId: mockPaneId(serviceId),
      status: "stopped",
      spawning: false,
      startPromise: null,
      current: null,
      watching: null,
      shownLog: { file: null, offset: 0 },
    };
    clients.set(serviceId, client);
  }
  return client;
}

export function getMockUserDataDir() {
  return path.dirname(path.dirname(getConfig().mockRulesFile));
}

export function daemonPaths(serviceId) {
  return cliPaths(getMockUserDataDir(), resolveServiceId(serviceId));
}

function log(client, message) {
  sendLog(client.paneId, `\x1b[2m${message}\x1b[0m\n`);
}

function setStatus(client, next) {
  if (client.status === next) return;
  client.status = next;
  sendStatus(client.paneId, next);
}

export function isMockRunning(serviceId) {
  return getClient(serviceId).status === "running";
}

export function getRunningMockPaneIds() {
  const ids = [];
  for (const client of clients.values()) {
    if (client.status === "running") ids.push(client.paneId);
  }
  return ids;
}

// ─── 启停 ─────────────────────────────────────────────────────────────────────

export async function startMock(serviceId) {
  const sid = resolveServiceId(serviceId);
  const config = getConfig();
  const service = serviceId
    ? (config.mockServices || []).find((s) => s.id === sid)
    : findMockService(config, sid);
  if (!service) throw new Error(`Mock 服务不存在或已被删除: ${sid}`);
  if (!service.specPath) throw new Error("Mock spec 路径未配置，请到服务设置中填写");
  const client = getClient(service.id);
  // 同一服务并发重复启动时直接复用进行中的 Promise，避免重复拉起、二次 attach 或竞态清空 spawning
  if (client.startPromise) return client.startPromise;

  const task = (async () => {
    client.spawning = true;
    setStatus(client, "starting");
    log(client, `▶ 启动 mock 后台进程（${service.name}）`);
    try {
      const { status: result, running } = await startDaemon({
        paths: daemonPaths(service.id),
        serviceId: service.id,
        execPath: process.execPath,
        env: {
          ...process.env,
          ELECTRON_RUN_AS_NODE: "1",
          VJTOOLS_USER_DATA_DIR: getMockUserDataDir(),
          VJTOOLS_STARTED_BY: "app",
        },
      });
      if (result === "already") log(client, `mock 已在运行（${ownerLabel(running)}），直接接上`);
      attach(client, running);
      return running;
    } catch (err) {
      sendLog(client.paneId, `\x1b[31m✗ Swagger Mock 启动失败: ${err.message}\x1b[0m\n`);
      setStatus(client, "error");
      throw err;
    } finally {
      client.spawning = false;
      client.startPromise = null;
    }
  })();

  client.startPromise = task;
  return task;
}

export async function stopMock(serviceId) {
  const sid = resolveServiceId(serviceId);
  const client = getClient(sid);
  // 若正在启动中，先等本次拉起落定再停，避免刚启动的后台进程成为孤儿
  if (client.startPromise) {
    await client.startPromise.catch(() => {});
  }
  detachMock(sid);
  const result = await stopDaemon({ paths: daemonPaths(sid), serviceId: sid });
  if (result.status === "foreign") {
    if (result.running.owner === "other") {
      throw new Error(`端口上的 mock 不是这个数据目录的。${otherDataDirHint(result.running)}`);
    }
    if (result.running.owner === "other-service") {
      throw new Error(`端口上的 mock 属于另一个服务（${result.running.serviceId}），请在对应服务中停止`);
    }
    attach(client, result.running);
    throw new Error(`端口上的 mock 是${ownerLabel(result.running)}，这里停不了，请在启动它的地方停止`);
  }
  client.current = null;
  sendLog(client.paneId, "\x1b[32m✔ Swagger Mock 已停止\x1b[0m\n");
  setStatus(client, "stopped");
}

async function attachServiceIfRunning(serviceId) {
  const sid = resolveServiceId(serviceId);
  const client = getClient(sid);
  const found = await detectRunningMock(daemonPaths(sid), toMockConfig(getConfig(), sid));
  // 别的数据目录或别的服务占着同一端口：不接上，当作本服务未运行
  const running = found?.owner === "other" || found?.owner === "other-service" ? null : found;
  if (running) attach(client, running);
  return running;
}

/**
 * app 启动时调用：已有后台进程在跑（命令行或上次 app 拉起的）就直接接上。
 * - 传 serviceId 时只接该服务并返回其运行记录；
 * - 不传参数时扫描全部 mockServices 并接上，返回默认服务的运行记录（兼容旧调用方）。
 */
export async function attachIfRunning(serviceId) {
  if (serviceId !== undefined) {
    return attachServiceIfRunning(serviceId);
  }
  const config = getConfig();
  const services = config.mockServices || [];
  const defaultId = config.defaultMockServiceId || DEFAULT_MOCK_SERVICE_ID;
  const settled = await Promise.all(
    services.map(async (svc) => [svc.id, await attachServiceIfRunning(svc.id)]),
  );
  return settled.find(([id]) => id === defaultId)?.[1] ?? null;
}

/**
 * 重新检查某个服务的后台进程。app 开着时在终端 vjtools mock start，靠这里补上。
 * 已经连着的不用查；启动 / 重连中的也不插手。
 * @returns {Promise<{ status: string, running: object|null }>}
 */
export async function refreshMockStatus(serviceId) {
  const sid = resolveServiceId(serviceId);
  const client = getClient(sid);
  if (client.watching || client.spawning) {
    return { status: client.status, running: client.current };
  }
  const running = await attachServiceIfRunning(sid);
  if (!running) setStatus(client, "stopped");
  return {
    status: client.status,
    running: running ? { ...running, ownerLabel: ownerLabel(running) } : null,
  };
}

/** 批量刷新全部配置服务的运行状态（供服务列表页「刷新状态」使用） */
export async function refreshAllMockStatuses() {
  const services = getConfig().mockServices || [];
  const entries = await Promise.all(
    services.map(async (svc) => [svc.id, await refreshMockStatus(svc.id)]),
  );
  return Object.fromEntries(entries);
}

/** 只断开订阅，不停后台进程（app 退出或单个服务停止前用） */
export function detachMock(serviceId) {
  const detachOne = (client) => {
    client.watching?.controller.abort();
    client.watching = null;
    client.current = null;
    // 若是在重连等待期被断开，清回 stopped，避免后续 refreshMockStatus 误卡在 starting
    if (!client.spawning && client.status === "starting") {
      client.status = "stopped";
    }
  };
  if (serviceId !== undefined) {
    const client = clients.get(resolveServiceId(serviceId));
    if (client) detachOne(client);
    return;
  }
  for (const client of clients.values()) {
    detachOne(client);
  }
}

/** 删除服务时彻底清理客户端内存记录 */
export function forgetMockClient(serviceId) {
  const sid = resolveServiceId(serviceId);
  detachMock(sid);
  clients.delete(sid);
}

// ─── 订阅与重连 ───────────────────────────────────────────────────────────────

function attach(client, running) {
  detachMock(client.serviceId);
  const controller = new AbortController();
  client.watching = { controller };
  replayLogFile(client, running.logFile);
  watchLoop(client, running, controller.signal).catch((err) =>
    console.error(`[mock-daemon-client:${client.serviceId}]`, err),
  );
}

function replayLogFile(client, file) {
  if (!file) return;
  let buf;
  try {
    buf = fs.readFileSync(file);
  } catch {
    return;
  }
  const text = buf.toString("utf8").trimEnd().split("\n").slice(-REPLAY_LOG_LINES).join("\n");
  if (text) log(client, text);
  client.shownLog = { file, offset: buf.length };
}

function replayMissedLog(client, file) {
  if (!file) return;
  let buf;
  try {
    buf = fs.readFileSync(file);
  } catch {
    return;
  }
  if (file !== client.shownLog.file || buf.length < client.shownLog.offset) {
    client.shownLog = { file, offset: 0 };
  }
  let start = client.shownLog.offset;
  if (start > 0 && buf[start - 1] !== 0x0a) {
    const next = buf.indexOf(0x0a, start);
    start = next < 0 ? buf.length : next + 1;
  }
  const text = buf.subarray(start).toString("utf8").trimEnd().split("\n").slice(-REPLAY_LOG_LINES).join("\n");
  if (text) log(client, text);
  client.shownLog = { file, offset: buf.length };
}

async function watchLoop(client, initial, signal) {
  let running = initial;
  let rejectedRetryMs = 0;
  while (!signal.aborted) {
    client.current = running;
    setStatus(client, "running");
    const { outcome, httpStatus } = await streamEvents(client, running.url, signal);
    if (signal.aborted) return;
    if (outcome === "rejected") {
      if (!rejectedRetryMs) {
        log(client, `⚠ mock 拒绝了事件订阅（HTTP ${httpStatus}），请求日志、历史推送和录制暂不可用，稍后自动重试`);
      }
      rejectedRetryMs = Math.min(rejectedRetryMs * 2 || 1000, REJECTED_RETRY_MAX_MS);
      await delay(rejectedRetryMs, signal);
      continue;
    }
    rejectedRetryMs = 0;
    if (outcome === "unsupported") {
      log(client, "⚠ 当前 mock 不支持事件推送（旧版本），请求历史和录制暂不可用，重启一次 mock 即可");
      await waitUntilGone(running, signal);
      if (signal.aborted) return;
    }

    setStatus(client, "starting");
    const previous = running;
    running = await waitForMock(client, running, signal);
    if (signal.aborted) return;
    replayMissedLog(client, (running || previous).logFile);
    if (!running) {
      client.current = null;
      client.watching = null;
      sendLog(client.paneId, "\x1b[33m■ mock 后台进程已退出\x1b[0m\n");
      setStatus(client, "stopped");
      return;
    }
  }
}

async function waitForMock(client, previous, signal) {
  const deadline = Date.now() + RECONNECT_TIMEOUT_MS;
  while (!signal.aborted && Date.now() < deadline) {
    await delay(RECONNECT_POLL_MS, signal);
    if (signal.aborted) return null;
    const live = await findLiveMockRuntime(daemonPaths(client.serviceId).mockAssetsDir);
    if (live) return live;
    if (previous.pid && !isPidAlive(previous.pid)) return null;
  }
  return null;
}

function delay(ms, signal) {
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
    function done() {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
  });
}

async function waitUntilGone(running, signal) {
  while (!signal.aborted && (!running.pid || isPidAlive(running.pid))) {
    await delay(2000, signal);
  }
}

async function streamEvents(client, url, signal) {
  let res;
  try {
    res = await fetch(`${url}/__mock/events`, { signal });
  } catch {
    return { outcome: "closed" };
  }
  if (res.status === 404) return { outcome: "unsupported" };
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    return { outcome: "rejected", httpStatus: res.status };
  }
  if (!res.body) return { outcome: "closed" };

  const decoder = new TextDecoder();
  let buffer = "";
  try {
    for await (const chunk of res.body) {
      buffer += decoder.decode(chunk, { stream: true });
      let end;
      while ((end = buffer.indexOf("\n\n")) >= 0) {
        handleEvent(client, buffer.slice(0, end));
        buffer = buffer.slice(end + 2);
      }
    }
  } catch {
    // 主动断开或后台进程退出
  }
  return { outcome: "closed" };
}

function handleEvent(client, block) {
  let event = "message";
  let data = "";
  for (const line of block.split("\n")) {
    if (line.startsWith("event: ")) event = line.slice(7);
    else if (line.startsWith("data: ")) data += line.slice(6);
  }
  if (!data) return;
  let payload;
  try {
    payload = parseJsonLossless(data);
  } catch {
    return;
  }
  if (event === "request") {
    sendMockRequest(payload, client.serviceId);
    handleRecordedEntry(payload, client.serviceId);
  } else if (event === "log") {
    log(client, payload);
    client.shownLog.offset += Buffer.byteLength(String(payload)) + 1;
  }
}

// ─── 请求历史（存在各自后台进程里）────────────────────────────────────────────

export async function fetchMockHistory(serviceId) {
  const sid = resolveServiceId(serviceId);
  const client = getClient(sid);
  // 若该服务由命令行在 app 启动后才拉起，打开历史面板时顺手接上，免得看到空列表
  const target = client.current ?? (await refreshMockStatus(sid)).running;
  if (!target) return [];
  try {
    const res = await fetch(`${target.url}/__mock/history`);
    return res.ok ? parseJsonLossless(await res.text()) : [];
  } catch {
    return [];
  }
}

export async function clearMockHistory(serviceId) {
  const sid = resolveServiceId(serviceId);
  const client = getClient(sid);
  const target = client.current ?? (await refreshMockStatus(sid)).running;
  if (!target) return;
  await fetch(`${target.url}/__mock/history`, { method: "DELETE" }).catch(() => {});
}

export async function resetMockSequence(serviceId) {
  const sid = resolveServiceId(serviceId);
  const client = getClient(sid);
  const target = client.current ?? (await refreshMockStatus(sid)).running;
  if (!target) return;
  const res = await fetch(`${target.url}/__mock/sequence/reset`, { method: "POST" }).catch(() => null);
  if (!res?.ok) throw new Error(`清零失败：${res ? `HTTP ${res.status}` : "连接不上 mock"}`);
}
