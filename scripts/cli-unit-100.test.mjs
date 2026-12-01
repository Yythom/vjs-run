import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import chokidar from "chokidar";
import {
  addMockServiceConfig,
  assertSpecReady,
  configUpdatesFromFlags,
  extractMockServices,
  hasSpecFiles,
  patchRawConfig,
  patchServiceConfig,
  readMockConfig,
  removeMockServiceConfig,
  setDefaultMockServiceConfig,
} from "../src/cli/config.js";
import {
  buildProgram,
  handleCliError,
  isMainModule,
  runCli,
} from "../src/cli/index.js";
import {
  addMockService,
  addService,
  detectRunningMock,
  listServices,
  logs,
  otherDataDirHint,
  ownerLabel,
  removeMockService,
  removeService,
  serve,
  startDaemon,
  status,
  stopDaemon,
  useMockService,
  useService,
  waitForDaemonRestart,
} from "../src/cli/mock-daemon.js";
import {
  config as cliConfig,
  describe as cliDescribe,
  gen as cliGen,
  history as cliHistory,
  init as cliInit,
  resetSequence as cliResetSequence,
  routes as cliRoutes,
  sample as cliSample,
} from "../src/cli/mock-tools.js";
import { createRuleCommand } from "../src/cli/rule.js";
import { cliPaths, resolveUserDataDir } from "../src/cli/user-data.js";
import { CliError, cliVersion, clockTime, printJson, sleep } from "../src/cli/util.js";
import { writeMockRuntime } from "../src/mock/runtime.js";

const CLI = fileURLToPath(new URL("../src/cli/index.js", import.meta.url));

function makeTmpDir(t, prefix = "vjtools-cli100-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function withEnv(patch, fn) {
  const saved = {};
  for (const [k, v] of Object.entries(patch)) {
    saved[k] = Object.prototype.hasOwnProperty.call(process.env, k) ? process.env[k] : undefined;
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  const restore = () => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
  try {
    const res = fn();
    if (res && typeof res.then === "function") return res.finally(restore);
    restore();
    return res;
  } catch (err) {
    restore();
    throw err;
  }
}

function withPlatform(platform, fn) {
  const orig = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { value: platform, configurable: true });
  const restore = () => Object.defineProperty(process, "platform", orig);
  try {
    const res = fn();
    if (res && typeof res.then === "function") return res.finally(restore);
    restore();
    return res;
  } catch (err) {
    restore();
    throw err;
  }
}

function captureConsole(fn) {
  const out = [];
  const err = [];
  const origLog = console.log;
  const origErr = console.error;
  console.log = (...args) => out.push(args.join(" "));
  console.error = (...args) => err.push(args.join(" "));
  const restore = () => {
    console.log = origLog;
    console.error = origErr;
  };
  try {
    const res = fn();
    if (res && typeof res.then === "function") {
      return res.then(
        (value) => {
          restore();
          return { value, stdout: out.join("\n"), stderr: err.join("\n") };
        },
        (e) => {
          restore();
          e._stdout = out.join("\n");
          e._stderr = err.join("\n");
          throw e;
        },
      );
    }
    restore();
    return { value: res, stdout: out.join("\n"), stderr: err.join("\n") };
  } catch (e) {
    restore();
    e._stdout = out.join("\n");
    e._stderr = err.join("\n");
    throw e;
  }
}

function runCliSub(args, { env = {}, input, stdio } = {}) {
  return spawnSync(process.execPath, [CLI, ...args], {
    encoding: "utf8",
    input,
    stdio,
    env: { ...process.env, ...env },
  });
}

async function freePort() {
  const srv = net.createServer();
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const { port } = srv.address();
  await new Promise((resolve) => srv.close(resolve));
  return port;
}

async function startHttpServer(t, handler) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  t.after(
    () =>
      new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  );
  return { server, port, url: `http://127.0.0.1:${port}` };
}

function writeMinimalSpec(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const spec = {
    openapi: "3.0.3",
    info: { title: "cli100", version: "1.0.0" },
    paths: {
      "/items/{id}": {
        post: {
          summary: "创建条目",
          operationId: "createItem",
          parameters: [
            {
              name: "id",
              in: "path",
              required: true,
              description: "主键ID",
              example: "123",
              schema: { type: "string" },
            },
            {
              name: "longParam",
              in: "query",
              example: "x".repeat(80),
              schema: { type: "string" },
            },
            {
              name: "bareParam",
              in: "header",
              schema: { type: "string" },
            },
            {
              name: "noExampleParam",
              in: "query",
              schema: { type: "object", properties: null, $ref: "#/bad" },
            },
          ],
          requestBody: {
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    title: { type: "string", description: "标题", example: "demo" },
                    longText: { type: "string", example: "y".repeat(80) },
                    bareField: {},
                  },
                },
              },
            },
          },
          responses: {
            200: {
              description: "ok",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: {
                      code: { type: "integer", example: 200, description: "状态码" },
                      note: { type: "string" },
                    },
                  },
                },
              },
            },
          },
        },
      },
      "/bare": {
        get: {
          responses: {
            204: { description: "no content" },
          },
        },
      },
    },
  };
  const file = path.join(dir, "demo.json");
  fs.writeFileSync(file, JSON.stringify(spec, null, 2));
  return file;
}

// ─── 1. src/cli/util.js ──────────────────────────────────────────────────────

test("cli/util.js：CliError / cliVersion（正常、损坏 JSON、缺失）/ clockTime / sleep / printJson", async (t) => {
  const err1 = new CliError("oops");
  assert.equal(err1.exitCode, 1);
  const err2 = new CliError("guard", 2);
  assert.equal(err2.exitCode, 2);

  const realPkg = cliVersion();
  assert.ok(realPkg.name && realPkg.version);

  // package.json 损坏 → 走 catch break → 返回默认版本
  {
    const m1 = t.mock.method(fs, "existsSync", () => true);
    const m2 = t.mock.method(fs, "readFileSync", () => "{invalid");
    try {
      assert.deepEqual(cliVersion(), { name: "vjtools-cli", version: "0.0.0" });
    } finally {
      m1.mock.restore();
      m2.mock.restore();
    }
  }

  // 向上 6 层都找不到 package.json → 循环结束返回默认版本
  {
    const m1 = t.mock.method(fs, "existsSync", () => false);
    try {
      assert.deepEqual(cliVersion(), { name: "vjtools-cli", version: "0.0.0" });
    } finally {
      m1.mock.restore();
    }
  }

  assert.match(clockTime(), /^\d{2}:\d{2}:\d{2}$/);
  assert.match(clockTime(0), /^\d{2}:\d{2}:\d{2}$/);
  await sleep(1);
  const printed = captureConsole(() => printJson({ ok: 1 }));
  assert.deepEqual(JSON.parse(printed.stdout), { ok: 1 });
});

// ─── 2. src/cli/user-data.js ─────────────────────────────────────────────────

test("cli/user-data.js：全平台默认数据目录（darwin / win32 / linux）与 cliPaths", () => {
  const home = os.homedir();

  withEnv({ VJTOOLS_USER_DATA_DIR: "/tmp/custom-vj" }, () => {
    assert.equal(resolveUserDataDir(), path.resolve("/tmp/custom-vj"));
  });

  withEnv({ VJTOOLS_USER_DATA_DIR: undefined }, () => {
    withPlatform("darwin", () => {
      assert.equal(
        resolveUserDataDir(),
        path.join(home, "Library", "Application Support", "vjtools"),
      );
    });
    withPlatform("win32", () => {
      withEnv({ APPDATA: "/fake/appdata" }, () => {
        assert.equal(resolveUserDataDir(), path.join("/fake/appdata", "vjtools"));
      });
      withEnv({ APPDATA: undefined }, () => {
        assert.equal(resolveUserDataDir(), path.join(home, "AppData", "Roaming", "vjtools"));
      });
    });
    withPlatform("linux", () => {
      withEnv({ XDG_CONFIG_HOME: "/fake/xdg" }, () => {
        assert.equal(resolveUserDataDir(), path.join("/fake/xdg", "vjtools"));
      });
      withEnv({ XDG_CONFIG_HOME: undefined }, () => {
        assert.equal(resolveUserDataDir(), path.join(home, ".config", "vjtools"));
      });
    });
  });

  withEnv({ VJTOOLS_USER_DATA_DIR: "/tmp/cli-paths-default" }, () => {
    const defPaths = cliPaths();
    assert.equal(defPaths.serviceId, "default");
    assert.equal(defPaths.logFile, path.join(path.resolve("/tmp/cli-paths-default"), "logs", "mock-cli.log"));
    const subPaths = cliPaths(undefined, "svc-x");
    assert.equal(subPaths.serviceId, "svc-x");
    assert.equal(subPaths.logFile, path.join(path.resolve("/tmp/cli-paths-default"), "logs", "mock-svc-x.log"));
  });
});

// ─── 3. src/cli/config.js ────────────────────────────────────────────────────

test("cli/config.js：host/service 归一化边界、writeRawConfig 失败清理、patchRawConfig、patchServiceConfig 与 hasSpecFiles", (t) => {
  const dir = makeTmpDir(t);
  const configFile = path.join(dir, "config.json");

  // extractMockServices：纯空白 host / 未闭合方括号 / 纯空白 id 与 name / port=0 / 第 2 个无 id
  const { services } = extractMockServices({
    mockServices: [
      { id: "   ", name: "   ", host: "   ", port: 0 },
      { id: "   ", name: "   ", host: "[::1]", port: 4100 },
      { host: "[unclosed", port: 4101 },
    ],
  });
  assert.equal(services[0].id, "default");
  assert.equal(services[0].name, "default");
  assert.equal(services[0].host, "0.0.0.0");
  assert.equal(services[0].port, 3002);
  assert.equal(services[1].id, "svc-2");
  assert.equal(services[1].name, "svc-2");
  assert.equal(services[1].host, "::1");
  assert.equal(services[2].id, "svc-3");
  assert.equal(services[2].host, "[unclosed");

  // patchRawConfig 直接打补丁
  patchRawConfig(configFile, { customFlag: true, mockPort: 3333 });
  assert.equal(readMockConfig(configFile).port, 3333);

  // patchServiceConfig 在已有 mockServices 下不传 serviceId（落默认）+ 改 name + 忽略未知键
  fs.writeFileSync(
    configFile,
    JSON.stringify({
      defaultMockServiceId: "svc-b",
      mockServices: [
        { id: "default", name: "默认", port: 3002 },
        { id: "svc-b", name: "服务B", port: 3003 },
      ],
    }),
  );
  const patched = patchServiceConfig(configFile, undefined, {
    name: "服务B-改名",
    port: 3013,
    ignoredKey: "nope",
  });
  assert.equal(patched.id, "svc-b");
  assert.equal(patched.name, "服务B-改名");
  assert.equal(patched.port, 3013);

  // writeRawConfig：renameSync 抛错时清理 .tmp 并原样抛出
  const renameMock = t.mock.method(fs, "renameSync", () => {
    throw new Error("disk full");
  });
  try {
    assert.throws(() => patchRawConfig(configFile, { mockPort: 3099 }), /disk full/);
  } finally {
    renameMock.mock.restore();
  }
  const leftovers = fs.readdirSync(dir).filter((f) => f.endsWith(".tmp"));
  assert.deepEqual(leftovers, []);

  // hasSpecFiles：目录不存在走 catch 返回 false
  assert.equal(hasSpecFiles(path.join(dir, "not-exists")), false);

  // configUpdatesFromFlags 覆盖 specDir / swaggerServer / serviceAddress / mockAll 驼峰写法
  const updates = configUpdatesFromFlags({
    specDir: dir,
    swaggerServer: "http://127.0.0.1:8080",
    serviceAddress: "/api",
    mockAll: "1",
  });
  assert.equal(updates.mockSpecPath, path.resolve(dir));
  assert.equal(updates.mockAll, true);

  // assertSpecReady 覆盖单文件 specPath（非目录）放行与非默认服务报错带 --service
  const singleFile = writeMinimalSpec(path.join(dir, "spec"));
  assert.doesNotThrow(() => assertSpecReady({ id: "svc-b", specPath: singleFile }));
  assert.throws(() => assertSpecReady({ id: "svc-b", specPath: "" }), /--service svc-b/);
});

// ─── 4. src/cli/index.js ─────────────────────────────────────────────────────

test("cli/index.js：无参帮助、version 子命令、logs -n 校验、handleCliError 全分支与 isMainModule", async (t) => {
  const dir = makeTmpDir(t);

  // 无参数直接跑 CLI → 打帮助，exit 0
  const noArgs = runCliSub([], { env: { VJTOOLS_USER_DATA_DIR: dir } });
  assert.equal(noArgs.status, 0);
  assert.match(noArgs.stdout, /Usage: vjtools/);

  // vjtools version 子命令
  const ver = runCliSub(["version"], { env: { VJTOOLS_USER_DATA_DIR: dir } });
  assert.equal(ver.status, 0);
  assert.match(ver.stdout, /vjtools/);

  // logs -n 非正整数校验
  const badN = runCliSub(["mock", "logs", "-n", "0"], { env: { VJTOOLS_USER_DATA_DIR: dir } });
  assert.equal(badN.status, 1);
  assert.match(badN.stderr, /-n 必须是正整数/);

  // runCli() 内联调用：无参触发 commander.help
  await assert.rejects(() => runCli(["node", "vjtools"]), (err) => err?.code === "commander.help");

  // handleCliError 全分支
  const savedExit = process.exitCode;
  try {
    await captureConsole(() => {
      handleCliError({ code: "commander.help" });
      assert.equal(process.exitCode, 0);

      handleCliError({ code: "commander.helpDisplayed" });
      assert.equal(process.exitCode, 0);

      handleCliError({ code: "commander.version" });
      assert.equal(process.exitCode, 0);

      handleCliError(new CliError("guard", 2));
      assert.equal(process.exitCode, 2);

      handleCliError(new Error("plain error"));
      assert.equal(process.exitCode, 1);

      handleCliError({ code: "commander.unknownOption", exitCode: 9 });
      assert.equal(process.exitCode, 9);

      handleCliError({ code: "commander.unknownOption" });
      assert.equal(process.exitCode, 1);

      handleCliError(new TypeError("unexpected bug"));
      assert.equal(process.exitCode, 1);

      handleCliError("raw string failure");
      assert.equal(process.exitCode, 1);
    });
  } finally {
    process.exitCode = savedExit;
  }

  // isMainModule 全分支
  assert.equal(isMainModule(""), false);
  assert.equal(isMainModule(CLI), true);
  assert.equal(isMainModule(path.join(dir, "nope.js")), false);
  const rpMock = t.mock.method(fs, "realpathSync", () => {
    throw new Error("no realpath");
  });
  try {
    assert.equal(isMainModule(CLI), true);
  } finally {
    rpMock.mock.restore();
  }

  // buildProgram sanity
  assert.ok(buildProgram().commands.some((c) => c.name() === "mock"));
});

// ─── 5. src/cli/mock-tools.js ────────────────────────────────────────────────

test("cli/mock-tools.js：reportRestart(other/other-service/app)、gen 失败/抛错、init 非0、routes/describe/sample/history/reset-sequence 全分支", async (t) => {
  const dir = makeTmpDir(t);
  const otherDir = makeTmpDir(t, "vjtools-other-");
  const specDir = path.join(dir, "specs");
  writeMinimalSpec(specDir);

  // (a) 启动 3 个假 mock health 服务器：other / other-service / app(unknown)
  let historyMode = "entries";
  let resetMode = "ok";
  let fakeOwner = "app";
  let fakeRulesFile = "";
  let fakeUserDataDir = otherDir;
  let fakeServiceId = "svc-x";

  const fakeSrv = await startHttpServer(t, (req, res) => {
    if (req.url === "/__mock/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          ok: true,
          owner: fakeOwner,
          pid: fakeOwner === "cli" ? process.pid : undefined,
          serviceId: fakeServiceId,
          userDataDir: fakeUserDataDir,
          mockRulesFile: fakeRulesFile,
          routes: 2,
          files: 1,
        }),
      );
      return;
    }
    if (req.url === "/__mock/history") {
      if (historyMode === "404") {
        res.writeHead(404);
        res.end("not found");
        return;
      }
      if (historyMode === "500") {
        res.writeHead(500);
        res.end("err");
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify([
          {
            id: 1,
            ts: Date.now(),
            method: "GET",
            status: 200,
            kind: "proxy",
            durationMs: 12,
            path: "/api/a",
            query: null,
          },
          {
            id: 2,
            ts: Date.now(),
            method: "GET",
            status: 200,
            kind: "mock",
            durationMs: 3,
            path: "/api/b",
            query: {},
          },
          {
            id: 3,
            ts: Date.now(),
            method: "POST",
            status: 201,
            kind: "mock",
            source: "rule",
            variant: "vip",
            durationMs: 5,
            path: "/api/c",
            query: { page: "1" },
          },
          {
            id: 4,
            ts: Date.now(),
            method: "GET",
            status: 200,
            kind: "mock",
            source: "rule",
            sequence: "1/2",
            durationMs: 2,
            path: "/api/d",
          },
        ]),
      );
      return;
    }
    if (req.url === "/__mock/sequence/reset") {
      if (resetMode === "404") {
        res.writeHead(404);
        res.end();
        return;
      }
      if (resetMode === "500") {
        res.writeHead(500);
        res.end();
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const cfgFile = path.join(dir, "config.json");
  fs.writeFileSync(
    cfgFile,
    JSON.stringify({
      defaultMockServiceId: "default",
      mockServices: [
        {
          id: "default",
          name: "默认服务",
          specPath: specDir,
          host: "127.0.0.1",
          port: fakeSrv.port,
          serviceAddress: "",
          backendBaseUrl: "",
          mockAll: false,
        },
      ],
    }),
  );

  await withEnv({ VJTOOLS_USER_DATA_DIR: dir, VJTOOLS_MOCK_SERVICE: undefined }, async () => {
    // reportRestart: owner=app(unknown) text + json
    fakeOwner = "app";
    let r = await captureConsole(() => cliConfig({ mockAll: "true" }));
    assert.match(r.stdout, /软件会自动重新加载配置/);
    r = await captureConsole(() => cliConfig({ mockAll: "false", json: true }));
    assert.equal(JSON.parse(r.stdout).mockAll, false);

    // reportRestart: owner=other text + json
    fakeOwner = "cli";
    fakeRulesFile = path.join(otherDir, "mock-assets", "mock-rules.json");
    r = await captureConsole(() => cliConfig({ mockAll: "true" }));
    assert.match(r.stdout, /这里的配置改动对它不生效/);
    r = await captureConsole(() => cliConfig({ mockAll: "false", json: true }));
    assert.equal(JSON.parse(r.stdout).mockAll, false);

    // reportRestart: owner=other-service text + json
    fakeRulesFile = path.join(dir, "mock-assets", "services", "svc-x", "mock-rules.json");
    r = await captureConsole(() => cliConfig({ mockAll: "true" }));
    assert.match(r.stdout, /另一个 Mock 服务/);
    r = await captureConsole(() => cliConfig({ mockAll: "false", json: true }));
    assert.equal(JSON.parse(r.stdout).mockAll, false);

    // routes: 无 summary + --limit 截断 + 非法 --limit
    r = await captureConsole(() => cliRoutes("", { limit: "1" }));
    assert.match(r.stdout, /显示前 1 条/);
    r = await captureConsole(() => cliRoutes("bare", {}));
    assert.match(r.stdout, /\/bare/);
    await assert.rejects(() => cliRoutes("", { limit: "0" }), /--limit 必须是正整数/);

    // describe & sample: 缺 --method / 缺 --path / 找不到路由
    await assert.rejects(() => cliDescribe({ path: "/bare" }), /缺少 --method/);
    await assert.rejects(() => cliDescribe({ method: "GET" }), /缺少 --path/);
    await assert.rejects(() => cliDescribe({ method: "GET", path: "/nope" }), /vjtools mock routes/);

    // describe 富路由（带 requestBody / 长 example / description / 无 type 字段）
    r = await captureConsole(() => cliDescribe({ method: "POST", path: "/items/{id}" }));
    assert.match(r.stdout, /创建条目/);
    assert.match(r.stdout, /operationId createItem/);
    assert.match(r.stdout, /\.\.\./);
    assert.match(r.stdout, /请求体（application\/json）/);

    // describe 裸路由（无 summary / 无 operationId / 无 params / 无 body / 无 response schema）+ --json
    r = await captureConsole(() => cliDescribe({ method: "GET", path: "/bare" }));
    assert.match(r.stdout, /\(无\)/);
    assert.match(r.stdout, /swagger 没有定义响应结构/);
    r = await captureConsole(() => cliDescribe({ method: "GET", path: "/bare", json: true }));
    assert.equal(JSON.parse(r.stdout).sample, null);

    // sample 裸路由 → recommendResponse 抛错被包成 CliError
    await assert.rejects(() => cliSample({ method: "GET", path: "/bare" }), CliError);

    // history: 切回本服务（owner=app 即可读历史）
    fakeOwner = "app";
    r = await captureConsole(() => cliHistory({}));
    assert.match(r.stdout, /proxy/);
    assert.match(r.stdout, /mock:rule\(vip\)/);
    assert.match(r.stdout, /mock:rule\(1\/2\)/);
    assert.match(r.stdout, /\?page=1/);

    // history 404 / 500 / 连接失败 / 非法 kind / 未知 id
    historyMode = "404";
    await assert.rejects(() => cliHistory({}), /旧版 vjtools app/);
    historyMode = "500";
    await assert.rejects(() => cliHistory({}), /HTTP 500/);

    // reset-sequence 404 / 500 / 连接失败
    resetMode = "404";
    await assert.rejects(() => cliResetSequence({}), /不支持按次返回/);
    resetMode = "500";
    await assert.rejects(() => cliResetSequence({}), /HTTP 500/);

    // fetch 连接失败（保留 /__mock/health 正常，只让 history & reset 失败）
    const origFetch = globalThis.fetch;
    t.mock.method(globalThis, "fetch", (url, opts) => {
      if (String(url).includes("/__mock/history") || String(url).includes("/__mock/sequence/reset")) {
        return Promise.reject(new Error("ECONNREFUSED"));
      }
      return origFetch(url, opts);
    });
    await assert.rejects(() => cliHistory({}), /连接失败/);
    await assert.rejects(() => cliResetSequence({}), /连接失败/);
    t.mock.restoreAll();

    // 未运行端口：history 报 exitCode=3
    const deadPort = await freePort();
    patchServiceConfig(cfgFile, "default", { port: deadPort });
    await assert.rejects(
      () => cliHistory({}),
      (e) => e instanceof CliError && e.exitCode === 3,
    );
  });

  // (b) gen 失败抛错（catch 包装为 CliError）与 init 透传报错
  const badSwagger = await startHttpServer(t, (_req, res) => {
    res.writeHead(500);
    res.end("boom");
  });

  const genDir = makeTmpDir(t, "vjtools-gen-");
  await withEnv({ VJTOOLS_USER_DATA_DIR: genDir, VJTOOLS_MOCK_SERVICE: undefined }, async () => {
    await assert.rejects(() => captureConsole(() => cliInit({ swaggerServer: badSwagger.url })), CliError);
    await assert.rejects(() => captureConsole(() => cliGen({})), CliError);
  });
});

// ─── 6. src/cli/mock-daemon.js ───────────────────────────────────────────────

test("cli/mock-daemon.js：辅助函数、detectRunningMock 边界、startDaemon/stopDaemon/withStartLock/waitForDaemonRestart/status/ls/logs 全分支", async (t) => {
  const dir = makeTmpDir(t);
  const specDir = path.join(dir, "specs");
  writeMinimalSpec(specDir);

  // otherDataDirHint：win32 & darwin × default & non-default
  withPlatform("win32", () => {
    assert.match(
      otherDataDirHint({ userDataDir: "C:\\tmp\\d", serviceId: "svc-b" }),
      /\$env:VJTOOLS_USER_DATA_DIR='C:\\tmp\\d'; vjtools mock stop --service svc-b/,
    );
    assert.doesNotMatch(
      otherDataDirHint({ userDataDir: "C:\\tmp\\d", serviceId: "default" }),
      /--service/,
    );
  });
  withPlatform("darwin", () => {
    assert.match(
      otherDataDirHint({ userDataDir: "/tmp/d", serviceId: "svc-b" }),
      /VJTOOLS_USER_DATA_DIR='\/tmp\/d' vjtools mock stop --service svc-b/,
    );
    assert.doesNotMatch(
      otherDataDirHint({ userDataDir: "/tmp/d", serviceId: "default" }),
      /--service/,
    );
  });

  assert.match(ownerLabel({ owner: "cli", startedBy: "app" }), /vjtools app/);
  assert.match(ownerLabel({ owner: "app" }), /旧版 vjtools app/);
  assert.match(ownerLabel({ owner: "unknown" }), /未知来源/);

  // 假 health 服务器：测试 sameFile(!a||!b)、isInsideDir(!filePath||!dirPath)、realpathSync catch fallback、owner=unknown(pid:null)
  let healthBody = {};
  const healthSrv = await startHttpServer(t, (req, res) => {
    if (req.url === "/__mock/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(healthBody));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const nonExistentDir = path.join(dir, "does-not-exist-ud");
  const fakePaths = cliPaths(nonExistentDir, "default");

  // 1) health.mockRulesFile 为空 → sameFile/isInsideDir 早退 → owner=other
  healthBody = {
    ok: true,
    owner: "cli",
    pid: process.pid,
    mockRulesFile: "",
    userDataDir: "/other/dir",
  };
  let found = await detectRunningMock(fakePaths, { host: "127.0.0.1", port: healthSrv.port });
  assert.equal(found.owner, "other");

  // 2) health.mockRulesFile 与 paths.userDataDir 均不存在 → realpathSync catch 走 path.resolve
  healthBody = {
    ok: true,
    owner: "cli",
    pid: process.pid,
    mockRulesFile: path.join(nonExistentDir, "mock-assets", "services", "svc-z", "mock-rules.json"),
    serviceId: "svc-z",
  };
  found = await detectRunningMock(fakePaths, { host: "127.0.0.1", port: healthSrv.port });
  assert.equal(found.owner, "other-service");
  assert.equal(found.serviceId, "svc-z");

  // 3) owner=app 且没有 pid → owner=unknown, pid=null
  healthBody = { ok: true, owner: "app" };
  found = await detectRunningMock(fakePaths, { host: "127.0.0.1", port: healthSrv.port });
  assert.equal(found.owner, "unknown");
  assert.equal(found.pid, null);

  // status --json 在 owner=unknown 且 specPath="" 时覆盖全部 ?? null 分支
  const cfgFile = path.join(dir, "config.json");
  fs.writeFileSync(
    cfgFile,
    JSON.stringify({
      defaultMockServiceId: "default",
      mockServices: [
        { id: "default", name: "默认", host: "127.0.0.1", port: healthSrv.port, specPath: "", mockAll: true },
        { id: "svc-b", name: "服务B", host: "127.0.0.1", port: await freePort(), specPath: specDir, backendBaseUrl: "http://127.0.0.1:9999/", mockAll: false },
        { id: "svc-c", name: "服务C", host: "127.0.0.1", port: await freePort(), specPath: specDir, backendBaseUrl: "", mockAll: false },
      ],
    }),
  );

  await withEnv({ VJTOOLS_USER_DATA_DIR: dir, VJTOOLS_MOCK_SERVICE: undefined }, async () => {
    const stJson = await captureConsole(() => status({ json: true, service: "default" }));
    assert.equal(stJson.value, 0);
    const parsed = JSON.parse(stJson.stdout);
    assert.equal(parsed.owner, "unknown");
    assert.equal(parsed.host, null);
    assert.equal(parsed.specPath, null);

    // status text 未运行（default & svc-b）
    const stDef = await captureConsole(() => status({ service: "svc-b" }));
    assert.equal(stDef.value, 3);
    assert.match(stDef.stdout, /--service svc-b/);

    // listServices text 覆盖 mockAll / backendBaseUrl / 未配后端
    const lsOut = await captureConsole(() => listServices({}));
    assert.match(lsOut.stdout, /全量 mock/);
    assert.match(lsOut.stdout, /http:\/\/127\.0\.0\.1:9999\//);
    assert.match(lsOut.stdout, /未配后端/);

    // serve 当端口上已有 owner=unknown（pid:null）时报错（覆盖 existing.pid ?? "?"）
    await assert.rejects(() => serve({ service: "default" }), /pid \?/);

    // serve 当端口上已有 owner=other（default 与 svc-b 各测一次）
    healthBody = {
      ok: true,
      owner: "cli",
      pid: process.pid,
      serviceId: "other-svc",
      userDataDir: "/tmp/another-dir",
      mockRulesFile: "/tmp/another-dir/mock-assets/mock-rules.json",
    };
    await assert.rejects(() => serve({ service: "default" }), /另一个数据目录/);
    // logs 当 running.owner === "other"
    const otherLogs = await captureConsole(() => logs({ service: "default" }));
    assert.equal(otherLogs.value, 0);
    assert.match(otherLogs.stdout, /日志在那个数据目录/);

    // 把 svc-b 端口也临时指向 healthSrv 测 serve other 分支的 --service svc-b
    const cfgBackup = fs.readFileSync(cfgFile, "utf8");
    const cfgObj = JSON.parse(cfgBackup);
    cfgObj.mockServices[1].port = healthSrv.port;
    fs.writeFileSync(cfgFile, JSON.stringify(cfgObj));
    try {
      await assert.rejects(() => serve({ service: "svc-b" }), /--service svc-b/);
      await assert.rejects(() => startDaemon({ serviceId: "svc-b" }), /--service svc-b/);
    } finally {
      fs.writeFileSync(cfgFile, cfgBackup);
    }

    // serve 端口被普通 TCP 占用（EADDRINUSE）→ macOS 与 win32、default 与 svc-b
    const tcpBlocker = net.createServer((sock) => sock.destroy());
    await new Promise((resolve) => tcpBlocker.listen(0, "127.0.0.1", resolve));
    const blockedPort = tcpBlocker.address().port;
    t.after(() => new Promise((resolve) => tcpBlocker.close(resolve)));

    patchServiceConfig(cfgFile, "svc-b", { port: blockedPort });
    await assert.rejects(() => serve({ service: "svc-b" }), /lsof -nP -iTCP/);
    await withPlatform("win32", async () => {
      await assert.rejects(() => serve({ service: "svc-b" }), /netstat -ano/);
    });

    // serve 非 EADDRINUSE 启动错误（非法 host）→ line 296 throw err
    patchServiceConfig(cfgFile, "svc-b", { host: "256.256.256.256", port: await freePort() });
    await assert.rejects(() => serve({ service: "svc-b" }), (e) => !(e instanceof CliError));

    // startDaemon / stopDaemon 不传 paths（走内部 resolve）+ 传 paths 不传 serviceId + 0.0.0.0 wildcard host
    const freeP = await freePort();
    patchServiceConfig(cfgFile, "svc-b", { host: "0.0.0.0", port: freeP });
    const started = await startDaemon({ serviceId: "svc-b" });
    assert.equal(started.status, "started");
    try {
      // status text 打印 0.0.0.0 局域网地址（覆盖 printRunning lines 411-414）
      const stWild = await captureConsole(() => status({ service: "svc-b" }));
      assert.match(stWild.stdout, /所有网卡/);
      // stopDaemon 不传 paths
      const stopped = await stopDaemon({ serviceId: "svc-b" });
      assert.equal(stopped.status, "stopped");
      // stopDaemon 传 paths 不传 serviceId（此时已停）
      const notRun = await stopDaemon({ paths: cliPaths(dir, "svc-b") });
      assert.equal(notRun.status, "not-running");
    } finally {
      await stopDaemon({ serviceId: "svc-b" }).catch(() => {});
    }

    // withStartLock：锁文件竞态消失（readFileSync 抛 ENOENT）+ tryCreateLock 非 EEXIST 错 + 锁超时
    const pC = cliPaths(dir, "svc-c");
    fs.mkdirSync(pC.mockAssetsDir, { recursive: true });
    const lockFile = path.join(pC.mockAssetsDir, "mock-starting.lock");

    // (i) tryCreateLock 遇 EPERM
    {
      const linkMock = t.mock.method(fs, "linkSync", () => {
        const e = new Error("perm");
        e.code = "EPERM";
        throw e;
      });
      try {
        await assert.rejects(() => startDaemon({ paths: pC }), /perm/);
      } finally {
        linkMock.mock.restore();
      }
    }

    // (ii) 锁文件在 readFileSync 时消失 → 命中 catch { continue } 然后正常拿到锁
    {
      fs.writeFileSync(lockFile, String(process.pid));
      const origRead = fs.readFileSync;
      let tripped = false;
      const readMock = t.mock.method(fs, "readFileSync", (...args) => {
        if (!tripped && args[0] === lockFile) {
          tripped = true;
          fs.rmSync(lockFile, { force: true });
          const e = new Error("gone");
          e.code = "ENOENT";
          throw e;
        }
        return origRead.apply(fs, args);
      });
      // 用 bad execPath 让拿到锁后快速退出，避免真起守护进程
      try {
        await assert.rejects(
          () => startDaemon({ paths: pC, execPath: "/nonexistent/node-bin" }),
          /无法运行/,
        );
      } finally {
        readMock.mock.restore();
        fs.rmSync(lockFile, { force: true });
      }
      assert.equal(tripped, true);
    }

    // (iii) 锁文件被活 PID 持有且 Date.now 超过 deadline → 报超时
    {
      fs.writeFileSync(lockFile, String(process.pid));
      const baseNow = Date.now();
      let calls = 0;
      const nowMock = t.mock.method(Date, "now", () => {
        calls++;
        // 第 1 次计算 deadline；第 2 次计算 ageMs；第 3 次检查 Date.now() > deadline
        return calls <= 2 ? baseNow : baseNow + 120_000;
      });
      try {
        await assert.rejects(() => startDaemon({ paths: pC }), /等待另一个 mock 启动操作超时/);
      } finally {
        nowMock.mock.restore();
        fs.rmSync(lockFile, { force: true });
      }
    }

    // tailText catch 分支：spawnDaemon 子进程立刻退出，且 logFile 在读取前被删
    {
      const exitScript = path.join(dir, "exit-fast.sh");
      fs.writeFileSync(exitScript, `#!/bin/sh\nrm -f "${pC.logFile}"\nexit 1\n`, { mode: 0o755 });
      await assert.rejects(
        () => startDaemon({ paths: pC, execPath: exitScript }),
        /没有日志输出/,
      );
    }

    // spawnDaemon 超时（default 和 svc-c 各跑一次，用快速 Date.now 跳转，不真等 60s）
    {
      const sleepScript = path.join(dir, "sleep-forever.sh");
      fs.writeFileSync(sleepScript, "#!/bin/sh\nsleep 30\n", { mode: 0o755 });
      for (const sid of ["default", "svc-c"]) {
        if (sid === "default") {
          patchServiceConfig(cfgFile, "default", { specPath: specDir, port: await freePort() });
        }
        const p = cliPaths(dir, sid);
        const baseNow = Date.now();
        let nowCalls = 0;
        const nowMock = t.mock.method(Date, "now", () => {
          nowCalls++;
          // 前 3 次覆盖 withStartLock + spawnDaemon deadline；第 4 次跳过 while 循环触发超时
          return nowCalls <= 3 ? baseNow : baseNow + 120_000;
        });
        let timeoutMsg = "";
        try {
          await assert.rejects(
            () => startDaemon({ paths: p, serviceId: sid, execPath: sleepScript }),
            (err) => {
              timeoutMsg = err.message;
              return /等待 mock 启动超时/.test(err.message);
            },
          );
        } finally {
          nowMock.mock.restore();
        }
        const pidMatch = timeoutMsg.match(/kill (\d+)/);
        if (pidMatch) {
          try {
            process.kill(Number(pidMatch[1]), "SIGKILL");
          } catch {
            // already exited
          }
        }
      }
    }

    // waitForDaemonRestart 超时（不传 paths 用默认 cliPaths()，以及传 svc-c）
    {
      const baseNow = Date.now();
      let c = 0;
      const nowMock = t.mock.method(Date, "now", () => (++c === 1 ? baseNow : baseNow + 120_000));
      try {
        await assert.rejects(
          () => waitForDaemonRestart({ running: { pid: process.pid, startedAt: "x" } }),
          /没等到 mock 按新配置重启完成/,
        );
      } finally {
        nowMock.mock.restore();
      }
      c = 0;
      const nowMock2 = t.mock.method(Date, "now", () => (++c === 1 ? baseNow : baseNow + 120_000));
      try {
        await assert.rejects(
          () => waitForDaemonRestart({ paths: pC, running: { pid: process.pid, startedAt: "x" } }),
          /--service svc-c/,
        );
      } finally {
        nowMock2.mock.restore();
      }
    }

    // stopDaemon SIGKILL 兜底 + killQuietly ESRCH / EPERM
    {
      // 起一个忽略 SIGTERM 并响应 /__mock/health 的子进程
      const stubPort = await freePort();
      const stubborn = spawn(
        process.execPath,
        [
          "-e",
          `const http = require("node:http");
          process.on("SIGTERM", () => {});
          const s = http.createServer((req, res) => {
            res.writeHead(200, {"content-type":"application/json"});
            res.end(JSON.stringify({ ok: true, owner: "cli", pid: process.pid }));
          });
          s.listen(${stubPort}, "127.0.0.1", () => console.log("READY"));`,
        ],
        { stdio: ["ignore", "pipe", "ignore"] },
      );
      t.after(() => {
        try {
          stubborn.kill("SIGKILL");
        } catch {
          // already exited
        }
      });
      await new Promise((resolve) => {
        stubborn.stdout.on("data", (d) => {
          if (String(d).includes("READY")) resolve();
        });
      });

      writeMockRuntime(pC.mockAssetsDir, {
        owner: "cli",
        serviceId: "svc-c",
        pid: stubborn.pid,
        host: "127.0.0.1",
        port: stubPort,
        logFile: pC.logFile,
      });

      // 用 Date.now 立即跳过 5s 等待，直接触发 SIGKILL
      const baseNow = Date.now();
      let n = 0;
      const nowMock = t.mock.method(Date, "now", () => (++n === 1 ? baseNow : baseNow + 10_000));
      try {
        const res = await stopDaemon({ paths: pC, serviceId: "svc-c" });
        assert.equal(res.status, "stopped");
      } finally {
        nowMock.mock.restore();
      }

      // killQuietly: ESRCH 静默忽略、EPERM 抛出
      writeMockRuntime(pC.mockAssetsDir, {
        owner: "cli",
        serviceId: "svc-c",
        pid: process.pid,
        host: "127.0.0.1",
        port: healthSrv.port,
        logFile: pC.logFile,
      });
      healthBody = { ok: true, owner: "cli", pid: process.pid };
      const origKill = process.kill;
      let killMode = "ESRCH";
      const killMock = t.mock.method(process, "kill", (pid, sig) => {
        if (sig === 0) return origKill.call(process, pid, 0);
        const e = new Error(killMode);
        e.code = killMode;
        throw e;
      });
      try {
        // EPERM → 直接抛出
        killMode = "EPERM";
        await assert.rejects(() => stopDaemon({ paths: pC, serviceId: "svc-c" }), /EPERM/);

        // ESRCH → 吞掉；让 Date.now 跳过等待且第 2 次 kill(0) 也按已退出处理
        killMode = "ESRCH";
        let aliveCalls = 0;
        killMock.mock.restore();
        const killMock2 = t.mock.method(process, "kill", (pid, sig) => {
          if (sig === 0) {
            aliveCalls++;
            if (aliveCalls <= 1) return true;
            const e = new Error("ESRCH");
            e.code = "ESRCH";
            throw e;
          }
          const e = new Error("ESRCH");
          e.code = "ESRCH";
          throw e;
        });
        try {
          const stoppedEsrch = await stopDaemon({ paths: pC, serviceId: "svc-c" });
          assert.equal(stoppedEsrch.status, "stopped");
        } finally {
          killMock2.mock.restore();
        }
      } finally {
        killMock.mock.restore();
      }
    }

    // logs --follow：stub fs.watchFile 覆盖新增字节、无变化、截断回绕（curr.size < offset）与 SIGINT 干净退出
    {
      fs.mkdirSync(path.dirname(pC.logFile), { recursive: true });
      fs.writeFileSync(pC.logFile, "line1\n");
      let watchCb = null;
      let unwatched = false;
      const wfMock = t.mock.method(fs, "watchFile", (_file, _opts, cb) => {
        watchCb = cb;
      });
      const uwfMock = t.mock.method(fs, "unwatchFile", () => {
        unwatched = true;
      });
      const origOnce = process.once.bind(process);
      let sigintHandler = null;
      const onceMock = t.mock.method(process, "once", (evt, fn) => {
        if (evt === "SIGINT") sigintHandler = fn;
        return origOnce(evt, fn);
      });
      try {
        const pending = logs({ follow: true, service: "svc-c", lines: 10 });
        for (let i = 0; i < 50 && !watchCb; i++) await sleep(10);
        assert.ok(watchCb && sigintHandler);
        const size1 = fs.statSync(pC.logFile).size;
        // 1) 无变化 → early return
        watchCb({ size: size1 });
        // 2) 追加内容 → 流式输出
        fs.appendFileSync(pC.logFile, "line2\n");
        watchCb({ size: fs.statSync(pC.logFile).size });
        await sleep(20);
        // 3) 截断回绕（curr.size < offset）→ offset 归 0 并重读
        fs.writeFileSync(pC.logFile, "x\n");
        watchCb({ size: fs.statSync(pC.logFile).size });
        await sleep(20);
        // 4) 触发 SIGINT 干净结束 logs --follow
        sigintHandler();
        assert.equal(await pending, 0);
        assert.equal(unwatched, true);
      } finally {
        onceMock.mock.restore();
        uwfMock.mock.restore();
        wfMock.mock.restore();
      }
    }
  });
});

// ─── 7. src/cli/mock-daemon.js serve() 内部事件循环（chokidar / shutdown / signal）──

test("cli/mock-daemon.js：serve() 内部 configWatcher（删文件/重启失败/错误）、启动期删服务补查、SIGINT 与 uncaughtException", async (t) => {
  const dir = makeTmpDir(t);
  const specDir = path.join(dir, "specs");
  writeMinimalSpec(specDir);
  const p1 = await freePort();
  const cfgFile = path.join(dir, "config.json");
  const writeCfg = (services) =>
    fs.writeFileSync(cfgFile, JSON.stringify({ defaultMockServiceId: "default", mockServices: services }));

  writeCfg([
    { id: "default", name: "默认", host: "127.0.0.1", port: p1, specPath: specDir, mockAll: true },
    { id: "svc-b", name: "服务B", host: "127.0.0.1", port: await freePort(), specPath: specDir, mockAll: true },
  ]);

  await withEnv({ VJTOOLS_USER_DATA_DIR: dir, VJTOOLS_MOCK_SERVICE: undefined }, async () => {
    // 准备一个假的 chokidar watcher，可控触发 all / error / close reject
    const watchers = [];
    const watchMock = t.mock.method(chokidar, "watch", () => {
      const ee = new EventEmitter();
      ee.close = async () => {
        if (ee._failClose) throw new Error("close boom");
      };
      watchers.push(ee);
      return ee;
    });

    const exitCodes = [];
    const exitMock = t.mock.method(process, "exit", (code) => {
      exitCodes.push(code);
    });

    // 记录 serve 注册的新监听器，测试完移除避免污染其它用例
    const origOn = process.on.bind(process);
    const addedListeners = [];
    const onMock = t.mock.method(process, "on", (evt, fn) => {
      addedListeners.push([evt, fn]);
      return origOn(evt, fn);
    });

    const cleanupListeners = () => {
      for (const [evt, fn] of addedListeners.splice(0)) {
        process.removeListener(evt, fn);
      }
    };

    try {
      // 场景 A：正常启动 serve，触发 watcher error、config 暂缺、重启失败（端口冲突 → shutdown(1)）、二次 shutdown、SIGINT、uncaughtException
      await captureConsole(() => serve({ service: "default" }));
      const w1 = watchers.at(-1);
      assert.ok(w1);

      // 触发 SSE 订阅并立即断开（覆盖 subscribe / emit）
      const sseRes = await fetch(`http://127.0.0.1:${p1}/__mock/events`);
      await sseRes.body?.cancel();

      // watcher error 事件（Error 对象 & 字符串）
      w1.emit("error", new Error("watch err"));
      w1.emit("error", "raw watch err");

      // config.json 短暂不存在 → 忽略不退出（line 349）
      const savedCfg = fs.readFileSync(cfgFile, "utf8");
      fs.rmSync(cfgFile);
      w1.emit("all", "unlink", cfgFile);
      await sleep(30);
      assert.equal(exitCodes.length, 0);

      // 恢复 config.json，但把端口改到一个已被 TCP 占用的端口 → 重启失败走 shutdown(1)（lines 368-371, 333）
      const blocker = net.createServer((sock) => sock.destroy());
      await new Promise((resolve) => blocker.listen(0, "127.0.0.1", resolve));
      const blockedPort = blocker.address().port;
      t.after(() => new Promise((resolve) => blocker.close(resolve)));

      const nextCfg = JSON.parse(savedCfg);
      nextCfg.mockServices[0].port = blockedPort;
      fs.writeFileSync(cfgFile, JSON.stringify(nextCfg));
      w1._failClose = true; // 顺便覆盖 configWatcher.close().catch(() => {})
      w1.emit("all", "change", cfgFile);
      for (let i = 0; i < 50 && exitCodes.length === 0; i++) await sleep(20);
      assert.equal(exitCodes[0], 1);

      // 此时 exiting 已经为 true：再触发 all、SIGINT、uncaughtException 覆盖早退与监听回调
      w1.emit("all", "change", cfgFile);
      await sleep(20);
      const sigintFn = addedListeners.find(([e]) => e === "SIGINT")?.[1];
      const uncaughtFn = addedListeners.find(([e]) => e === "uncaughtException")?.[1];
      assert.ok(sigintFn && uncaughtFn);
      await captureConsole(() => {
        sigintFn();
        uncaughtFn(new Error("boom"));
        uncaughtFn("plain boom");
      });
      cleanupListeners();

      // 场景 B：补查分支（lines 381-386）——chokidar.watch 被调用时恰好 svc-b 已从 config.json 删除
      exitCodes.length = 0;
      const p2 = await freePort();
      writeCfg([
        { id: "default", name: "默认", host: "127.0.0.1", port: await freePort(), specPath: specDir, mockAll: true },
        { id: "svc-b", name: "服务B", host: "127.0.0.1", port: p2, specPath: specDir, mockAll: true },
      ]);
      watchMock.mock.mockImplementationOnce(() => {
        // 模拟 startServer 加载期间 svc-b 被从 config.json 移除
        writeCfg([
          { id: "default", name: "默认", host: "127.0.0.1", port: p2 + 1, specPath: specDir, mockAll: true },
        ]);
        const ee = new EventEmitter();
        ee.close = async () => {};
        return ee;
      });
      await captureConsole(() => serve({ service: "svc-b" }));
      assert.equal(exitCodes[0], 0);
      cleanupListeners();
    } finally {
      cleanupListeners();
      onMock.mock.restore();
      exitMock.mock.restore();
      watchMock.mock.restore();
    }
  });
});

// ─── 8. src/cli/rule.js ──────────────────────────────────────────────────────

test("cli/rule.js：缺值/边界校验、--enabled、无 stdin 含 variants/sequence、stdin(TTY/file/FIFO/error) 与 --from-history 失败", async (t) => {
  const dir = makeTmpDir(t);
  const env = { VJTOOLS_USER_DATA_DIR: dir };

  // --scene 无值、--method 空白、--name 超长、--file 无值
  let r = runCliSub(["mock", "rule", "new-scene", "--scene"], { env });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /--scene 需要一个场景名/);

  r = runCliSub(["mock", "rule", "get", "--path", "/a", "--method", "   "], { env });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /--method 不能为空/);

  r = runCliSub(
    ["mock", "rule", "set-variant", "--path", "/a", "--method", "GET", "--name", "a".repeat(61)],
    { env },
  );
  assert.equal(r.status, 1);
  assert.match(r.stderr, /变体名过长/);

  r = runCliSub(["mock", "rule", "list", "--file"], { env });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /--file 需要一个规则文件路径/);

  // list 展示 method="" 和 method="*" 的无效规则
  const rulesFile = path.join(dir, "mock-assets", "mock-rules.json");
  fs.mkdirSync(path.dirname(rulesFile), { recursive: true });
  fs.writeFileSync(
    rulesFile,
    JSON.stringify([
      { method: "", path: "/no-method", response: {} },
      { method: "*", path: "/star-method", response: {} },
    ]),
  );
  r = runCliSub(["mock", "rule", "list"], { env });
  assert.equal(r.status, 0);
  assert.match(r.stdout, /method 无效/);

  // set --enabled & set-variant --enabled
  fs.writeFileSync(rulesFile, "[]");
  r = runCliSub(["mock", "rule", "set", "--method", "GET", "--path", "/t", "--disabled"], {
    env,
    input: JSON.stringify({ ok: 1 }),
  });
  assert.equal(r.status, 0);
  r = runCliSub(["mock", "rule", "set", "--method", "GET", "--path", "/t", "--enabled"], {
    env,
    input: "",
  });
  assert.equal(r.status, 0);
  assert.equal(JSON.parse(fs.readFileSync(rulesFile, "utf8"))[0].enabled, true);

  r = runCliSub(
    [
      "mock",
      "rule",
      "set-variant",
      "--method",
      "GET",
      "--path",
      "/t",
      "--name",
      "v1",
      "--when-query",
      "a=1",
      "--disabled",
    ],
    { env, input: JSON.stringify({ v: 1 }) },
  );
  assert.equal(r.status, 0);
  r = runCliSub(
    ["mock", "rule", "set-variant", "--method", "GET", "--path", "/t", "--name", "v1", "--enabled"],
    { env, input: "" },
  );
  assert.equal(r.status, 0);
  assert.equal(JSON.parse(fs.readFileSync(rulesFile, "utf8"))[0].variants[0].enabled, true);

  // set 无 stdin 且已有 variants（无顶层 response）和已有 sequence（无顶层 response）→ 命中 line 365 两个分支
  fs.writeFileSync(
    rulesFile,
    JSON.stringify([
      { method: "GET", path: "/only-var", variants: [{ name: "v", when: { query: { a: "1" } }, response: { x: 1 } }] },
      { method: "GET", path: "/only-seq", sequence: [{ response: { y: 1 } }] },
    ]),
  );
  r = runCliSub(["mock", "rule", "set", "--method", "GET", "--path", "/only-var", "--delay", "10"], {
    env,
    input: "",
  });
  assert.equal(r.status, 0);
  r = runCliSub(["mock", "rule", "set", "--method", "GET", "--path", "/only-seq", "--delay", "10"], {
    env,
    input: "",
  });
  assert.equal(r.status, 0);

  // stdin: 文件 fd（stat.isFile() === true）
  const jsonFile = path.join(dir, "body.json");
  fs.writeFileSync(jsonFile, JSON.stringify({ fromFile: true }));
  const fd = fs.openSync(jsonFile, "r");
  try {
    r = runCliSub(["mock", "rule", "set", "--method", "GET", "--path", "/from-file"], {
      env,
      stdio: [fd, "pipe", "pipe"],
    });
    assert.equal(r.status, 0);
  } finally {
    fs.closeSync(fd);
  }

  // stdin: shell FIFO 管道（stat.isFIFO() === true）
  const fifoRes = spawnSync(
    "sh",
    ["-c", `printf '{"fromFifo":true}' | "${process.execPath}" "${CLI}" mock rule set --method GET --path /from-fifo`],
    { encoding: "utf8", env: { ...process.env, ...env } },
  );
  assert.equal(fifoRes.status, 0);

  // stdin: isTTY === true & stdin error 事件（在隔离 node -e 子进程里测，既不污染当前 stdin 又计入 V8 覆盖率）
  const ruleUrl = new URL("../src/cli/rule.js", import.meta.url).href;
  const ttyScript = `
    import { createRuleCommand } from ${JSON.stringify(ruleUrl)};
    Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
    const cmd = createRuleCommand();
    await cmd.parseAsync(["node", "rule", "set", "--method", "GET", "--path", "/from-tty"]);
  `;
  const ttyRes = spawnSync(process.execPath, ["--input-type=module", "-e", ttyScript], {
    encoding: "utf8",
    env: { ...process.env, ...env },
  });
  assert.equal(ttyRes.status, 0);

  const errScript = `
    import { createRuleCommand } from ${JSON.stringify(ruleUrl)};
    const cmd = createRuleCommand();
    setTimeout(() => process.stdin.emit("error", new Error("stdin exploded")), 20);
    try {
      await cmd.parseAsync(["node", "rule", "set", "--method", "GET", "--path", "/from-err"]);
      process.exit(2);
    } catch (e) {
      if (!/stdin exploded/.test(e.message)) process.exit(3);
      process.stdin.destroy();
    }
  `;
  const errChild = spawn(process.execPath, ["--input-type=module", "-e", errScript], {
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, ...env },
  });
  const errCode = await new Promise((resolve) => errChild.on("exit", resolve));
  assert.equal(errCode, 0);

  // --from-history：HTTP 500 与 fetch 连接失败（lines 204-205）
  let histErrMode = "500";
  const histSrv = await startHttpServer(t, (req, res) => {
    if (req.url === "/__mock/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, owner: "app" }));
      return;
    }
    res.writeHead(500);
    res.end("err");
  });
  fs.writeFileSync(
    path.join(dir, "config.json"),
    JSON.stringify({ mockHost: "127.0.0.1", mockPort: histSrv.port }),
  );

  await withEnv({ VJTOOLS_USER_DATA_DIR: dir, VJTOOLS_MOCK_SERVICE: undefined }, async () => {
    const cmd = createRuleCommand();
    cmd.exitOverride();
    await assert.rejects(
      () => cmd.parseAsync(["node", "rule", "set", "--from-history", "1"]),
      /HTTP 500/,
    );

    const origFetch = globalThis.fetch;
    t.mock.method(globalThis, "fetch", (url, opts) => {
      if (String(url).includes("/__mock/history")) return Promise.reject(new Error("net down"));
      return origFetch(url, opts);
    });
    try {
      const cmd2 = createRuleCommand();
      cmd2.exitOverride();
      await assert.rejects(
        () => cmd2.parseAsync(["node", "rule", "set", "--from-history", "1"]),
        /连接失败/,
      );
    } finally {
      t.mock.restoreAll();
    }
    void histErrMode;
  });
});

// ─── 9. CLI 多服务管理命令：mock add / rm / use / config --name 全分支 ──────

test("cli 多服务生命周期命令：add / rm / use / config --name 与底层 API 全分支", async (t) => {
  const dir = makeTmpDir(t, "vjtools-crud-");
  const specDir = path.join(dir, "specs");
  writeMinimalSpec(specDir);
  const env = { VJTOOLS_USER_DATA_DIR: dir };
  const cfgFile = path.join(dir, "config.json");

  const p0 = await freePort();
  const p1 = await freePort();
  const p2 = await freePort();
  // 从旧版扁平 config.json 开始（没有 mockServices）
  fs.writeFileSync(
    cfgFile,
    JSON.stringify({ mockHost: "127.0.0.1", mockPort: p0, mockSpecPath: specDir }),
  );

  // 1) 在旧版扁平配置上用 config --name 重命名默认服务 → 升级为 mockServices；空 --name 报错
  let r = runCliSub(["mock", "config", "--name", "主业务"], { env });
  assert.equal(r.status, 0);
  assert.match(r.stdout, /主业务 \(default\)/);
  assert.equal(JSON.parse(fs.readFileSync(cfgFile, "utf8")).mockServices[0].name, "主业务");

  r = runCliSub(["mock", "config", "--name", "   "], { env });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /--name 不能为空/);

  r = runCliSub(["mock", "config", "--name"], { env });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /--name 需要一个值/);

  // 2) 重置为旧版扁平配置，验证 add 直接从扁平配置升级并自动生成 ID 与端口
  fs.writeFileSync(
    cfgFile,
    JSON.stringify({ mockHost: "127.0.0.1", mockPort: p0, mockSpecPath: specDir }),
  );
  r = runCliSub(["mock", "add", "运营端"], { env });
  assert.equal(r.status, 0);
  assert.match(r.stdout, /已新建 Mock 服务：运营端/);
  let raw = JSON.parse(fs.readFileSync(cfgFile, "utf8"));
  assert.equal(raw.mockServices.length, 2);
  const autoId = raw.mockServices[1].id;
  assert.ok(fs.existsSync(cliPaths(dir, autoId).rulesFile));

  // 3) add 带 --id / --name / --port / --backend / --mock-all / --default（text 与 --json）
  r = runCliSub(
    [
      "mock",
      "add",
      "--id",
      "svc-pay",
      "--name",
      "支付端",
      "--host",
      "127.0.0.1",
      "--port",
      String(p1),
      "--spec-dir",
      specDir,
      "--backend",
      "http://127.0.0.1:9001",
      "--mock-all",
      "true",
      "--default",
    ],
    { env },
  );
  assert.equal(r.status, 0);
  assert.match(r.stdout, /已设为默认服务/);
  raw = JSON.parse(fs.readFileSync(cfgFile, "utf8"));
  assert.equal(raw.defaultMockServiceId, "svc-pay");
  assert.equal(raw.mockPort, p1);

  // 4) add --copy-from svc-pay --json（不传 name 时默认用 id，自动顺延端口）
  r = runCliSub(
    ["mock", "add", "--id", "svc-copy", "--copy-from", "svc-pay", "--port", String(p2), "--json"],
    { env },
  );
  assert.equal(r.status, 0);
  const addedJson = JSON.parse(r.stdout);
  assert.equal(addedJson.service.id, "svc-copy");
  assert.equal(addedJson.service.name, "svc-copy");
  assert.equal(addedJson.service.backendBaseUrl, "http://127.0.0.1:9001/");
  assert.equal(addedJson.service.mockAll, true);

  // 5) add 各种校验错误：非法 --id / 重复 --id / 端口冲突 / 缺值 --id / 缺值 --copy-from
  r = runCliSub(["mock", "add", "--id", "bad id!"], { env });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /Mock 服务 ID 非法/);

  r = runCliSub(["mock", "add", "--id", "svc-pay"], { env });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /Mock 服务 ID 已存在/);

  r = runCliSub(["mock", "add", "--id", "svc-dup-port", "--port", String(p1)], { env });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /已被另一个 Mock 服务/);

  r = runCliSub(["mock", "add", "--id"], { env });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /--id 需要一个值/);

  r = runCliSub(["mock", "add", "--copy-from"], { env });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /--copy-from 需要一个值/);

  // 6) use 切换默认服务：切换成功、已是默认、--json
  r = runCliSub(["mock", "use", "svc-pay"], { env });
  assert.equal(r.status, 0);
  assert.match(r.stdout, /默认服务已经是/);

  r = runCliSub(["mock", "use", "default"], { env });
  assert.equal(r.status, 0);
  assert.match(r.stdout, /默认服务已切换为/);

  r = runCliSub(["mock", "use", "支付端", "--json"], { env });
  assert.equal(r.status, 0);
  const useJson = JSON.parse(r.stdout);
  assert.equal(useJson.defaultServiceId, "svc-pay");
  assert.equal(useJson.changed, true);

  // 7) 启动 svc-pay 后台进程，再执行 mock rm svc-pay：自动停机、清隔离目录与日志、自动切换默认服务
  t.after(async () => {
    await stopDaemon({ paths: cliPaths(dir, "svc-pay"), serviceId: "svc-pay" }).catch(() => {});
    await stopDaemon({ paths: cliPaths(dir, "default"), serviceId: "default" }).catch(() => {});
  });
  const startRes = runCliSub(["mock", "start", "--service", "svc-pay"], { env });
  assert.equal(startRes.status, 0, startRes.stderr);
  const payPaths = cliPaths(dir, "svc-pay");
  assert.ok(fs.existsSync(payPaths.mockAssetsDir));
  assert.ok(fs.existsSync(payPaths.logFile));

  r = runCliSub(["mock", "rm", "svc-pay"], { env });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /已删除 Mock 服务：支付端（svc-pay）/);
  assert.match(r.stdout, /已停止对应的后台进程/);
  assert.match(r.stdout, /默认服务已切换为：default/);
  assert.equal(fs.existsSync(payPaths.mockAssetsDir), false);
  assert.equal(fs.existsSync(payPaths.logFile), false);

  // 8) mock rm --json 删除未启动的非默认服务
  r = runCliSub(["mock", "rm", autoId, "--json"], { env });
  assert.equal(r.status, 0);
  const rmJson = JSON.parse(r.stdout);
  assert.equal(rmJson.removed.id, autoId);
  assert.equal(rmJson.stopped, false);
  assert.equal(rmJson.defaultChanged, false);

  // 9) 删除 default 服务时绝不误删根 mock-assets/，默认切到 svc-copy
  const defRules = cliPaths(dir, "default").rulesFile;
  fs.mkdirSync(path.dirname(defRules), { recursive: true });
  fs.writeFileSync(defRules, "[]");
  r = runCliSub(["mock", "rm", "default"], { env });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /默认服务已切换为：svc-copy/);
  assert.equal(fs.existsSync(defRules), true);

  // 10) 只剩最后 1 个服务时拒绝删除（且不误停它的后台进程）
  r = runCliSub(["mock", "rm", "svc-copy"], { env });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /至少需要保留一个 Mock 服务/);

  // 11) 直接调底层函数覆盖 App 风格参数（specPath / backendBaseUrl / vjToken）与默认参数分支
  await withEnv({ VJTOOLS_USER_DATA_DIR: dir, VJTOOLS_MOCK_SERVICE: undefined }, async () => {
    const p3 = await freePort();
    const added = addMockService({
      id: "svc-app",
      name: "App创建",
      specPath: specDir,
      backendBaseUrl: "http://127.0.0.1:9111",
      vjToken: " tok-123 ",
      port: p3,
    });
    assert.equal(added.service.specPath, path.resolve(specDir));
    assert.equal(added.service.backendBaseUrl, "http://127.0.0.1:9111/");
    assert.equal(added.service.vjToken, "tok-123");

    // 同配置层 addMockServiceConfig / setDefaultMockServiceConfig / removeMockServiceConfig 默认参数兜底
    const used = useMockService({ service: "svc-app" });
    assert.equal(used.defaultServiceId, "svc-app");
    assert.equal(setDefaultMockServiceConfig(cfgFile, "svc-app").changed, false);

    // 测 removeService / addService / useService 默认参数与直接调用
    await captureConsole(async () => {
      await removeService("svc-app");
      assert.throws(() => removeMockServiceConfig(cfgFile, "svc-copy"), /至少需要保留一个 Mock 服务/);
      await addService("临时服务", { id: "svc-tmp" });
      await useService("svc-tmp");
      await removeMockService({ service: "svc-tmp" });
    });

    // 无参 addMockServiceConfig / addMockService 默认选项
    const autoAdded = addMockServiceConfig(cfgFile);
    assert.ok(autoAdded.service.id.startsWith("svc-"));
    await removeMockService({ service: autoAdded.service.id });
    const autoAdded2 = addMockService();
    await removeMockService({ service: autoAdded2.service.id });
    assert.equal(useMockService().changed, false);
    await assert.rejects(() => removeMockService(), /至少需要保留一个 Mock 服务/);
  });
});

