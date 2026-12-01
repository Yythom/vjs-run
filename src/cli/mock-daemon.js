// mock 进程生命周期：serve（前台）/ start（后台守护）/ stop / restart / status / logs / ls。
//
// 每个 mock 服务独立运行一个后台进程（`vjtools mock serve --daemon --service <id>`），
// 各自拥有独立的规则、场景、历史、日志与运行记录。vjtools mock start 和 app 的「启动」
// 按钮都通过 startDaemon 拉起它，app 再订阅各自的 /__mock/events 做界面。

import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import chokidar from "chokidar";
import { startMockServer } from "../mock/server.js";
import { clearMockHistory, getMockHistory, recordMockRequest } from "../mock/history.js";
import { seedMockAssets } from "../mock/seed-assets.js";
import {
  clearMockRuntime,
  fetchMockHealth,
  findLiveMockRuntime,
  isPidAlive,
  isWildcardHost,
  mockBaseUrl,
  mockLanUrls,
  readMockRuntime,
  writeMockRuntime,
} from "../mock/runtime.js";
import { DEFAULT_MOCK_SERVICE_ID, normalizeMockServiceId } from "../mock/service-id.js";
import { cliPaths, resolveUserDataDir } from "./user-data.js";
import {
  MOCK_RESTART_FIELDS,
  addMockServiceConfig,
  assertSpecReady,
  listMockServices,
  readMockConfig,
  removeMockServiceConfig,
  resolveMockService,
  setDefaultMockServiceConfig,
} from "./config.js";
import { CliError, clockTime, cliVersion, printJson, sleep } from "./util.js";

const CLI_ENTRY = fileURLToPath(new URL("./index.js", import.meta.url));
// 重启也要重新加载 spec，和首次启动用同一个上限
const START_TIMEOUT_MS = 60_000;
const STOP_TIMEOUT_MS = 5_000;

export const NOT_RUNNING_EXIT_CODE = 3;

/**
 * owner=cli 是后台进程（startedBy 区分谁拉起的）；app / unknown 是旧版 app 在进程内跑的；
 * other-service 是同一数据目录的另一个 mock 服务；
 * other 是另一个数据目录（VJTOOLS_USER_DATA_DIR 隔离环境等）的后台进程，恰好配了同一个端口
 */
export function ownerLabel(running) {
  if (running.owner === "cli") {
    if (running.startedBy === "app") return "vjtools app（后台进程）";
    return running.logFile === null
      ? "命令行（vjtools mock serve 前台运行）"
      : "命令行（vjtools mock start）";
  }
  if (running.owner === "app") return "旧版 vjtools app（在 app 进程里运行）";
  if (running.owner === "other-service") {
    return `另一个 Mock 服务（${running.serviceId || "未知"}）`;
  }
  if (running.owner === "other") return `另一个数据目录的 vjtools（${running.userDataDir}）`;
  return "未知来源（端口上有 mock，但没有运行记录，可能是旧版 vjtools app）";
}

/** 别的数据目录的 mock 怎么停：给出当前平台能直接跑的命令 */
export function otherDataDirHint(running) {
  const dir = running.userDataDir;
  const svcFlag =
    running.serviceId && running.serviceId !== DEFAULT_MOCK_SERVICE_ID
      ? ` --service ${running.serviceId}`
      : "";
  const command =
    process.platform === "win32"
      ? `$env:VJTOOLS_USER_DATA_DIR='${dir}'; vjtools mock stop${svcFlag}; Remove-Item Env:VJTOOLS_USER_DATA_DIR`
      : `VJTOOLS_USER_DATA_DIR='${dir}' vjtools mock stop${svcFlag}`;
  return `它属于另一个数据目录，请在那边操作：${command}`;
}

// 同一个规则文件才是同一个服务的实例（/tmp 与 /private/tmp 这类软链按真实路径比）
function sameFile(a, b) {
  if (!a || !b) return false;
  try {
    return fs.realpathSync(a) === fs.realpathSync(b);
  } catch {
    return path.resolve(a) === path.resolve(b);
  }
}

function isInsideDir(filePath, dirPath) {
  if (!filePath || !dirPath) return false;
  let realFile;
  let realDir;
  try {
    realFile = fs.realpathSync(filePath);
  } catch {
    realFile = path.resolve(filePath);
  }
  try {
    realDir = fs.realpathSync(dirPath);
  } catch {
    realDir = path.resolve(dirPath);
  }
  const rel = path.relative(realDir, realFile);
  return Boolean(rel && !rel.startsWith("..") && !path.isAbsolute(rel));
}

/** 解析 CLI 命令针对的 mock 服务与路径 */
export function resolveCliServiceContext(serviceSelector, userDataDir = resolveUserDataDir()) {
  const base = cliPaths(userDataDir, DEFAULT_MOCK_SERVICE_ID);
  const { service } = resolveMockService(base.configFile, serviceSelector);
  const paths = cliPaths(userDataDir, service.id);
  return { service, paths };
}

/**
 * 宽松解析：config.json 写坏时仍能拿到 paths，保证 stop / logs / history 可工作。
 * 若用户显式传了 --service，就按原样当成 serviceId 拼路径。
 */
export function resolveCliServiceContextLenient(serviceSelector, userDataDir = resolveUserDataDir()) {
  try {
    const { service, paths } = resolveCliServiceContext(serviceSelector, userDataDir);
    return { service, paths };
  } catch (err) {
    // 明确说「未找到服务 / 同名冲突 / 空 --service」的错误不能吞掉，只有 config.json 读坏了才降级
    if (
      err instanceof CliError &&
      /未找到 Mock 服务|存在多个同名|--service 不能为空/.test(err.message)
    ) {
      throw err;
    }
    const rawId =
      serviceSelector || process.env.VJTOOLS_MOCK_SERVICE || DEFAULT_MOCK_SERVICE_ID;
    const sid = normalizeMockServiceId(rawId);
    return { service: null, paths: cliPaths(userDataDir, sid) };
  }
}

/**
 * 当前在跑的 mock：优先看本服务的运行记录；没有记录但配置端口上有 mock 也算（owner=unknown）。
 * @param {object} paths cliPaths(userDataDir, serviceId)
 * @param {object|null} config 读不出配置时传 null：只看运行记录，不探测端口
 */
export async function detectRunningMock(paths, config) {
  const live = await findLiveMockRuntime(paths.mockAssetsDir);
  if (live) return live;
  if (!config) return null;
  const url = mockBaseUrl(config.host, config.port);
  const health = await fetchMockHealth(url);
  if (!health) return null;
  if (health.owner === "cli" && isPidAlive(health.pid)) {
    if (sameFile(health.mockRulesFile, paths.rulesFile)) {
      const { pid, startedBy, logFile = null, version, serviceId } = health;
      return {
        owner: "cli",
        serviceId: serviceId || paths.serviceId,
        pid,
        startedBy,
        logFile,
        version,
        host: config.host,
        port: config.port,
        url,
        health,
      };
    }
    if (isInsideDir(health.mockRulesFile, paths.userDataDir)) {
      return {
        owner: "other-service",
        serviceId: health.serviceId || "unknown",
        pid: health.pid,
        url,
        health,
      };
    }
    const userDataDir =
      health.userDataDir || path.dirname(path.dirname(String(health.mockRulesFile || "")));
    return {
      owner: "other",
      pid: health.pid,
      serviceId: health.serviceId || DEFAULT_MOCK_SERVICE_ID,
      userDataDir,
      url,
      health,
    };
  }
  return { owner: "unknown", pid: health.pid ?? null, url, health };
}

/**
 * 只是找在跑的进程（stop / logs / history）时用：config.json 写坏了也不能罢工
 */
export function detectRunningMockLenient(paths, serviceId = paths.serviceId) {
  let config = null;
  try {
    config = readMockConfig(paths.configFile, serviceId);
  } catch {
    // 坏配置：只看运行记录
  }
  return detectRunningMock(paths, config);
}

function portInUseMessage(port, serviceId) {
  const finder =
    process.platform === "win32"
      ? `netstat -ano | findstr :${port}`
      : `lsof -nP -iTCP:${port} -sTCP:LISTEN`;
  const svcFlag =
    serviceId && serviceId !== DEFAULT_MOCK_SERVICE_ID ? ` --service ${serviceId}` : "";
  return (
    `端口 ${port} 已被占用。\n` +
    `  · 查看占用者：${finder}\n` +
    `  · 或换个端口：vjtools mock config${svcFlag} --port <端口>`
  );
}

// ─── serve：前台运行（start 拉起的守护进程也是它）──────────────────────────────

export async function serve({ daemon = false, service: serviceSelector } = {}) {
  const { service: initialService, paths } = resolveCliServiceContext(serviceSelector);
  const serviceId = initialService.id;
  const { rulesFile, dataDir } = seedMockAssets(paths.userDataDir, serviceId);

  const existing = await detectRunningMock(paths, initialService);
  if (existing?.owner === "other") {
    const svcFlag =
      serviceId && serviceId !== DEFAULT_MOCK_SERVICE_ID ? ` --service ${serviceId}` : "";
    throw new CliError(
      `端口 ${initialService.port} 被${ownerLabel(existing)}的 mock 占用了。\n` +
        `  · ${otherDataDirHint(existing)}\n  · 或换个端口：vjtools mock config${svcFlag} --port <端口>`,
    );
  }
  if (existing?.owner === "other-service") {
    throw new CliError(
      `端口 ${initialService.port} 已被${ownerLabel(existing)}占用。\n` +
        `  · 先停止它：vjtools mock stop --service ${existing.serviceId}\n` +
        `  · 或换个端口：vjtools mock config --service ${serviceId} --port <端口>`,
    );
  }
  if (existing) {
    throw new CliError(
      `mock 已在运行：${existing.url}（${ownerLabel(existing)}，pid ${existing.pid ?? "?"}）`,
    );
  }

  const subscribers = new Set();
  const emit = (event, data) => {
    for (const send of subscribers) {
      try {
        send(event, data);
      } catch {
        // 订阅方断开时的写失败不影响其它订阅方
      }
    }
  };
  const subscribe = (send) => {
    subscribers.add(send);
    return () => subscribers.delete(send);
  };
  const log = (message) => {
    const line = `${clockTime()} ${message}`;
    console.log(line);
    emit("log", line);
  };
  let service = null;
  let current = null;
  const identity = {
    owner: "cli",
    serviceId,
    userDataDir: paths.userDataDir,
    logFile: daemon ? paths.logFile : null,
    version: cliVersion().version,
    startedBy: process.env.VJTOOLS_STARTED_BY === "app" ? "app" : "cli",
  };

  const startServer = async () => {
    const config = readMockConfig(paths.configFile, serviceId);
    assertSpecReady(config);
    try {
      service = await startMockServer({
        specPath: config.specPath,
        host: config.host,
        port: config.port,
        serviceAddress: config.serviceAddress,
        mockDataDir: dataDir,
        mockRulesFile: rulesFile,
        backendBaseUrl: config.backendBaseUrl,
        mockAll: config.mockAll,
        onLog: log,
        onRecord: (entry) => emit("request", recordMockRequest(entry)),
        getHistory: getMockHistory,
        clearHistory: clearMockHistory,
        subscribe,
        identity,
      });
    } catch (err) {
      if (err?.code === "EADDRINUSE") throw new CliError(portInUseMessage(config.port, serviceId));
      throw err;
    }
    current = config;
    log(
      `✔ mock 已启动 ${mockBaseUrl(config.host, config.port)}（${service.routes.length} 条路由，${service.sources.length} 个 spec 文件）`,
    );
    log(`  服务    ${config.name}（${serviceId}）`);
    log(`  spec    ${config.specPath}`);
    log(`  后端    ${config.backendBaseUrl || "(未配置，未命中 mock 的接口返回 404/502)"}`);
    log(`  规则    ${rulesFile}`);
    writeMockRuntime(paths.mockAssetsDir, {
      ...identity,
      pid: process.pid,
      host: config.host,
      port: config.port,
    });
  };

  const stopServer = async () => {
    if (!service) return;
    const { server, watchers } = service;
    service = null;
    await Promise.allSettled(watchers.map((w) => w.close()));
    await new Promise((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections?.();
    });
  };

  let configWatcher = null;
  let exiting = false;
  const shutdown = async (code) => {
    if (exiting) return;
    exiting = true;
    await configWatcher?.close().catch(() => {});
    await stopServer();
    clearMockRuntime(paths.mockAssetsDir, process.pid);
    log(code === 0 ? "■ mock 已停止" : "■ mock 异常退出");
    process.exit(code);
  };

  await startServer();

  // config.json 里影响「当前服务」的字段变了才自动重启；改其它服务不会打断本服务。
  let restartChain = Promise.resolve();
  configWatcher = chokidar.watch(paths.configFile, {
    ignoreInitial: true,
    awaitWriteFinish: { stabilityThreshold: 200, pollInterval: 50 },
  });
  configWatcher.on("all", () => {
    restartChain = restartChain.then(async () => {
      if (exiting) return;
      // 原子覆盖或编辑器临时删建期间文件可能短暂不存在，此时不误判为服务被移除
      if (!fs.existsSync(paths.configFile)) return;
      let next;
      try {
        next = readMockConfig(paths.configFile, serviceId);
      } catch (err) {
        if (err instanceof CliError && /未找到 Mock 服务/.test(err.message)) {
          log(`■ 服务「${serviceId}」已从配置中移除，停止 mock`);
          await shutdown(0);
          return;
        }
        log(`⚠ 读取 config.json 失败，忽略本次变更：${err.message}`);
        return;
      }
      const changed = MOCK_RESTART_FIELDS.filter((key) => next[key] !== current?.[key]);
      if (!changed.length) return;
      log(`⚙ 配置变更（${changed.join(", ")}），重启 mock`);
      await stopServer();
      try {
        await startServer();
      } catch (err) {
        log(`✗ 重启失败：${err.message}`);
        await shutdown(1);
      }
    });
  });
  configWatcher.on("error", (err) => log(`⚠ config watcher：${err?.message || err}`));

  // 补查一次：若在 startServer 加载 spec 期间服务已被从 config.json 删除，立即停机避免留孤儿
  if (fs.existsSync(paths.configFile)) {
    try {
      readMockConfig(paths.configFile, serviceId);
    } catch (err) {
      if (err instanceof CliError && /未找到 Mock 服务/.test(err.message)) {
        log(`■ 服务「${serviceId}」已从配置中移除，停止 mock`);
        await shutdown(0);
        return;
      }
    }
  }

  process.on("SIGINT", () => shutdown(0));
  process.on("SIGTERM", () => shutdown(0));
  process.on("uncaughtException", (err) => {
    log(`✗ ${err?.stack || err}`);
    shutdown(1);
  });
  if (!daemon) log("Ctrl+C 停止");
}

// ─── start：后台启动 ─────────────────────────────────────────────────────────

function tailText(file, lines) {
  try {
    return fs.readFileSync(file, "utf8").trimEnd().split("\n").slice(-lines).join("\n");
  } catch {
    return "";
  }
}

function printRunning(running, service) {
  console.log(`● mock 运行中 ${running.url}  [${service.name}（${service.id}）]`);
  if (running.host && isWildcardHost(running.host)) {
    console.log(`  监听      ${running.host}:${running.port}（所有网卡）`);
    for (const url of mockLanUrls(running.host, running.port)) console.log(`  局域网    ${url}`);
  }
  console.log(`  启动方式  ${ownerLabel(running)}`);
  if (running.pid) console.log(`  pid       ${running.pid}`);
  if (running.health) {
    console.log(`  路由      ${running.health.routes} 条（${running.health.files} 个 spec 文件）`);
    console.log(`  后端      ${running.health.backendBaseUrl || "(未配置)"}`);
  }
  if (running.startedAt) console.log(`  启动时间  ${new Date(running.startedAt).toLocaleString("zh-CN")}`);
  if (running.logFile) console.log(`  日志      ${running.logFile}`);
}

export async function startDaemon({
  paths: givenPaths,
  serviceId: givenServiceId,
  execPath = process.execPath,
  env = process.env,
} = {}) {
  let paths = givenPaths;
  let serviceId = givenServiceId;
  if (!paths) {
    const resolved = resolveCliServiceContext(serviceId);
    paths = resolved.paths;
    serviceId = resolved.service.id;
  } else {
    serviceId = normalizeMockServiceId(serviceId || paths.serviceId);
  }
  seedMockAssets(paths.userDataDir, serviceId);
  return withStartLock(paths, async () => {
    const config = readMockConfig(paths.configFile, serviceId);
    const running = await detectRunningMock(paths, config);
    if (running?.owner === "other") {
      const svcFlag =
        serviceId && serviceId !== DEFAULT_MOCK_SERVICE_ID ? ` --service ${serviceId}` : "";
      throw new CliError(
        `端口 ${config.port} 被${ownerLabel(running)}的 mock 占用了。\n` +
          `  · ${otherDataDirHint(running)}\n  · 或换个端口：vjtools mock config${svcFlag} --port <端口>`,
      );
    }
    if (running?.owner === "other-service") {
      throw new CliError(
        `端口 ${config.port} 已被${ownerLabel(running)}占用。\n` +
          `  · 先停止它：vjtools mock stop --service ${running.serviceId}\n` +
          `  · 或换个端口：vjtools mock config --service ${serviceId} --port <端口>`,
      );
    }
    if (running) return { status: "already", running };
    assertSpecReady(config);
    return spawnDaemon(paths, serviceId, execPath, env);
  });
}

async function withStartLock(paths, fn) {
  const lockFile = path.join(paths.mockAssetsDir, "mock-starting.lock");
  const deadline = Date.now() + START_TIMEOUT_MS + 5_000;
  for (;;) {
    if (tryCreateLock(lockFile)) break;
    let holder;
    let ageMs;
    try {
      holder = Number(fs.readFileSync(lockFile, "utf8"));
      ageMs = Date.now() - fs.statSync(lockFile).mtimeMs;
    } catch {
      continue;
    }
    const stale = Number.isInteger(holder) && holder > 0 ? !isPidAlive(holder) : ageMs > 2_000;
    if (stale || ageMs > START_TIMEOUT_MS + 5_000) {
      fs.rmSync(lockFile, { force: true });
      continue;
    }
    if (Date.now() > deadline) throw new CliError(`等待另一个 mock 启动操作超时（pid ${holder}）`);
    await sleep(200);
  }
  try {
    return await fn();
  } finally {
    fs.rmSync(lockFile, { force: true });
  }
}

let lockTmpSeq = 0;

function tryCreateLock(lockFile) {
  const tmp = `${lockFile}.${process.pid}.${++lockTmpSeq}`;
  fs.writeFileSync(tmp, String(process.pid));
  let created = false;
  try {
    fs.linkSync(tmp, lockFile);
    created = true;
  } catch (err) {
    if (err.code !== "EEXIST") throw err;
  } finally {
    fs.rmSync(tmp, { force: true });
  }
  return created;
}

async function spawnDaemon(paths, serviceId, execPath, env) {
  fs.mkdirSync(path.dirname(paths.logFile), { recursive: true });
  const fd = fs.openSync(paths.logFile, "w");
  // 始终显式传 --service：当 defaultMockServiceId 被切到非 default 服务时，
  // 启动 default 服务如果不带 --service default，子进程会错启成新的默认服务
  const args = [CLI_ENTRY, "mock", "serve", "--daemon", "--service", serviceId];
  const child = spawn(execPath, args, {
    detached: true,
    stdio: ["ignore", fd, fd],
    env,
    windowsHide: true,
  });
  fs.closeSync(fd);
  let exited = false;
  let spawnError = null;
  child.on("exit", () => {
    exited = true;
  });
  child.on("error", (err) => {
    spawnError = err;
    exited = true;
  });
  child.unref();

  const deadline = Date.now() + START_TIMEOUT_MS;
  while (Date.now() < deadline) {
    await sleep(200);
    if (spawnError) throw new CliError(`mock 启动失败：无法运行 ${execPath}（${spawnError.message}）`);
    if (exited) {
      throw new CliError(`mock 启动失败：\n${tailText(paths.logFile, 20) || "(没有日志输出)"}`);
    }
    const info = readMockRuntime(paths.mockAssetsDir);
    if (info?.pid !== child.pid) continue;
    const health = await fetchMockHealth(info.url);
    if (health?.pid === child.pid) return { status: "started", running: { ...info, health } };
  }
  const svcFlag =
    serviceId && serviceId !== DEFAULT_MOCK_SERVICE_ID ? ` --service ${serviceId}` : "";
  throw new CliError(
    `等待 mock 启动超时（${START_TIMEOUT_MS / 1000}s），进程 pid ${child.pid} 可能仍在加载。\n` +
      `  · 查看日志：vjtools mock logs${svcFlag}\n  · 放弃：kill ${child.pid}`,
  );
}

export async function start({ service: serviceSelector } = {}) {
  const { service, paths } = resolveCliServiceContext(serviceSelector);
  const { status, running } = await startDaemon({ paths, serviceId: service.id });
  console.log(status === "already" ? "mock 已经在运行，无需重复启动。" : "✔ mock 已在后台启动");
  printRunning(running, service);
  return 0;
}

// ─── stop / restart ──────────────────────────────────────────────────────────

export async function stopDaemon({ paths: givenPaths, serviceId: givenServiceId } = {}) {
  let paths = givenPaths;
  let serviceId = givenServiceId;
  if (!paths) {
    const resolved = resolveCliServiceContextLenient(serviceId);
    paths = resolved.paths;
    serviceId = paths.serviceId;
  } else {
    serviceId = normalizeMockServiceId(serviceId || paths.serviceId);
  }
  const running = await detectRunningMockLenient(paths, serviceId);
  if (!running) return { status: "not-running" };
  if (running.owner !== "cli") return { status: "foreign", running };

  killQuietly(running.pid, "SIGTERM");
  const deadline = Date.now() + STOP_TIMEOUT_MS;
  while (isPidAlive(running.pid) && Date.now() < deadline) await sleep(100);
  if (isPidAlive(running.pid)) {
    killQuietly(running.pid, "SIGKILL");
    await sleep(200);
  }
  clearMockRuntime(paths.mockAssetsDir, running.pid);
  return { status: "stopped", pid: running.pid };
}

function killQuietly(pid, signal) {
  try {
    process.kill(pid, signal);
  } catch (err) {
    if (err.code !== "ESRCH") throw err;
  }
}

export async function stop({ service: serviceSelector } = {}) {
  const { paths } = resolveCliServiceContextLenient(serviceSelector);
  const result = await stopDaemon({ paths, serviceId: paths.serviceId });
  if (result.status === "not-running") {
    console.log("mock 未在运行。");
    return 0;
  }
  if (result.status === "foreign") {
    const { running } = result;
    if (running.owner === "other") {
      throw new CliError(
        `端口上的 mock 不是这个数据目录的（${running.url}）。${otherDataDirHint(running)}`,
      );
    }
    if (running.owner === "other-service") {
      throw new CliError(
        `端口上的 mock 属于${ownerLabel(running)}（${running.url}），请用 --service ${running.serviceId} 停止。`,
      );
    }
    throw new CliError(
      `这个 mock 是由${ownerLabel(running)}启动的（${running.url}），请在 vjtools app 里停止。`,
    );
  }
  console.log(`✔ mock 已停止（pid ${result.pid}）`);
  return 0;
}

export async function restart({ service: serviceSelector } = {}) {
  const { service } = resolveCliServiceContext(serviceSelector);
  assertSpecReady(service);
  await stop({ service: service.id });
  return start({ service: service.id });
}

export async function waitForDaemonRestart({ paths = cliPaths(), running }) {
  const svcFlag =
    paths.serviceId && paths.serviceId !== DEFAULT_MOCK_SERVICE_ID
      ? ` --service ${paths.serviceId}`
      : "";
  const deadline = Date.now() + START_TIMEOUT_MS;
  while (Date.now() < deadline) {
    await sleep(200);
    if (!isPidAlive(running.pid)) {
      const log = running.logFile ? tailText(running.logFile, 6) : "";
      throw new CliError(
        `配置已写入，但 mock 按新配置重启失败，已退出${log ? `：\n${log}` : "（原因见运行 vjtools mock serve 的终端）"}\n` +
          `  改好配置后重新启动：vjtools mock start${svcFlag}`,
      );
    }
    const info = readMockRuntime(paths.mockAssetsDir);
    if (info?.pid !== running.pid || info.startedAt === running.startedAt) continue;
    const health = await fetchMockHealth(info.url);
    if (health?.pid === running.pid) return { ...info, health };
  }
  throw new CliError(
    `配置已写入，但 ${START_TIMEOUT_MS / 1000}s 内没等到 mock 按新配置重启完成。\n  · 查看日志：vjtools mock logs${svcFlag}`,
  );
}

// ─── status / ls ─────────────────────────────────────────────────────────────

export async function status({ json = false, service: serviceSelector } = {}) {
  const { service: config, paths } = resolveCliServiceContext(serviceSelector);
  const found = await detectRunningMock(paths, config);
  const occupiedBy =
    found?.owner === "other" || found?.owner === "other-service" ? found : null;
  const running = occupiedBy ? null : found;

  if (json) {
    printJson({
      serviceId: config.id,
      serviceName: config.name,
      running: Boolean(running),
      occupiedBy: occupiedBy ? ownerLabel(occupiedBy) : null,
      owner: running?.owner ?? null,
      startedBy: running?.startedBy ?? null,
      pid: running?.pid ?? null,
      url: running?.url ?? mockBaseUrl(config.host, config.port),
      host: running ? running.host ?? null : config.host,
      lanUrls: running?.host ? mockLanUrls(running.host, running.port) : [],
      routes: running?.health?.routes ?? null,
      files: running?.health?.files ?? null,
      backendBaseUrl: running ? running.health?.backendBaseUrl ?? null : config.backendBaseUrl || null,
      mockAll: running ? running.health?.mockAll ?? null : config.mockAll,
      startedAt: running?.startedAt ?? null,
      logFile: running?.logFile ?? null,
      specPath: config.specPath || null,
      rulesFile: paths.rulesFile,
      configFile: paths.configFile,
    });
  } else if (running) {
    printRunning(running, config);
  } else if (occupiedBy) {
    console.log(`○ mock 未运行；配置的端口 ${config.port} 被${ownerLabel(occupiedBy)}占用`);
    const svcFlag =
      config.id && config.id !== DEFAULT_MOCK_SERVICE_ID ? ` --service ${config.id}` : "";
    if (occupiedBy.owner === "other") {
      console.log(`  ${otherDataDirHint(occupiedBy)}，或换个端口：vjtools mock config${svcFlag} --port <端口>`);
    } else {
      console.log(`  停止它：vjtools mock stop --service ${occupiedBy.serviceId}，或换个端口`);
    }
  } else {
    const svcFlag =
      config.id && config.id !== DEFAULT_MOCK_SERVICE_ID ? ` --service ${config.id}` : "";
    console.log(`○ mock 未运行（配置地址 ${mockBaseUrl(config.host, config.port)}）`);
    console.log(`  启动：vjtools mock start${svcFlag}`);
  }
  return running ? 0 : NOT_RUNNING_EXIT_CODE;
}

export async function listServices({ json = false } = {}) {
  const userDataDir = resolveUserDataDir();
  const basePaths = cliPaths(userDataDir, DEFAULT_MOCK_SERVICE_ID);
  const { services, defaultServiceId } = listMockServices(basePaths.configFile);
  const rows = await Promise.all(
    services.map(async (svc) => {
      const paths = cliPaths(userDataDir, svc.id);
      const found = await detectRunningMock(paths, svc);
      const occupiedBy =
        found?.owner === "other" || found?.owner === "other-service" ? found : null;
      const running = occupiedBy ? null : found;
      return {
        id: svc.id,
        name: svc.name,
        isDefault: svc.id === defaultServiceId,
        running: Boolean(running),
        occupiedBy: occupiedBy ? ownerLabel(occupiedBy) : null,
        pid: running?.pid ?? null,
        url: running?.url ?? mockBaseUrl(svc.host, svc.port),
        port: svc.port,
        backendBaseUrl: svc.backendBaseUrl || null,
        mockAll: svc.mockAll,
        specPath: svc.specPath || null,
        rulesFile: paths.rulesFile,
      };
    }),
  );
  if (json) {
    printJson({ defaultServiceId, services: rows });
    return 0;
  }
  for (const r of rows) {
    const dot = r.running ? "●" : "○";
    const def = r.isDefault ? " [默认]" : "";
    const state = r.running
      ? `运行中 (pid ${r.pid})`
      : r.occupiedBy
        ? `未启动（端口被${r.occupiedBy}占用）`
        : "未启动";
    const backend = r.mockAll ? "全量 mock" : r.backendBaseUrl || "未配后端";
    console.log(`${dot} ${r.id.padEnd(16)} ${r.name}${def}  ${r.url}  ${state}  ${backend}`);
  }
  return 0;
}

// ─── add / rm / use（多服务管理基层：CLI 命令与 app 主进程共用）────────────────

export function addMockService({ userDataDir = resolveUserDataDir(), ...options } = {}) {
  const basePaths = cliPaths(userDataDir, DEFAULT_MOCK_SERVICE_ID);
  const { service, defaultServiceId } = addMockServiceConfig(basePaths.configFile, options);
  seedMockAssets(userDataDir, service.id);
  return { service, defaultServiceId, paths: cliPaths(userDataDir, service.id) };
}

export async function removeMockService({ userDataDir = resolveUserDataDir(), service: serviceSelector } = {}) {
  const basePaths = cliPaths(userDataDir, DEFAULT_MOCK_SERVICE_ID);
  const { service: target, services, defaultServiceId: prevDefaultId } = resolveMockService(
    basePaths.configFile,
    serviceSelector,
  );
  if (services.length <= 1) {
    throw new CliError("至少需要保留一个 Mock 服务");
  }
  const targetPaths = cliPaths(userDataDir, target.id);
  const stopResult = await stopDaemon({ paths: targetPaths, serviceId: target.id });
  const { removed, defaultServiceId } = removeMockServiceConfig(basePaths.configFile, target.id);
  // 仅清理非默认服务的专属子目录，绝不误删根 mock-assets/
  if (removed.id !== DEFAULT_MOCK_SERVICE_ID) {
    fs.rmSync(targetPaths.mockAssetsDir, { recursive: true, force: true });
    fs.rmSync(targetPaths.logFile, { force: true });
  }
  return {
    removed,
    defaultServiceId,
    defaultChanged: prevDefaultId !== defaultServiceId,
    stopped: stopResult.status === "stopped",
  };
}

export function useMockService({ userDataDir = resolveUserDataDir(), service: serviceSelector } = {}) {
  const basePaths = cliPaths(userDataDir, DEFAULT_MOCK_SERVICE_ID);
  const { service, changed } = setDefaultMockServiceConfig(basePaths.configFile, serviceSelector);
  return { defaultServiceId: service.id, service, changed };
}

export async function addService(nameArg, opts = {}) {
  const name = opts.name !== undefined ? opts.name : nameArg;
  const { service, defaultServiceId, paths } = addMockService({
    ...opts,
    name,
    setDefault: Boolean(opts.default),
  });
  if (opts.json) {
    printJson({
      service,
      defaultServiceId,
      configFile: paths.configFile,
      rulesFile: paths.rulesFile,
    });
    return 0;
  }
  console.log(`✔ 已新建 Mock 服务：${service.name}（${service.id}）`);
  console.log(`  地址      ${mockBaseUrl(service.host, service.port)}`);
  console.log(`  规则文件  ${paths.rulesFile}`);
  if (defaultServiceId === service.id) console.log("  已设为默认服务");
  console.log(`  启动：vjtools mock start --service ${service.id}`);
  return 0;
}

export async function removeService(serviceSelector, opts = {}) {
  const result = await removeMockService({ service: serviceSelector });
  if (opts.json) {
    printJson(result);
    return 0;
  }
  console.log(`✔ 已删除 Mock 服务：${result.removed.name}（${result.removed.id}）`);
  if (result.stopped) console.log("  已停止对应的后台进程");
  if (result.defaultChanged) console.log(`  默认服务已切换为：${result.defaultServiceId}`);
  return 0;
}

export async function useService(serviceSelector, opts = {}) {
  const result = useMockService({ service: serviceSelector });
  if (opts.json) {
    printJson(result);
    return 0;
  }
  console.log(
    result.changed
      ? `✔ 默认服务已切换为：${result.service.name}（${result.service.id}）`
      : `默认服务已经是：${result.service.name}（${result.service.id}）`,
  );
  return 0;
}

// ─── logs ────────────────────────────────────────────────────────────────────

export async function logs({ lines = 50, follow = false, service: serviceSelector } = {}) {
  const { paths } = resolveCliServiceContextLenient(serviceSelector);
  const running = await detectRunningMockLenient(paths, paths.serviceId);
  if (running?.owner === "other") {
    console.log(`当前端口上的 mock 属于${ownerLabel(running)}，日志在那个数据目录的 logs/ 下。`);
    return 0;
  }
  if (running?.owner === "other-service") {
    console.log(`当前端口上的 mock 属于${ownerLabel(running)}，请用 --service ${running.serviceId} 查看日志。`);
    return 0;
  }
  if (running && running.owner !== "cli") {
    console.log(`当前 mock 由${ownerLabel(running)}运行，日志在 app 的 mock 面板里。`);
    return 0;
  }
  if (running && !running.logFile) {
    console.log("当前 mock 在前台运行（vjtools mock serve），日志直接输出在它所在的终端里。");
    return 0;
  }
  const logFile = running?.logFile || paths.logFile;
  if (!fs.existsSync(logFile)) {
    console.log("暂无日志（只有 vjtools mock start 后台启动的 mock 会写日志文件）。");
    return 0;
  }

  const text = tailText(logFile, lines);
  if (text) console.log(text);
  if (!follow) return 0;

  let offset = fs.statSync(logFile).size;
  const onChange = (curr) => {
    if (curr.size < offset) offset = 0;
    if (curr.size === offset) return;
    const stream = fs.createReadStream(logFile, { start: offset, end: curr.size - 1 });
    offset = curr.size;
    stream.pipe(process.stdout, { end: false });
  };
  fs.watchFile(logFile, { interval: 300 }, onChange);
  await new Promise((resolve) => {
    const done = () => {
      fs.unwatchFile(logFile, onChange);
      process.removeListener("SIGINT", done);
      process.removeListener("SIGTERM", done);
      resolve();
    };
    process.once("SIGINT", done);
    process.once("SIGTERM", done);
  });
  return 0;
}
