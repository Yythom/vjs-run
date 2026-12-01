// 多 Mock 服务并发运行与独立配置测试：node --test scripts/multi-mock-service.test.mjs
//
// 覆盖：
//   1. normalizeConfig 旧配置平滑迁移、多服务归一化、端口冲突拦截
//   2. 同时启动两个独立 Mock 服务（各自 spec / 端口 / 规则 / 历史 / 录制完全隔离）
//   3. 改服务 B 的配置只重启服务 B，不影响运行中的服务 A
//   4. CLI --service 参数（ls / start / stop / status / config / rule set）及端口冲突拦截

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { DEFAULT_CONFIG } from "../src/config/defaults.js";
import { applyFlatMockPatch, normalizeConfig } from "../src/config/normalize.js";
import { nextAvailableMockPort } from "../src/mock/service-id.js";
import { patchServiceConfig } from "../src/cli/config.js";
import { saveConfig } from "../src/config/store.js";
import { addWindow, flushLogs } from "../src/ui-channel.js";
import {
  attachIfRunning,
  clearMockHistory,
  detachMock,
  fetchMockHistory,
  forgetMockClient,
  getRunningMockPaneIds,
  isMockRunning,
  mockPaneId,
  refreshAllMockStatuses,
  startSwaggerMock,
  stopMockService,
} from "../src/mock/service.js";
import { startRecording, stopRecording, writeSceneRules } from "../src/mock/recorder.js";
import { isPidAlive, readMockRuntime } from "../src/mock/runtime.js";
import { cliPaths } from "../src/cli/user-data.js";
import { parseJsonLossless } from "../src/mock/json-lossless.js";

const CLI = fileURLToPath(new URL("../src/cli/index.js", import.meta.url));

const sent = [];
addWindow({
  isDestroyed: () => false,
  webContents: { send: (channel, payload) => sent.push({ channel, payload }) },
});

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

function makeSpec(routePath, title) {
  return {
    openapi: "3.0.0",
    info: { title, version: "1.0.0" },
    paths: {
      [routePath]: {
        get: {
          responses: {
            200: {
              description: "ok",
              content: {
                "application/json": {
                  schema: { type: "object", properties: { from: { type: "string" } } },
                },
              },
            },
          },
        },
      },
    },
  };
}

function runCli(userData, args, stdin, extraEnv = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      env: { ...process.env, VJTOOLS_USER_DATA_DIR: userData, MOCK_RULES_FILE: "", ...extraEnv },
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (chunk) => (out += chunk));
    child.stderr.on("data", (chunk) => (err += chunk));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, out, err }));
    child.stdin.end(stdin ?? "");
  });
}

async function waitFor(check, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    flushLogs();
    if (await check()) return true;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return false;
}

async function setupTwoServices(t) {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), "vjtools-multi-mock-"));
  const specA = path.join(userData, "specs-a");
  const specB = path.join(userData, "specs-b");
  fs.mkdirSync(specA);
  fs.mkdirSync(specB);
  fs.writeFileSync(path.join(specA, "a.json"), JSON.stringify(makeSpec("/api/alpha", "Alpha")));
  fs.writeFileSync(path.join(specB, "b.json"), JSON.stringify(makeSpec("/api/beta", "Beta")));

  const portA = await freePort();
  const portB = await freePort();
  const pathsA = cliPaths(userData, "default");
  const pathsB = cliPaths(userData, "svc-b");

  DEFAULT_CONFIG.mockRulesFile = pathsA.rulesFile;
  DEFAULT_CONFIG.mockDataDir = pathsA.dataDir;

  const rawConfig = {
    defaultMockServiceId: "default",
    mockServices: [
      {
        id: "default",
        name: "项目A",
        specPath: specA,
        host: "127.0.0.1",
        port: portA,
        mockAll: true,
      },
      {
        id: "svc-b",
        name: "项目B",
        specPath: specB,
        host: "127.0.0.1",
        port: portB,
        mockAll: true,
      },
    ],
  };
  fs.writeFileSync(path.join(userData, "config.json"), JSON.stringify(rawConfig, null, "\t"));
  saveConfig(rawConfig);
  sent.length = 0;

  const ctx = {
    userData,
    portA,
    portB,
    baseA: `http://127.0.0.1:${portA}`,
    baseB: `http://127.0.0.1:${portB}`,
    pathsA,
    pathsB,
  };
  if (t) t.after(() => cleanupTwoServices(ctx));
  return ctx;
}

async function cleanupTwoServices(ctx) {
  detachMock();
  forgetMockClient("default");
  forgetMockClient("svc-b");
  stopRecording("default");
  stopRecording("svc-b");
  for (const [sid, p] of [
    ["default", ctx.pathsA],
    ["svc-b", ctx.pathsB],
  ]) {
    const pid = readMockRuntime(p.mockAssetsDir)?.pid;
    await runCli(ctx.userData, ["mock", "stop", "--service", sid]);
    if (pid && isPidAlive(pid)) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {}
    }
  }
}

test("normalizeConfig：兼容旧版扁平 mock 字段，并校验多服务端口与 ID 唯一", () => {
  const migrated = normalizeConfig({
    mockSpecPath: "/tmp/specs",
    mockPort: 3010,
    mockHost: "127.0.0.1",
    mockServiceAddress: "/vjh",
    mockBackendBaseUrl: "https://api.example.com/t2",
    mockAll: true,
  });
  assert.equal(migrated.mockServices.length, 1);
  assert.equal(migrated.defaultMockServiceId, "default");
  assert.equal(migrated.mockServices[0].port, 3010);
  assert.equal(migrated.mockServices[0].serviceAddress, "/vjh");
  assert.equal(migrated.mockPort, 3010);

  assert.throws(
    () =>
      normalizeConfig({
        mockServices: [
          { id: "default", name: "A", port: 3002 },
          { id: "svc-b", name: "B", port: 3002 },
        ],
      }),
    /端口冲突/,
  );

  assert.throws(
    () =>
      normalizeConfig({
        mockServices: [
          { id: "default", name: "A", port: 3002 },
          { id: "default", name: "B", port: 3003 },
        ],
      }),
    /ID 重复/,
  );
});

test("app 同时启动两个独立 Mock 服务：规则、历史、录制互不干扰", async (t) => {
  const ctx = await setupTwoServices();
  t.after(() => cleanupTwoServices(ctx));

  // 给两个服务分别写入不同的独立规则
  fs.mkdirSync(ctx.pathsA.mockAssetsDir, { recursive: true });
  fs.mkdirSync(ctx.pathsB.mockAssetsDir, { recursive: true });
  fs.writeFileSync(
    ctx.pathsA.rulesFile,
    JSON.stringify([{ method: "GET", path: "/api/alpha", response: { service: "A" } }]),
  );
  fs.writeFileSync(
    ctx.pathsB.rulesFile,
    JSON.stringify([{ method: "GET", path: "/api/beta", response: { service: "B" } }]),
  );

  // 只给 svc-b 开启录制，default 不录
  startRecording({
    serviceId: "svc-b",
    sceneName: "B场景",
    scenesDir: path.join(ctx.pathsB.mockAssetsDir, "scenes"),
  });

  await startSwaggerMock("default");
  await startSwaggerMock("svc-b");

  assert.equal(isMockRunning("default"), true);
  assert.equal(isMockRunning("svc-b"), true);
  const runningIds = getRunningMockPaneIds();
  assert.ok(runningIds.includes(mockPaneId("default")));
  assert.ok(runningIds.includes(mockPaneId("svc-b")));

  const pidA = readMockRuntime(ctx.pathsA.mockAssetsDir).pid;
  const pidB = readMockRuntime(ctx.pathsB.mockAssetsDir).pid;
  assert.notEqual(pidA, pidB, "两个服务应运行在各自独立的后台进程");

  // 分别请求两个服务，确认返回各自规则
  const resA = await (await fetch(`${ctx.baseA}/api/alpha`)).json();
  const resB = await (await fetch(`${ctx.baseB}/api/beta`)).json();
  assert.deepEqual(resA, { service: "A" });
  assert.deepEqual(resB, { service: "B" });

  // 校验推送事件携带各自的 serviceId，历史各自独立
  assert.ok(
    await waitFor(
      () =>
        sent.some(
          (e) =>
            e.channel === "mock-request" &&
            parseJsonLossless(e.payload).serviceId === "default" &&
            parseJsonLossless(e.payload).path === "/api/alpha",
        ) &&
        sent.some(
          (e) =>
            e.channel === "mock-request" &&
            parseJsonLossless(e.payload).serviceId === "svc-b" &&
            parseJsonLossless(e.payload).path === "/api/beta",
        ),
    ),
    "实时请求推送应按 serviceId 隔离",
  );

  const histA = await fetchMockHistory("default");
  const histB = await fetchMockHistory("svc-b");
  assert.ok(histA.some((x) => x.path === "/api/alpha") && !histA.some((x) => x.path === "/api/beta"));
  assert.ok(histB.some((x) => x.path === "/api/beta") && !histB.some((x) => x.path === "/api/alpha"));

  // 各自路由表互不包含对方的接口
  assert.equal((await fetch(`${ctx.baseA}/api/beta`)).status, 404);
  assert.equal((await fetch(`${ctx.baseB}/api/alpha`)).status, 404);

  // 校验录制只写入 svc-b 的 scenes 目录，default 没有
  const sceneFileB = path.join(ctx.pathsB.mockAssetsDir, "scenes", "B场景.json");
  assert.ok(await waitFor(() => fs.existsSync(sceneFileB)), "svc-b 应录到自己的场景文件");
  assert.equal(fs.existsSync(path.join(ctx.pathsA.mockAssetsDir, "scenes", "B场景.json")), false);

  // 清空 B 的历史不影响 A
  await clearMockHistory("svc-b");
  assert.deepEqual(await fetchMockHistory("svc-b"), []);
  assert.ok((await fetchMockHistory("default")).length >= 1);

  // 停止 B 不影响 A
  await stopMockService("svc-b");
  assert.equal(isMockRunning("svc-b"), false);
  assert.equal(isMockRunning("default"), true);
  assert.equal((await fetch(`${ctx.baseA}/api/alpha`)).status, 200);
});

test("CLI --service：ls / 独立启停 / 独立改配置只重启对应服务 / 端口冲突报错", async (t) => {
  const ctx = await setupTwoServices();
  t.after(() => cleanupTwoServices(ctx));

  // 通过 CLI 同时起两个服务
  assert.equal((await runCli(ctx.userData, ["mock", "start"])).code, 0);
  assert.equal((await runCli(ctx.userData, ["mock", "start", "--service", "svc-b"])).code, 0);

  // vjtools mock ls --json 能看到两个运行中的服务
  const ls = await runCli(ctx.userData, ["mock", "ls", "--json"]);
  assert.equal(ls.code, 0);
  const parsed = JSON.parse(ls.out);
  assert.equal(parsed.services.length, 2);
  assert.equal(parsed.services.every((s) => s.running), true);

  // CLI 给 svc-b 写规则只影响 svc-b
  const setRes = await runCli(
    ctx.userData,
    ["mock", "rule", "set", "--service", "svc-b", "--method", "GET", "--path", "/api/beta"],
    JSON.stringify({ cliRule: "only-b" }),
  );
  assert.equal(setRes.code, 0);
  assert.deepEqual(await (await fetch(`${ctx.baseB}/api/beta`)).json(), { cliRule: "only-b" });

  // 试图把 svc-b 端口改成与 default 相同 → 拒绝
  const conflict = await runCli(ctx.userData, [
    "mock",
    "config",
    "--service",
    "svc-b",
    "--port",
    String(ctx.portA),
  ]);
  assert.notEqual(conflict.code, 0);
  assert.match(conflict.err, /已被另一个 Mock 服务/);

  // 改 svc-b 的端口：svc-b 重启到新端口，default 的 startedAt 和 pid 原样不变
  const runtimeABefore = readMockRuntime(ctx.pathsA.mockAssetsDir);
  const nextPortB = await freePort();
  const cfgRes = await runCli(ctx.userData, [
    "mock",
    "config",
    "--service",
    "svc-b",
    "--port",
    String(nextPortB),
  ]);
  assert.equal(cfgRes.code, 0, cfgRes.err);

  const runtimeAAfter = readMockRuntime(ctx.pathsA.mockAssetsDir);
  assert.equal(runtimeAAfter.pid, runtimeABefore.pid);
  assert.equal(runtimeAAfter.startedAt, runtimeABefore.startedAt, "改 svc-b 配置不应重启 default");
  assert.deepEqual(await (await fetch(`http://127.0.0.1:${nextPortB}/api/beta`)).json(), {
    cliRule: "only-b",
  });
});

test("默认服务切到非 default 后：启动 default 不会错启成新默认服务，缺省调用指向新默认服务", async (t) => {
  const ctx = await setupTwoServices();
  t.after(() => cleanupTwoServices(ctx));

  // 把 defaultMockServiceId 切到 svc-b
  const raw = JSON.parse(fs.readFileSync(path.join(ctx.userData, "config.json"), "utf8"));
  raw.defaultMockServiceId = "svc-b";
  fs.writeFileSync(path.join(ctx.userData, "config.json"), JSON.stringify(raw, null, "\t"));
  saveConfig(raw);

  // 1. 显式启动 default：必须真正把 default 启在 portA，而不是错启成 svc-b
  await startSwaggerMock("default");
  assert.equal(isMockRunning("default"), true);
  assert.equal(isMockRunning("svc-b"), false);
  assert.equal((await fetch(`${ctx.baseA}/api/alpha`)).status, 200);

  // 2. 缺省启动（不传 serviceId）：应操作当前的默认服务 svc-b
  await startSwaggerMock();
  assert.equal(isMockRunning(), true);
  assert.equal(isMockRunning("svc-b"), true);
  assert.equal((await fetch(`${ctx.baseB}/api/beta`)).status, 200);

  // 3. 缺省停止（不传 serviceId）：只停 svc-b，default 照常运行
  await stopMockService();
  assert.equal(isMockRunning("svc-b"), false);
  assert.equal(isMockRunning("default"), true);
});

test("跨数据目录运行非默认服务撞端口时：提示正确的 userDataDir 与 --service", async (t) => {
  const ctx = await setupTwoServices();
  const otherDir = fs.mkdtempSync(path.join(os.tmpdir(), "vjtools-other-dir-"));
  const otherSpec = path.join(otherDir, "specs");
  fs.mkdirSync(otherSpec);
  fs.writeFileSync(path.join(otherSpec, "x.json"), JSON.stringify(makeSpec("/api/x", "X")));
  // 另一个数据目录配了和 ctx 的 svc-b 相同的端口
  fs.writeFileSync(
    path.join(otherDir, "config.json"),
    JSON.stringify({ mockSpecPath: otherSpec, mockHost: "127.0.0.1", mockPort: ctx.portB, mockAll: true }),
  );
  t.after(() => cleanupTwoServices(ctx));

  // 先在 ctx 里启动非默认服务 svc-b
  assert.equal((await runCli(ctx.userData, ["mock", "start", "--service", "svc-b"])).code, 0);

  // 在另一个数据目录里尝试启动撞上 portB：提示里必须是 ctx.userData（不是 .../mock-assets/services）且带 --service svc-b
  const res = await runCli(otherDir, ["mock", "start"]);
  assert.notEqual(res.code, 0);
  assert.ok(res.err.includes(ctx.userData), `应包含正确的 userDataDir，实际：\n${res.err}`);
  assert.ok(!res.err.includes("mock-assets/services"), `不应把子目录误算成 userDataDir，实际：\n${res.err}`);
  assert.match(res.err, /--service svc-b/, `应提示带 --service svc-b 停止，实际：\n${res.err}`);
});

test("并发同时启动两个服务 + 同服务重复并发启动：各自就绪不撞锁", async (t) => {
  const ctx = await setupTwoServices();
  t.after(() => cleanupTwoServices(ctx));

  await Promise.all([
    startSwaggerMock("default"),
    startSwaggerMock("svc-b"),
    startSwaggerMock("svc-b"),
  ]);

  assert.equal(isMockRunning("default"), true);
  assert.equal(isMockRunning("svc-b"), true);
  assert.equal((await fetch(`${ctx.baseA}/api/alpha`)).status, 200);
  assert.equal((await fetch(`${ctx.baseB}/api/beta`)).status, 200);
});

test("两个服务同时录制「同名场景」：录制守卫按文件隔离，互不串写", async (t) => {
  const ctx = await setupTwoServices();
  t.after(() => cleanupTwoServices(ctx));

  const scenesDirA = path.join(ctx.pathsA.mockAssetsDir, "scenes");
  const scenesDirB = path.join(ctx.pathsB.mockAssetsDir, "scenes");

  // 仅给 default 开录「同名场景」时，不能拦住往 svc-b 的「同名场景」写规则
  startRecording({ serviceId: "default", sceneName: "同名场景", scenesDir: scenesDirA });
  assert.throws(
    () => writeSceneRules(scenesDirA, "同名场景", []),
    /正在录制中/,
    "default 正在录制的场景应拒绝外部写入",
  );
  assert.doesNotThrow(
    () => writeSceneRules(scenesDirB, "同名场景", []),
    "svc-b 的同名场景位于不同目录，不应被 default 的录制误拦",
  );

  // 再给 svc-b 也开录「同名场景」，两个服务并发请求，各自落到各自的目录
  startRecording({ serviceId: "svc-b", sceneName: "同名场景", scenesDir: scenesDirB });
  await Promise.all([startSwaggerMock("default"), startSwaggerMock("svc-b")]);
  await fetch(`${ctx.baseA}/api/alpha`);
  await fetch(`${ctx.baseB}/api/beta`);

  const fileA = path.join(scenesDirA, "同名场景.json");
  const fileB = path.join(scenesDirB, "同名场景.json");
  assert.ok(
    await waitFor(
      () =>
        fs.existsSync(fileA) &&
        fs.existsSync(fileB) &&
        JSON.parse(fs.readFileSync(fileA, "utf8")).some((r) => r.path === "/api/alpha") &&
        JSON.parse(fs.readFileSync(fileB, "utf8")).some((r) => r.path === "/api/beta"),
    ),
    "两个服务各自录进自己的 scenes/同名场景.json",
  );
  assert.equal(
    JSON.parse(fs.readFileSync(fileA, "utf8")).some((r) => r.path === "/api/beta"),
    false,
  );
  assert.equal(
    JSON.parse(fs.readFileSync(fileB, "utf8")).some((r) => r.path === "/api/alpha"),
    false,
  );
});

test("运行中的服务从 config.json 被移除：自动停机退出，另一个服务不受影响", async (t) => {
  const ctx = await setupTwoServices();
  t.after(() => cleanupTwoServices(ctx));

  await Promise.all([startSwaggerMock("default"), startSwaggerMock("svc-b")]);
  const pidB = readMockRuntime(ctx.pathsB.mockAssetsDir).pid;
  const pidA = readMockRuntime(ctx.pathsA.mockAssetsDir).pid;

  // 从 config.json 移除 svc-b
  const raw = JSON.parse(fs.readFileSync(path.join(ctx.userData, "config.json"), "utf8"));
  raw.mockServices = raw.mockServices.filter((s) => s.id !== "svc-b");
  fs.writeFileSync(path.join(ctx.userData, "config.json"), JSON.stringify(raw, null, "\t"));
  saveConfig(raw);

  assert.ok(
    await waitFor(
      () =>
        !isPidAlive(pidB) &&
        sent.some(
          (e) =>
            e.channel === "process-status" &&
            e.payload.projectId === mockPaneId("svc-b") &&
            e.payload.status === "stopped",
        ),
    ),
    "svc-b 应自动退出且 app 客户端变为 stopped",
  );
  assert.equal(isPidAlive(pidA), true, "default 进程不受影响");
  assert.equal(isMockRunning("default"), true);
});

test("删除 default 服务后只剩 svc-b：缺省调用落到 svc-b，显式传已删除的 default 明确报错", async (t) => {
  const ctx = await setupTwoServices();
  t.after(() => cleanupTwoServices(ctx));

  const raw = JSON.parse(fs.readFileSync(path.join(ctx.userData, "config.json"), "utf8"));
  raw.mockServices = raw.mockServices.filter((s) => s.id === "svc-b");
  raw.defaultMockServiceId = "svc-b";
  fs.writeFileSync(path.join(ctx.userData, "config.json"), JSON.stringify(raw, null, "\t"));
  saveConfig(raw);

  // 显式启动已删除的 default：必须报错，绝不静默启动 svc-b
  await assert.rejects(() => startSwaggerMock("default"), /不存在或已被删除/);
  const cliBad = await runCli(ctx.userData, ["mock", "start", "--service", "default"]);
  assert.notEqual(cliBad.code, 0);
  assert.match(cliBad.err, /未找到 Mock 服务/);

  // 缺省 CLI 命令（start / status / rule base / rule set）全部落到仅剩的 svc-b
  assert.equal((await runCli(ctx.userData, ["mock", "start"])).code, 0);
  const baseOut = await runCli(ctx.userData, ["mock", "rule", "base", "--quiet"]);
  assert.equal(baseOut.code, 0);
  assert.equal(baseOut.out.trim(), ctx.baseB);

  const setOut = await runCli(
    ctx.userData,
    ["mock", "rule", "set", "--method", "GET", "--path", "/api/beta"],
    JSON.stringify({ sole: "svc-b" }),
  );
  assert.equal(setOut.code, 0);
  assert.deepEqual(await (await fetch(`${ctx.baseB}/api/beta`)).json(), { sole: "svc-b" });
});

test("同一数据目录两服务端口冲突（other-service）：start/stop/status/history 全部正确拒绝，绝不误伤对方", async (t) => {
  const ctx = await setupTwoServices();
  t.after(() => cleanupTwoServices(ctx));

  // 启动 default 占用 portA
  assert.equal((await runCli(ctx.userData, ["mock", "start", "--service", "default"])).code, 0);
  const pidA = readMockRuntime(ctx.pathsA.mockAssetsDir).pid;

  // 手改 config.json 让 svc-b 配成和 default 相同的端口 portA
  const raw = JSON.parse(fs.readFileSync(path.join(ctx.userData, "config.json"), "utf8"));
  raw.mockServices.find((s) => s.id === "svc-b").port = ctx.portA;
  fs.writeFileSync(path.join(ctx.userData, "config.json"), JSON.stringify(raw, null, "\t"));

  // start svc-b：报被另一个服务 default 占用
  const startB = await runCli(ctx.userData, ["mock", "start", "--service", "svc-b"]);
  assert.notEqual(startB.code, 0);
  assert.match(startB.err, /另一个 Mock 服务.*default/);

  // stop svc-b：拒绝停掉 default
  const stopB = await runCli(ctx.userData, ["mock", "stop", "--service", "svc-b"]);
  assert.notEqual(stopB.code, 0);
  assert.match(stopB.err, /--service default/);
  assert.equal(isPidAlive(pidA), true, "default 绝不能被 stop --service svc-b 误杀");

  // status svc-b：退出码 3 且提示被 default 占用
  const statusB = await runCli(ctx.userData, ["mock", "status", "--service", "svc-b", "--json"]);
  assert.equal(statusB.code, 3);
  const stJson = JSON.parse(statusB.out);
  assert.equal(stJson.running, false);
  assert.match(stJson.occupiedBy, /default/);

  // history svc-b：退出码 3，绝不返回 default 的历史
  const histB = await runCli(ctx.userData, ["mock", "history", "--service", "svc-b"]);
  assert.equal(histB.code, 3);
});

test("CLI 全量命令按 --service <中文名称> 与 VJTOOLS_MOCK_SERVICE 环境变量工作，同名冲突明确提示", async (t) => {
  const ctx = await setupTwoServices();
  t.after(() => cleanupTwoServices(ctx));

  // 用中文名称「项目B」启动、查路由、看 describe/sample、写场景并应用、发请求、查历史、reset-sequence、logs、restart
  assert.equal((await runCli(ctx.userData, ["mock", "start", "--service", "项目B"])).code, 0);

  const routesOut = await runCli(ctx.userData, ["mock", "routes", "--service", "项目B", "--json"]);
  assert.equal(routesOut.code, 0);
  assert.ok(JSON.parse(routesOut.out).routes.some((r) => r.path === "/api/beta"));

  const descOut = await runCli(ctx.userData, [
    "mock",
    "describe",
    "--service",
    "项目B",
    "--method",
    "GET",
    "--path",
    "/api/beta",
    "--json",
  ]);
  assert.equal(descOut.code, 0);
  assert.equal(JSON.parse(descOut.out).path, "/api/beta");

  const sampleOut = await runCli(ctx.userData, [
    "mock",
    "sample",
    "--service",
    "项目B",
    "--method",
    "GET",
    "--path",
    "/api/beta",
  ]);
  assert.equal(sampleOut.code, 0);
  assert.ok(JSON.parse(sampleOut.out));

  // 用环境变量 VJTOOLS_MOCK_SERVICE=svc-b 操作规则、场景与按次返回
  const envB = { VJTOOLS_MOCK_SERVICE: "svc-b" };
  assert.equal((await runCli(ctx.userData, ["mock", "rule", "new-scene", "--scene", "联调B"], "", envB)).code, 0);
  assert.equal(
    (
      await runCli(
        ctx.userData,
        ["mock", "rule", "set", "--scene", "联调B", "--method", "GET", "--path", "/api/beta"],
        JSON.stringify({ step: "final" }),
        envB,
      )
    ).code,
    0,
  );
  assert.equal(
    (
      await runCli(
        ctx.userData,
        ["mock", "rule", "set-sequence", "--scene", "联调B", "--method", "GET", "--path", "/api/beta"],
        JSON.stringify([{ response: { step: 1 } }]),
        envB,
      )
    ).code,
    0,
  );
  assert.equal((await runCli(ctx.userData, ["mock", "rule", "apply-scene", "--scene", "联调B"], "", envB)).code, 0);

  // 第 1 次拿 sequence，第 2 次拿顶层，reset-sequence 后再拿回第 1 次
  assert.deepEqual(await (await fetch(`${ctx.baseB}/api/beta`)).json(), { step: 1 });
  assert.deepEqual(await (await fetch(`${ctx.baseB}/api/beta`)).json(), { step: "final" });
  assert.equal((await runCli(ctx.userData, ["mock", "reset-sequence"], "", envB)).code, 0);
  assert.deepEqual(await (await fetch(`${ctx.baseB}/api/beta`)).json(), { step: 1 });

  // history + logs + restart
  const histOut = await runCli(ctx.userData, ["mock", "history", "--json"], "", envB);
  assert.equal(histOut.code, 0);
  assert.ok(JSON.parse(histOut.out).length >= 3);

  const logsOut = await runCli(ctx.userData, ["mock", "logs", "-n", "20"], "", envB);
  assert.equal(logsOut.code, 0);
  assert.match(logsOut.out, /项目B/);

  assert.equal((await runCli(ctx.userData, ["mock", "restart", "--service", "项目B"])).code, 0);
  assert.deepEqual(await (await fetch(`${ctx.baseB}/api/beta`)).json(), { step: 1 });

  // App 端 attachIfRunning / refreshAllMockStatuses 一次性接上 CLI 起的服务
  const refreshed = await refreshAllMockStatuses();
  assert.equal(refreshed["svc-b"].status, "running");
  assert.equal(refreshed["default"].status, "stopped");
  assert.equal(isMockRunning("svc-b"), true);
  detachMock();

  // attachIfRunning()（无参）也能接上所有在跑的服务
  assert.equal((await runCli(ctx.userData, ["mock", "start", "--service", "default"])).code, 0);
  const attachedDefault = await attachIfRunning();
  assert.ok(attachedDefault?.pid);
  assert.equal(isMockRunning("default"), true);
  assert.equal(isMockRunning("svc-b"), true);

  // 同名服务冲突：再加一个也叫「项目B」的服务，--service 项目B 应报错并列出两个 ID
  const raw = JSON.parse(fs.readFileSync(path.join(ctx.userData, "config.json"), "utf8"));
  raw.mockServices.push({
    id: "svc-c",
    name: "项目B",
    specPath: raw.mockServices[1].specPath,
    host: "127.0.0.1",
    port: await freePort(),
    mockAll: true,
  });
  fs.writeFileSync(path.join(ctx.userData, "config.json"), JSON.stringify(raw, null, "\t"));
  const dup = await runCli(ctx.userData, ["mock", "status", "--service", "项目B"]);
  assert.notEqual(dup.code, 0);
  assert.match(dup.err, /存在多个同名 Mock 服务.*svc-b.*svc-c/);

  // 显式传空 --service "" 必须报错，绝不静默回退去停/改默认服务
  const emptyStop = await runCli(ctx.userData, ["mock", "stop", "--service", ""]);
  assert.notEqual(emptyStop.code, 0);
  assert.match(emptyStop.err, /--service 不能为空/);
  const emptyRule = await runCli(ctx.userData, ["mock", "rule", "list", "--service", ""]);
  assert.notEqual(emptyRule.code, 0);
  assert.match(emptyRule.err, /--service 不能为空/);
});

test("配置边界校验：空 mockPort 兼容回落、空 mockServices 报错、端口顺延回绕、patchServiceConfig 保留未知字段", () => {
  // 旧配置 mockPort 为空字符串时回落到 3002，不导致整份配置损坏；[::1] 去掉方括号
  const legacyEmptyPort = normalizeConfig({ mockPort: "", mockHost: "[::1]", mockSpecPath: "/tmp/a" });
  assert.equal(legacyEmptyPort.mockPort, 3002);
  assert.equal(legacyEmptyPort.mockServices[0].port, 3002);
  assert.equal(legacyEmptyPort.mockHost, "::1");
  assert.equal(legacyEmptyPort.mockServices[0].host, "::1");

  // 显式传空数组 mockServices 必须抛错，不能静默回落
  assert.throws(
    () => normalizeConfig({ mockServices: [] }),
    /至少需要保留一个 Mock 服务/,
  );

  // 非法端口（0 / 超界 / 非整数）与非法 ID 抛错
  assert.throws(
    () => normalizeConfig({ mockServices: [{ id: "default", port: 0 }] }),
    /端口必须是 1–65535/,
  );
  assert.throws(
    () => normalizeConfig({ mockServices: [{ id: "default", port: 70000 }] }),
    /端口必须是 1–65535/,
  );
  assert.throws(
    () => normalizeConfig({ mockServices: [{ id: "bad/id", port: 3002 }] }),
    /Mock 服务 ID 非法/,
  );

  // applyFlatMockPatch 更新默认服务而不影响其它服务
  const patched = normalizeConfig(
    applyFlatMockPatch(
      {
        defaultMockServiceId: "svc-b",
        mockServices: [
          { id: "default", name: "默认", port: 3002 },
          { id: "svc-b", name: "B", port: 3003, backendBaseUrl: "http://old" },
        ],
      },
      { mockBackendBaseUrl: "http://new-b" },
    ),
  );
  assert.equal(patched.mockServices.find((s) => s.id === "svc-b").backendBaseUrl, "http://new-b/");
  assert.equal(patched.mockServices.find((s) => s.id === "default").backendBaseUrl, "");

  // nextAvailableMockPort 在 65535 边界安全回绕，绝不返回 > 65535 或冲突端口
  assert.equal(nextAvailableMockPort([{ port: 65535 }], 65536), 3002);
  assert.equal(nextAvailableMockPort([{ port: 3002 }, { port: 65535 }], 65535), 3003);

  // patchServiceConfig 保留新版 app 可能写入的未知扩展字段
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vjtools-patch-future-"));
  const cfgFile = path.join(tmpDir, "config.json");
  try {
    fs.writeFileSync(
      cfgFile,
      JSON.stringify({
        defaultMockServiceId: "default",
        mockServices: [
          { id: "default", name: "默认", port: 3002, futureFlag: "keep-a" },
          { id: "svc-b", name: "B", port: 3003, futureFlag: "keep-b" },
        ],
      }),
    );
    patchServiceConfig(cfgFile, "svc-b", { mockPort: 3099 });
    const after = JSON.parse(fs.readFileSync(cfgFile, "utf8"));
    assert.equal(after.mockServices[0].futureFlag, "keep-a");
    assert.equal(after.mockServices[1].futureFlag, "keep-b");
    assert.equal(after.mockServices[1].port, 3099);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("CLI init / rule set --from-history / rule base / serve 端口冲突均正确支持 --service", async (t) => {
  const ctx = await setupTwoServices(t);

  // init --service svc-b 写入独立默认 spec 目录（未设 specPath 时）
  const rawInit = JSON.parse(fs.readFileSync(path.join(ctx.userData, "config.json"), "utf8"));
  const savedSpecB = rawInit.mockServices[1].specPath;
  rawInit.mockServices[1].specPath = "";
  fs.writeFileSync(path.join(ctx.userData, "config.json"), JSON.stringify(rawInit, null, "\t"));

  const initOut = await runCli(ctx.userData, ["mock", "init", "--service", "svc-b"]);
  assert.equal(initOut.code, 0, initOut.err);
  assert.match(initOut.out, /mock-specs\/svc-b/);
  assert.match(initOut.out, /--service svc-b/);

  // 恢复 specB 并启动 svc-b
  assert.equal(
    (await runCli(ctx.userData, ["mock", "config", "--service", "svc-b", "--spec-dir", savedSpecB])).code,
    0,
  );
  assert.equal((await runCli(ctx.userData, ["mock", "start", "--service", "svc-b"])).code, 0);

  // rule base --service svc-b --quiet 输出 svc-b 地址
  const baseOut = await runCli(ctx.userData, ["mock", "rule", "base", "--service", "svc-b", "--quiet"]);
  assert.equal(baseOut.code, 0);
  assert.equal(baseOut.out.trim(), ctx.baseB);

  // 发请求给 svc-b 后用 --from-history 1 --service svc-b 固化成规则
  const resp = await fetch(`${ctx.baseB}/api/beta`);
  assert.equal(resp.status, 200);
  const fromHist = await runCli(ctx.userData, [
    "mock",
    "rule",
    "set",
    "--service",
    "svc-b",
    "--from-history",
    "1",
  ]);
  assert.equal(fromHist.code, 0, fromHist.err);
  const rulesB = JSON.parse(fs.readFileSync(cliPaths(ctx.userData, "svc-b").rulesFile, "utf8"));
  assert.ok(rulesB.some((r) => r.method === "GET" && r.path === "/api/beta"));
  // default 的规则文件不受影响（未启动 default 时不会误建或写入 default 的规则文件）
  const rulesFileA = cliPaths(ctx.userData, "default").rulesFile;
  const rulesA = fs.existsSync(rulesFileA) ? JSON.parse(fs.readFileSync(rulesFileA, "utf8")) : [];
  assert.ok(!rulesA.some((r) => r.path === "/api/beta"));

  // 前台 serve 遇到 other-service 端口冲突时明确指出占用的服务 ID 和停止命令
  const rawConflict = JSON.parse(fs.readFileSync(path.join(ctx.userData, "config.json"), "utf8"));
  rawConflict.mockServices[0].port = ctx.portB;
  fs.writeFileSync(path.join(ctx.userData, "config.json"), JSON.stringify(rawConflict, null, "\t"));
  const serveConflict = await runCli(ctx.userData, ["mock", "serve", "--service", "default"]);
  assert.notEqual(serveConflict.code, 0);
  assert.match(serveConflict.err, /另一个 Mock 服务（svc-b）/);
  assert.match(serveConflict.err, /vjtools mock stop --service svc-b/);
});

test("同一运行中服务连续两次原子改端口重启 + 启动中途立刻 stopMock 不留孤儿进程", async (t) => {
  const ctx = await setupTwoServices(t);

  // 1) 未启动、目录还不存在的新服务也能直接写规则与应用场景（自动建目录）
  assert.equal(fs.existsSync(cliPaths(ctx.userData, "svc-b").mockAssetsDir), false);
  assert.equal(
    (
      await runCli(
        ctx.userData,
        ["mock", "rule", "set", "--service", "svc-b", "--scene", "预置", "--method", "GET", "--path", "/api/beta"],
        JSON.stringify({ pre: true }),
      )
    ).code,
    0,
  );
  assert.equal(
    (await runCli(ctx.userData, ["mock", "rule", "apply-scene", "--service", "svc-b", "--scene", "预置"])).code,
    0,
  );

  // 2) 启动 svc-b 后连续两次用 CLI 改端口（两次原子 rename），chokidar 都必须持续感知并重启成功
  assert.equal((await runCli(ctx.userData, ["mock", "start", "--service", "svc-b"])).code, 0);
  const port2 = await freePort();
  const port3 = await freePort();
  const r1 = await runCli(ctx.userData, ["mock", "config", "--service", "svc-b", "--port", String(port2)]);
  assert.equal(r1.code, 0, r1.err);
  assert.deepEqual(await (await fetch(`http://127.0.0.1:${port2}/api/beta`)).json(), { pre: true });

  const r2 = await runCli(ctx.userData, ["mock", "config", "--service", "svc-b", "--port", String(port3)]);
  assert.equal(r2.code, 0, r2.err);
  assert.deepEqual(await (await fetch(`http://127.0.0.1:${port3}/api/beta`)).json(), { pre: true });
  assert.equal((await runCli(ctx.userData, ["mock", "stop", "--service", "svc-b"])).code, 0);

  // 3) App 侧 startSwaggerMock("default") 启动中途立刻调用 stopMockService("default")：等待启动落定再停，绝不留孤儿进程
  const startP = startSwaggerMock("default");
  const stopP = stopMockService("default");
  await Promise.allSettled([startP, stopP]);
  assert.equal(isMockRunning("default"), false);
  const stAfter = await runCli(ctx.userData, ["mock", "status", "--service", "default", "--json"]);
  assert.equal(stAfter.code, 3);
  assert.equal(JSON.parse(stAfter.out).running, false);
});

test("CLI 启动服务后未手动刷新：fetchMockHistory 自动接上并返回历史；mock ls 标出端口被占用状态", async (t) => {
  const ctx = await setupTwoServices(t);

  // CLI 启动 svc-b 并发一条请求，App 从未调过 attachIfRunning / refreshMockStatus
  assert.equal((await runCli(ctx.userData, ["mock", "start", "--service", "svc-b"])).code, 0);
  await fetch(`${ctx.baseB}/api/beta`);
  assert.equal(isMockRunning("svc-b"), false);

  // 打开历史页时直接拉取：应自动接上并返回历史，同时状态切换为 running
  const hist = await fetchMockHistory("svc-b");
  assert.equal(hist.length, 1);
  assert.equal(hist[0].path, "/api/beta");
  assert.equal(isMockRunning("svc-b"), true);

  // 制造同数据目录端口冲突，验证 mock ls --json 准确报出 occupiedBy
  const raw = JSON.parse(fs.readFileSync(path.join(ctx.userData, "config.json"), "utf8"));
  raw.mockServices[0].port = ctx.portB;
  fs.writeFileSync(path.join(ctx.userData, "config.json"), JSON.stringify(raw, null, "\t"));
  const lsOut = await runCli(ctx.userData, ["mock", "ls", "--json"]);
  assert.equal(lsOut.code, 0);
  const lsData = JSON.parse(lsOut.out);
  const svcDefault = lsData.services.find((s) => s.id === "default");
  const svcB = lsData.services.find((s) => s.id === "svc-b");
  assert.equal(svcDefault.running, false);
  assert.match(svcDefault.occupiedBy, /另一个 Mock 服务（svc-b）/);
  assert.equal(svcB.running, true);
  assert.equal(svcB.occupiedBy, null);
});
