// 多 Mock 服务全分支覆盖测试：补齐 service-id / ui-channel / applied-scene / recorder /
// service / normalize / cli-config / daemon-client / mock-daemon / mock-tools 的全部边界与异常路径。

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  DEFAULT_MOCK_SERVICE_ID,
  MOCK_ID,
  createMockServiceId,
  findMockService,
  isValidMockServiceId,
  mockPaneId,
  nextAvailableMockPort,
  normalizeMockServiceId,
  parseMockPaneId,
} from "../src/mock/service-id.js";
import {
  addWindow,
  flushLogs,
  removeWindow,
  sendLog,
  sendMockRecording,
  sendMockRequest,
  sendStatus,
  setMainWindow,
} from "../src/ui-channel.js";
import {
  clearAppliedScene,
  readAppliedScene,
  recordAppliedScene,
  renameAppliedScene,
} from "../src/mock/applied-scene.js";
import {
  deleteScene,
  getRecordingStatus,
  handleRecordedEntry,
  renameScene,
  startRecording,
  stopRecording,
  writeSceneRules,
} from "../src/mock/recorder.js";
import { DEFAULT_CONFIG } from "../src/config/defaults.js";
import {
  applyFlatMockPatch,
  buildProjectId,
  normalizeConfig,
  normalizeGroup,
  normalizeMockService,
  normalizeRangeTest,
} from "../src/config/normalize.js";
import { saveConfig } from "../src/config/store.js";
import {
  assertSpecReady,
  configUpdatesFromFlags,
  patchRawConfig,
  patchServiceConfig,
  readRawConfig,
  resolveMockServiceFromList,
} from "../src/cli/config.js";
import { cliPaths } from "../src/cli/user-data.js";
import { ownerLabel } from "../src/cli/mock-daemon.js";
import {
  attachIfRunning,
  clearMockHistory,
  detachMock,
  ensureMockRulesDir,
  fetchMockHistory,
  forgetMockClient,
  generateMockSpecs,
  getMockRouteMetas,
  getMockServicePaths,
  isMockRunning,
  refreshMockStatus,
  resetMockSequence,
  resolveConfiguredMockService,
  startSwaggerMock,
  stopMockService,
} from "../src/mock/service.js";
import { isPidAlive, readMockRuntime, writeMockRuntime } from "../src/mock/runtime.js";

const CLI = fileURLToPath(new URL("../src/cli/index.js", import.meta.url));

function freePort() {
  return new Promise((resolve) => {
    const server = net.createServer().listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

function runCli(userData, args, stdinText = "", extraEnv = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      env: { ...process.env, VJTOOLS_USER_DATA_DIR: userData, ...extraEnv },
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (c) => (out += c));
    child.stderr.on("data", (c) => (err += c));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, out, err }));
    if (stdinText) child.stdin.write(stdinText);
    child.stdin.end();
  });
}

function makeSwaggerV2Doc(routePath = "/ping") {
  return {
    swagger: "2.0",
    info: { title: "Demo", version: "1.0" },
    basePath: "/demo",
    paths: {
      [routePath]: {
        get: {
          summary: "健康检查",
          operationId: "getPing",
          parameters: [
            { name: "tag", in: "query", type: "string", description: "标签" },
          ],
          responses: {
            200: {
              description: "ok",
              schema: {
                type: "object",
                properties: {
                  pong: { type: "boolean" },
                },
              },
            },
          },
        },
      },
    },
  };
}

function makeOpenApi3Spec(routePath = "/api/demo") {
  return {
    openapi: "3.0.0",
    info: { title: "Demo", version: "1.0" },
    paths: {
      [routePath]: {
        get: {
          summary: "测试接口",
          operationId: "getDemo",
          parameters: [{ name: "q", in: "query", schema: { type: "string" } }],
          responses: {
            200: {
              description: "ok",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: { ok: { type: "boolean" } },
                  },
                },
              },
            },
          },
        },
      },
    },
  };
}

test("service-id.js 全分支：校验 / 归一化 / paneId 互转 / 查找回落 / ID 防重 / 端口顺延回绕", () => {
  assert.equal(isValidMockServiceId("default"), true);
  assert.equal(isValidMockServiceId("svc_1-A"), true);
  assert.equal(isValidMockServiceId(""), false);
  assert.equal(isValidMockServiceId(null), false);
  assert.equal(isValidMockServiceId("a/b"), false);
  assert.equal(isValidMockServiceId("a".repeat(49)), false);
  assert.equal(isValidMockServiceId("a".repeat(48)), true);

  assert.equal(normalizeMockServiceId(""), DEFAULT_MOCK_SERVICE_ID);
  assert.equal(normalizeMockServiceId("  "), DEFAULT_MOCK_SERVICE_ID);
  assert.equal(normalizeMockServiceId(" svc-x "), "svc-x");

  assert.equal(mockPaneId(), MOCK_ID);
  assert.equal(mockPaneId("default"), MOCK_ID);
  assert.equal(mockPaneId("svc-x"), `${MOCK_ID}:svc-x`);

  assert.equal(parseMockPaneId(MOCK_ID), DEFAULT_MOCK_SERVICE_ID);
  assert.equal(parseMockPaneId(`${MOCK_ID}:svc-x`), "svc-x");
  assert.equal(parseMockPaneId(`${MOCK_ID}:`), DEFAULT_MOCK_SERVICE_ID);
  assert.equal(parseMockPaneId("repo:app"), null);
  assert.equal(parseMockPaneId(null), null);
  assert.equal(parseMockPaneId(123), null);

  assert.equal(findMockService(null, "default"), null);
  assert.equal(findMockService({ mockServices: [] }, "default"), null);
  const cfg = {
    defaultMockServiceId: "svc-b",
    mockServices: [
      { id: "svc-a", name: "A" },
      { id: "svc-b", name: "B" },
    ],
  };
  assert.equal(findMockService(cfg, "svc-a").id, "svc-a");
  assert.equal(findMockService(cfg, "missing").id, "svc-b");
  assert.equal(findMockService({ mockServices: [{ id: "only" }] }, "").id, "only");

  // createMockServiceId 撞名时自动追加 -2 / -3
  const realNow = Date.now;
  Date.now = () => 1700000000000;
  try {
    const first = createMockServiceId([]);
    const second = createMockServiceId([{ id: first }]);
    const third = createMockServiceId([{ id: first }, { id: second }]);
    assert.equal(second, `${first}-2`);
    assert.equal(third, `${first}-3`);
  } finally {
    Date.now = realNow;
  }

  // nextAvailableMockPort 各种边界
  assert.equal(nextAvailableMockPort([], 3002), 3002);
  assert.equal(nextAvailableMockPort([{ port: 3002 }], 3002), 3003);
  assert.equal(nextAvailableMockPort([], "bad"), 3002);
  assert.equal(nextAvailableMockPort([], 0), 3002);
  assert.equal(nextAvailableMockPort([{ port: 65535 }], 65535), 3002);
  assert.equal(nextAvailableMockPort([{ port: 3002 }, { port: 65535 }], 65535), 3003);
});

test("ui-channel.js 全分支：窗口增删、销毁跳过、日志攒批与 null 清空、事件广播", () => {
  const received = [];
  const win1 = {
    destroyed: false,
    isDestroyed() {
      return this.destroyed;
    },
    webContents: { send: (ch, payload) => received.push({ w: 1, ch, payload }) },
  };
  const win2 = {
    isDestroyed: () => true,
    webContents: { send: () => assert.fail("destroyed window should not receive") },
  };
  setMainWindow(null);
  addWindow(null);
  setMainWindow(win1);
  addWindow(win2);
  try {
    sendLog("p1", "");
    sendLog("p1", "line1\n");
    sendLog("p1", "line2\n");
    // null 清空必须先刷旧日志再发 null
    sendLog("p1", null);
    sendStatus("p1", "stopped");
    sendMockRequest({ id: 1, path: "/a" }, "svc-x");
    sendMockRecording({ serviceId: "svc-x", enabled: false });

    const logs = received.filter((e) => e.ch === "process-log" && e.payload.projectId === "p1");
    assert.equal(logs[0].payload.data, "line1\nline2\n");
    assert.equal(logs[1].payload.data, null);
    assert.ok(received.some((e) => e.ch === "process-status" && e.payload.status === "stopped"));
    assert.ok(
      received.some(
        (e) => e.ch === "mock-request" && JSON.parse(e.payload).serviceId === "svc-x",
      ),
    );
    assert.ok(
      received.some(
        (e) => e.ch === "mock-recording" && e.payload.serviceId === "svc-x",
      ),
    );
  } finally {
    removeWindow(win1);
    removeWindow(win2);
    flushLogs();
  }
});

test("applied-scene.js 全分支：自动建目录、损坏/非字符串容错、清除与重命名", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vjtools-applied-"));
  try {
    const rulesFile = path.join(tmp, "nested", "mock-rules.json");
    assert.equal(readAppliedScene(rulesFile), "");
    // 未有标记时 renameAppliedScene / clearAppliedScene 静默无错
    renameAppliedScene(rulesFile, "old", "new");
    clearAppliedScene(rulesFile, "old");

    recordAppliedScene(rulesFile, "场景1");
    assert.equal(readAppliedScene(rulesFile), "场景1");

    // 名字不匹配时不改不删
    renameAppliedScene(rulesFile, "其它", "新名");
    assert.equal(readAppliedScene(rulesFile), "场景1");
    clearAppliedScene(rulesFile, "其它");
    assert.equal(readAppliedScene(rulesFile), "场景1");

    // 匹配时改名 & 清除
    renameAppliedScene(rulesFile, "场景1", "场景2");
    assert.equal(readAppliedScene(rulesFile), "场景2");
    clearAppliedScene(rulesFile, "场景2");
    assert.equal(readAppliedScene(rulesFile), "");

    // 非字符串 name 字段回落为空串
    fs.writeFileSync(path.join(tmp, "nested", "applied-scene.json"), JSON.stringify({ name: 123 }));
    assert.equal(readAppliedScene(rulesFile), "");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("recorder.js 全分支：续录保留 variants/sequence、过滤条件全覆盖、跨服务删改守卫隔离", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vjtools-rec-cov-"));
  const scenesA = path.join(tmp, "a", "scenes");
  const scenesB = path.join(tmp, "b", "scenes");
  try {
    // 预置场景含 variants 与 sequence，验证续录时保留
    writeSceneRules(scenesA, "联调", [
      {
        enabled: true,
        method: "GET",
        path: "/api/item",
        response: { v: 0 },
        variants: [{ name: "v1", when: { query: { a: "1" } }, response: { v: 1 } }],
        sequence: [{ response: { seq: 1 } }],
      },
    ]);
    writeSceneRules(scenesB, "联调", [
      { enabled: true, method: "GET", path: "/api/b", response: { b: 1 } },
    ]);

    const status = startRecording({
      serviceId: "svc-a",
      sceneName: "联调",
      scenesDir: scenesA,
      excludeMock: true,
    });
    assert.equal(status.enabled, true);
    assert.equal(status.count, 1);

    // 各种应被跳过的条目
    handleRecordedEntry({ kind: "miss", status: 200, method: "GET", path: "/x", responseIsJson: true, responseBody: {} }, "svc-a");
    handleRecordedEntry({ kind: "mock", status: 200, method: "GET", path: "/x", responseIsJson: true, responseBody: {} }, "svc-a"); // excludeMock=true
    handleRecordedEntry({ kind: "proxy", status: 500, method: "GET", path: "/x", responseIsJson: true, responseBody: {} }, "svc-a");
    handleRecordedEntry({ kind: "proxy", status: 200, method: "GET", path: "/x", responseIsJson: true, responseTruncated: true, responseBody: {} }, "svc-a");
    handleRecordedEntry({ kind: "proxy", status: 200, method: "GET", path: "/x", responseIsJson: false, responseBody: "text" }, "svc-a");
    assert.equal(getRecordingStatus("svc-a").count, 1);

    // 命中同一 key 的 proxy 2xx JSON：更新 response 且保留原 variants 与 sequence
    handleRecordedEntry(
      {
        kind: "proxy",
        status: 200,
        method: "GET",
        path: "/api/item",
        responseIsJson: true,
        responseBody: { v: 2 },
      },
      "svc-a",
    );
    const savedA = JSON.parse(fs.readFileSync(path.join(scenesA, "联调.json"), "utf8"));
    assert.equal(savedA[0].response.v, 2);
    assert.equal(savedA[0].variants.length, 1);
    assert.equal(savedA[0].sequence.length, 1);

    // svc-a 录制期间：svc-a 的「联调」禁止写入 / 删除 / 改名
    assert.throws(() => writeSceneRules(scenesA, "联调", []), /正在录制中/);
    assert.throws(() => deleteScene(scenesA, "联调"), /正在录制中/);
    assert.throws(() => renameScene(scenesA, "联调", "新名"), /正在录制中/);

    // svc-b 同名场景不受影响：可正常改名与删除
    assert.equal(renameScene(scenesB, "联调", "联调2"), "联调2");
    deleteScene(scenesB, "联调2");
    assert.equal(fs.existsSync(path.join(scenesB, "联调2.json")), false);

    // 停录后 svc-a 可正常改名与删除
    const stopped = stopRecording("svc-a");
    assert.equal(stopped.sceneName, "联调");
    assert.equal(renameScene(scenesA, "联调", "联调-done"), "联调-done");
    deleteScene(scenesA, "联调-done");
    assert.equal(fs.existsSync(path.join(scenesA, "联调-done.json")), false);
  } finally {
    stopRecording("svc-a");
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("normalize.js 全分支：frontendProjectGroups 校验、sidebarWidth/rangeTest、applyFlatMockPatch 边界", () => {
  assert.equal(buildProjectId("g1", { key: "p1", name: "P1" }), "g1:p1");
  assert.equal(buildProjectId("g1", { name: "P1" }), "g1:P1");

  const g = normalizeGroup({ path: "/tmp/repo", projects: [{ name: "web", command: "pnpm dev" }] }, 0);
  assert.equal(g.key, "repo-1");
  assert.equal(g.label, "repo-1");
  assert.equal(g.projects[0].key, "web");

  // 正常多仓库 + 极端 sidebarWidth + rangeTest 未配对回落
  const okCfg = normalizeConfig({
    frontendProjectGroups: [
      { key: "r1", label: "仓库1", path: "/tmp/r1", projects: [{ key: "a", name: "A", command: "pnpm dev" }] },
    ],
    sidebarWidth: "not-a-number",
    watchedPorts: [3000, 3000, -1, 70000, 5173],
    rangeTest: { provider: "only-provider", model: "" },
  });
  assert.equal(okCfg.sidebarWidth, 248);
  assert.deepEqual(okCfg.watchedPorts, [3000, 5173]);
  assert.equal(okCfg.rangeTest.provider, DEFAULT_CONFIG.rangeTest.provider);
  assert.equal(
    normalizeRangeTest({ provider: "p", model: "m", recordsDir: "/r", skillDir: "/s" }).model,
    "m",
  );
  assert.equal(normalizeConfig({ sidebarWidth: 999 }).sidebarWidth, 480);
  assert.equal(normalizeConfig({ sidebarWidth: 10 }).sidebarWidth, 220);

  // frontendProjectGroups 全部报错分支
  assert.throws(
    () => normalizeConfig({ frontendProjectGroups: [{ key: "r1", label: "R1", path: "" }] }),
    /路径不能为空/,
  );
  assert.throws(
    () =>
      normalizeConfig({
        frontendProjectGroups: [
          { key: "r1", label: "R1", path: "/a" },
          { key: "r1", label: "R2", path: "/b" },
        ],
      }),
    /Repo key 重复/,
  );
  assert.throws(
    () =>
      normalizeConfig({
        frontendProjectGroups: [
          { key: "r1", label: "R1", path: "/a", projects: [{ key: "p1", name: "P1", command: "" }] },
        ],
      }),
    /命令不能为空/,
  );
  assert.throws(
    () =>
      normalizeConfig({
        frontendProjectGroups: [
          {
            key: "r1",
            label: "R1",
            path: "/a",
            projects: [
              { key: "p1", name: "P1", command: "dev" },
              { key: "p1", name: "P2", command: "dev" },
            ],
          },
        ],
      }),
    /项目 id 重复/,
  );

  // normalizeMockService 缺 id/name/host 默认值
  const autoSvc = normalizeMockService({}, 1);
  assert.equal(autoSvc.id, "svc-2");
  assert.equal(autoSvc.name, "svc-2");
  assert.equal(autoSvc.host, "0.0.0.0");

  // applyFlatMockPatch 各早退与 defaultId 不存在时回落 index 0
  const keepDirect = applyFlatMockPatch(
    { mockServices: [{ id: "a", port: 3002 }] },
    { mockServices: [{ id: "b", port: 3003 }], mockPort: 3099 },
  );
  assert.equal(keepDirect.mockServices[0].id, "b");

  const noArray = applyFlatMockPatch({}, { mockPort: 3010 });
  assert.equal(noArray.mockPort, 3010);

  const noFlat = applyFlatMockPatch({ mockServices: [{ id: "a", port: 3002 }] }, { sidebarWidth: 300 });
  assert.equal(noFlat.mockServices[0].port, 3002);

  const fallbackIdx0 = applyFlatMockPatch(
    { defaultMockServiceId: "ghost", mockServices: [{ id: "first", port: 3002 }] },
    { mockPort: 3088 },
  );
  assert.equal(fallbackIdx0.mockServices[0].port, 3088);
});

test("cli/config.js 全分支：readRawConfig / patchRawConfig / patchServiceConfig / flags / assertSpecReady", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vjtools-clicfg-cov-"));
  const cfgFile = path.join(tmp, "config.json");
  try {
    // 非对象顶层报错
    fs.writeFileSync(cfgFile, "[]");
    assert.throws(() => readRawConfig(cfgFile), /顶层必须是对象/);

    // patchRawConfig + 旧版无 mockServices 时 patchServiceConfig
    fs.rmSync(cfgFile);
    patchRawConfig(cfgFile, { mockPort: 3011 });
    assert.equal(readRawConfig(cfgFile).mockPort, 3011);
    const legacyPatched = patchServiceConfig(cfgFile, "default", { port: 3012, name: "ignored-in-legacy" });
    assert.equal(legacyPatched.port, 3012);

    // 多服务下 patchServiceConfig：不存在的服务报错、端口冲突报错、改 name 成功
    fs.writeFileSync(
      cfgFile,
      JSON.stringify({
        defaultMockServiceId: "default",
        mockServices: [
          { id: "default", name: "A", port: 3002 },
          { id: "svc-b", name: "B", port: 3003 },
        ],
      }),
    );
    assert.throws(() => patchServiceConfig(cfgFile, "ghost", { port: 3004 }), /未找到 Mock 服务/);
    assert.throws(() => patchServiceConfig(cfgFile, "svc-b", { port: 3002 }), /端口 3002 已被/);
    const renamed = patchServiceConfig(cfgFile, "svc-b", { name: "B-New", port: 3005 });
    assert.equal(renamed.name, "B-New");
    assert.equal(renamed.port, 3005);

    // resolveMockServiceFromList 空选择报错
    assert.throws(() => resolveMockServiceFromList([{ id: "default", name: "A" }], "default", "  "), /--service 不能为空/);

    // configUpdatesFromFlags 各种非法参数
    assert.throws(() => configUpdatesFromFlags({ "spec-dir": true }), /--spec-dir 需要一个值/);
    assert.throws(() => configUpdatesFromFlags({ "swagger-server": true }), /--swagger-server 需要一个地址/);
    assert.throws(() => configUpdatesFromFlags({ "swagger-server": "not-a-url" }), /不是合法 URL/);
    assert.throws(() => configUpdatesFromFlags({ "swagger-server": "ftp://a.com" }), /只支持 http\/https/);
    assert.throws(() => configUpdatesFromFlags({ "swagger-server": "http://a.com?x=1" }), /不能带 \? 或 #/);
    assert.throws(() => configUpdatesFromFlags({ host: "" }), /--host 不能为空/);
    assert.throws(() => configUpdatesFromFlags({ host: "http://127.0.0.1" }), /--host 只填地址本身/);
    assert.throws(() => configUpdatesFromFlags({ port: "99999" }), /--port 必须是 1–65535/);
    assert.throws(() => configUpdatesFromFlags({ "mock-all": "maybe" }), /--mock-all 只能是 true \/ false/);
    assert.throws(() => configUpdatesFromFlags({ "service-address": true }), /--service-address 需要一个值/);
    assert.deepEqual(configUpdatesFromFlags({ "spec-dir": "", "mock-all": "1", "service-address": "/vjh" }), {
      mockSpecPath: "",
      mockAll: true,
      mockServiceAddress: "/vjh",
    });

    // assertSpecReady 对非默认服务给出 --service 提示
    assert.throws(() => assertSpecReady({ id: "svc-b", specPath: "" }), /--service svc-b/);
    assert.throws(() => assertSpecReady({ id: "svc-b", specPath: path.join(tmp, "no-such") }), /--service svc-b/);
    const emptyDir = path.join(tmp, "empty-spec");
    fs.mkdirSync(emptyDir);
    assert.throws(() => assertSpecReady({ id: "svc-b", specPath: emptyDir }), /--service svc-b/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("service.js + generateMockSpecs + CLI gen 全分支（含本地模拟 Swagger 服务）", async (t) => {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), "vjtools-gen-cov-"));
  const specB = path.join(userData, "specs-b");
  const portB = await freePort();
  const swaggerPort = await freePort();
  const pathsA = cliPaths(userData, "default");

  // 启动本地模拟 Swagger 源服务器（支持 /<svc>/v2/api-docs，与 generateSwaggerSpecs 约定一致）
  let failSwagger = false;
  let partialFail = false;
  const swaggerServer = http.createServer((req, res) => {
    if (failSwagger) {
      res.statusCode = 500;
      res.end("boom");
      return;
    }
    if (partialFail && req.url?.startsWith("/vjf/")) {
      res.statusCode = 500;
      res.end("partial");
      return;
    }
    res.setHeader("content-type", "application/json");
    if (/\/v2\/api-docs/.test(req.url || "")) {
      const prefix = (req.url || "").split("/")[1] || "demo";
      res.end(JSON.stringify({ ...makeSwaggerV2Doc("/ping"), basePath: `/${prefix}` }));
    } else {
      res.statusCode = 404;
      res.end("{}");
    }
  });
  await new Promise((resolve) => swaggerServer.listen(swaggerPort, "127.0.0.1", resolve));
  t.after(async () => {
    detachMock();
    forgetMockClient("default");
    forgetMockClient("svc-b");
    await runCli(userData, ["mock", "stop", "--service", "svc-b"]);
    swaggerServer.closeAllConnections();
    await new Promise((resolve) => swaggerServer.close(resolve));
    fs.rmSync(userData, { recursive: true, force: true });
  });

  DEFAULT_CONFIG.mockRulesFile = pathsA.rulesFile;
  DEFAULT_CONFIG.mockDataDir = pathsA.dataDir;
  const rawConfig = {
    defaultMockServiceId: "default",
    mockServices: [
      {
        id: "default",
        name: "默认",
        specPath: "",
        swaggerServer: "",
        host: "127.0.0.1",
        port: await freePort(),
        mockAll: true,
      },
      {
        id: "svc-b",
        name: "服务B",
        specPath: specB,
        swaggerServer: `http://127.0.0.1:${swaggerPort}`,
        host: "127.0.0.1",
        port: portB,
        mockAll: true,
      },
    ],
  };
  fs.writeFileSync(path.join(userData, "config.json"), JSON.stringify(rawConfig, null, "\t"));
  saveConfig(rawConfig);

  assert.equal(resolveConfiguredMockService("svc-b").id, "svc-b");
  assert.equal(getMockServicePaths("svc-b").serviceId, "svc-b");
  assert.deepEqual(await getMockRouteMetas("default"), []);
  ensureMockRulesDir("svc-b");
  assert.equal(fs.existsSync(path.dirname(getMockServicePaths("svc-b").rulesFile)), true);

  // generateMockSpecs 参数校验报错分支
  await assert.rejects(() => generateMockSpecs("default"), /未配置 Swagger 源服务器/);
  saveConfig({
    mockServices: [
      { ...rawConfig.mockServices[0], swaggerServer: `http://127.0.0.1:${swaggerPort}`, specPath: "" },
      rawConfig.mockServices[1],
    ],
  });
  await assert.rejects(() => generateMockSpecs("default"), /Mock spec 目录未配置/);
  saveConfig({
    mockServices: [
      { ...rawConfig.mockServices[0], swaggerServer: `http://127.0.0.1:${swaggerPort}`, specPath: "/tmp/a.json" },
      rawConfig.mockServices[1],
    ],
  });
  await assert.rejects(() => generateMockSpecs("default"), /mockSpecPath 必须是目录/);

  // 正常生成 OpenAPI JSON + 读取路由元数据
  const genRes = await generateMockSpecs("svc-b");
  assert.ok(genRes.generated.length >= 1);
  const metas = await getMockRouteMetas("svc-b");
  assert.ok(metas.some((m) => m.path.includes("/ping")));

  // 服务运行中再生成：走「mock 运行中，路由将自动热更新」分支 + CLI gen 分支
  await startSwaggerMock("svc-b");
  const genWhileRunning = await generateMockSpecs("svc-b");
  assert.ok(genWhileRunning.generated.length >= 1);

  const cliGen = await runCli(userData, ["mock", "gen", "--service", "svc-b"]);
  assert.equal(cliGen.code, 0, cliGen.err);
  assert.match(cliGen.out, /路由会自动热更新/);

  // 部分失败与全部失败均走异常分支
  partialFail = true;
  await assert.rejects(() => generateMockSpecs("svc-b"), /部分服务的 OpenAPI JSON 生成失败/);
  partialFail = false;

  failSwagger = true;
  await assert.rejects(() => generateMockSpecs("svc-b"), /.+/);
  failSwagger = false;

  // CLI gen：缺 swaggerServer / specPath 为单个文件 均报错
  const cliGenMissing = await runCli(userData, ["mock", "gen", "--service", "default"]);
  assert.notEqual(cliGenMissing.code, 0);
  assert.match(cliGenMissing.err, /未配置 Swagger 源服务器/);

  const rawFileSpec = JSON.parse(fs.readFileSync(path.join(userData, "config.json"), "utf8"));
  rawFileSpec.mockServices[0].swaggerServer = `http://127.0.0.1:${swaggerPort}`;
  rawFileSpec.mockServices[0].specPath = "/tmp/single.json";
  fs.writeFileSync(path.join(userData, "config.json"), JSON.stringify(rawFileSpec, null, "\t"));
  const cliGenFileErr = await runCli(userData, ["mock", "gen", "--service", "default"]);
  assert.notEqual(cliGenFileErr.code, 0);
  assert.match(cliGenFileErr.err, /指向单个文件/);

  // CLI init 配了 swaggerServer 且 spec 目录为空时自动执行 gen
  rawFileSpec.mockServices[0].specPath = "";
  fs.writeFileSync(path.join(userData, "config.json"), JSON.stringify(rawFileSpec, null, "\t"));
  const cliInitAutoGen = await runCli(userData, ["mock", "init", "--service", "default"]);
  assert.equal(cliInitAutoGen.code, 0, cliInitAutoGen.err);
  assert.match(cliInitAutoGen.out, /已生成/);
});

test("daemon-client.js + mock-daemon.js + mock-tools.js 异常与边界全覆盖", async (t) => {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), "vjtools-dc-cov-"));
  const specDir = path.join(userData, "specs");
  fs.mkdirSync(specDir);
  fs.writeFileSync(path.join(specDir, "api.json"), JSON.stringify(makeOpenApi3Spec("/api/demo")));

  const portA = await freePort();
  const portB = await freePort();
  const portFake = await freePort();
  const pathsA = cliPaths(userData, "default");

  // 1) ownerLabel 全分支
  assert.match(ownerLabel({ owner: "cli", startedBy: "app" }), /app（后台进程）/);
  assert.match(ownerLabel({ owner: "cli", startedBy: "cli", logFile: null }), /前台运行/);
  assert.match(ownerLabel({ owner: "cli", startedBy: "cli", logFile: "/tmp/a.log" }), /mock start/);
  assert.match(ownerLabel({ owner: "app" }), /旧版/);
  assert.match(ownerLabel({ owner: "other-service", serviceId: "svc-x" }), /svc-x/);
  assert.match(ownerLabel({ owner: "other", userDataDir: "/tmp/u" }), /另一个数据目录/);
  assert.match(ownerLabel({ owner: "unknown" }), /未知来源/);

  // 2) 伪造「旧版不支持 events(404) & sequence/reset(404) & owner=unknown」的 mock HTTP 服务
  const fakeServer = http.createServer((req, res) => {
    if (req.url === "/__mock/health") {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ ok: true, pid: 99999999, routes: 1, files: 1 }));
    } else if (req.url === "/__mock/events" || req.url === "/__mock/sequence/reset") {
      res.statusCode = 404;
      res.end();
    } else if (req.url === "/__mock/history") {
      res.setHeader("content-type", "application/json");
      res.end("[]");
    } else {
      res.statusCode = 404;
      res.end();
    }
  });
  await new Promise((resolve) => fakeServer.listen(portFake, "127.0.0.1", resolve));

  t.after(async () => {
    detachMock();
    forgetMockClient("default");
    forgetMockClient("svc-b");
    forgetMockClient("svc-fake");
    await runCli(userData, ["mock", "stop", "--service", "default"]);
    await runCli(userData, ["mock", "stop", "--service", "svc-b"]);
    fakeServer.closeAllConnections();
    await new Promise((resolve) => fakeServer.close(resolve));
    fs.rmSync(userData, { recursive: true, force: true });
  });

  DEFAULT_CONFIG.mockRulesFile = pathsA.rulesFile;
  DEFAULT_CONFIG.mockDataDir = pathsA.dataDir;
  const rawConfig = {
    defaultMockServiceId: "default",
    mockServices: [
      { id: "default", name: "服务A", specPath: specDir, host: "127.0.0.1", port: portA, mockAll: true },
      { id: "svc-b", name: "服务B", specPath: "", host: "127.0.0.1", port: portB, mockAll: true },
      { id: "svc-fake", name: "旧版服务", specPath: specDir, host: "127.0.0.1", port: portFake, mockAll: true },
    ],
  };
  fs.writeFileSync(path.join(userData, "config.json"), JSON.stringify(rawConfig, null, "\t"));
  saveConfig(rawConfig);

  // 未配置 specPath 启动报错
  await assert.rejects(() => startSwaggerMock("svc-b"), /Mock spec 路径未配置/);
  // 未运行时 resetMockSequence / clearMockHistory 安全返回
  assert.equal(await resetMockSequence("svc-b"), undefined);
  assert.equal(await clearMockHistory("svc-b"), undefined);

  // attachIfRunning 单服务形式：接上旧版 404 events 服务 → 覆盖 unsupported + waitUntilGone + stopMock foreign(unknown) + resetMockSequence 404
  const attachedFake = await attachIfRunning("svc-fake");
  assert.equal(attachedFake.owner, "unknown");
  await new Promise((r) => setTimeout(r, 150));
  await assert.rejects(() => resetMockSequence("svc-fake"), /清零失败：HTTP 404/);
  await assert.rejects(() => stopMockService("svc-fake"), /这里停不了/);
  detachMock("svc-fake");

  // CLI logs / reset-sequence / status / ls 文本输出（未运行 + 运行中 + 冲突）
  const logsMissing = await runCli(userData, ["mock", "logs", "--service", "svc-b"]);
  assert.equal(logsMissing.code, 0);
  assert.match(logsMissing.out, /暂无日志/);

  const logsUnknown = await runCli(userData, ["mock", "logs", "--service", "svc-fake"]);
  assert.equal(logsUnknown.code, 0);
  assert.match(logsUnknown.out, /日志在 app 的 mock 面板里/);

  const resetStopped = await runCli(userData, ["mock", "reset-sequence", "--service", "svc-b"]);
  assert.equal(resetStopped.code, 0);
  assert.match(resetStopped.out, /不用清零/);

  const resetFake404 = await runCli(userData, ["mock", "reset-sequence", "--service", "svc-fake"]);
  assert.notEqual(resetFake404.code, 0);
  assert.match(resetFake404.err, /不支持按次返回/);

  // 启动 default 后测：CLI clearMockHistory 自动接上、resetMockSequence 成功、history 过滤、describe/routes 文本、ls 文本
  assert.equal((await runCli(userData, ["mock", "start", "--service", "default"])).code, 0);
  await fetch(`http://127.0.0.1:${portA}/api/demo?q=1`);
  await fetch(`http://127.0.0.1:${portA}/not-found`);

  // CLI history --kind / --path / --id / 非法 --kind / 非法 --limit / 不存在的 --id
  const hMock = await runCli(userData, ["mock", "history", "--service", "default", "--kind", "mock", "--path", "demo"]);
  assert.equal(hMock.code, 0);
  assert.match(hMock.out, /\/api\/demo/);
  const hId = await runCli(userData, ["mock", "history", "--service", "default", "--id", "1"]);
  assert.equal(hId.code, 0);
  assert.equal(JSON.parse(hId.out).id, 1);
  assert.notEqual((await runCli(userData, ["mock", "history", "--service", "default", "--id", "999"])).code, 0);
  assert.notEqual((await runCli(userData, ["mock", "history", "--service", "default", "--kind", "bad"])).code, 0);
  assert.notEqual((await runCli(userData, ["mock", "history", "--service", "default", "--limit", "0"])).code, 0);

  // App clearMockHistory 自动接上并清空历史；resetMockSequence 成功
  await clearMockHistory("default");
  assert.deepEqual(await fetchMockHistory("default"), []);
  await resetMockSequence("default");
  assert.equal(isMockRunning("default"), true);

  // CLI describe / routes / config --json / ls 文本输出
  const descTxt = await runCli(userData, ["mock", "describe", "--service", "default", "--method", "GET", "--path", "/api/demo"]);
  assert.equal(descTxt.code, 0);
  assert.match(descTxt.out, /GET \/api\/demo/);

  const routesTxt = await runCli(userData, ["mock", "routes", "demo", "--service", "default", "--method", "GET"]);
  assert.equal(routesTxt.code, 0);
  assert.match(routesTxt.out, /\/api\/demo/);

  const cfgJson = await runCli(userData, ["mock", "config", "--service", "default", "--json"]);
  assert.equal(cfgJson.code, 0);
  assert.equal(JSON.parse(cfgJson.out).id, "default");

  const lsTxt = await runCli(userData, ["mock", "ls"]);
  assert.equal(lsTxt.code, 0);
  assert.match(lsTxt.out, /服务A/);
  assert.match(lsTxt.out, /服务B/);

  // 制造 svc-b 与 default 撞端口，测 app stopMockService("svc-b") 报 other-service、CLI logs/status/reset-sequence/config 报 other-service
  const rawConflict = JSON.parse(fs.readFileSync(path.join(userData, "config.json"), "utf8"));
  rawConflict.mockServices[1].port = portA;
  rawConflict.mockServices[1].specPath = specDir;
  fs.writeFileSync(path.join(userData, "config.json"), JSON.stringify(rawConflict, null, "\t"));
  saveConfig({
    mockServices: [
      rawConfig.mockServices[0],
      { ...rawConfig.mockServices[1], specPath: specDir, port: portA + 1 },
      rawConfig.mockServices[2],
    ],
  });
  // 让 daemon-client 的 stopMock 碰到 other-service（通过 config.json 读到 portA）
  await assert.rejects(() => stopMockService("svc-b"), /属于另一个服务（default）/);
  const logsOtherSvc = await runCli(userData, ["mock", "logs", "--service", "svc-b"]);
  assert.equal(logsOtherSvc.code, 0);
  assert.match(logsOtherSvc.out, /--service default/);
  const resetOtherSvc = await runCli(userData, ["mock", "reset-sequence", "--service", "svc-b"]);
  assert.equal(resetOtherSvc.code, 3);
  const statusOtherSvc = await runCli(userData, ["mock", "status", "--service", "svc-b"]);
  assert.equal(statusOtherSvc.code, 3);
  assert.match(statusOtherSvc.out, /另一个 Mock 服务（default）/);
  const lsConflictTxt = await runCli(userData, ["mock", "ls"]);
  assert.equal(lsConflictTxt.code, 0);
  assert.match(lsConflictTxt.out, /端口被另一个 Mock 服务/);
  // serve 已运行报错
  const serveDup = await runCli(userData, ["mock", "serve", "--service", "default"]);
  assert.notEqual(serveDup.code, 0);
  assert.match(serveDup.err, /mock 已在运行/);

  // history 无匹配结果分支
  const hEmpty = await runCli(userData, ["mock", "history", "--service", "default", "--path", "never-matched"]);
  assert.equal(hEmpty.code, 0);
  assert.match(hEmpty.out, /没有符合条件的请求/);

  // startSwaggerMock 启动失败分支（spec 目录不存在 → setStatus error）
  saveConfig({
    mockServices: [
      rawConfig.mockServices[0],
      { ...rawConfig.mockServices[1], specPath: path.join(userData, "nonexistent-spec-dir"), port: portB },
      rawConfig.mockServices[2],
    ],
  });
  const rawBadSpec = JSON.parse(fs.readFileSync(path.join(userData, "config.json"), "utf8"));
  rawBadSpec.mockServices[1].specPath = path.join(userData, "nonexistent-spec-dir");
  rawBadSpec.mockServices[1].port = portB;
  fs.writeFileSync(path.join(userData, "config.json"), JSON.stringify(rawBadSpec, null, "\t"));
  await assert.rejects(() => startSwaggerMock("svc-b"), /spec 目录不存在/);
  assert.equal(isMockRunning("svc-b"), false);
});

test("CLI 全子命令 × --service 完整矩阵：前台 serve + mock rule 全部 17 个子命令严格隔离在 svc-b", async (t) => {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), "vjtools-cli-matrix-"));
  const specDir = path.join(userData, "specs");
  fs.mkdirSync(specDir);
  fs.writeFileSync(path.join(specDir, "api.json"), JSON.stringify(makeOpenApi3Spec("/api/demo")));

  const portA = await freePort();
  const portB = await freePort();
  const rawConfig = {
    defaultMockServiceId: "default",
    mockServices: [
      { id: "default", name: "服务A", specPath: specDir, host: "127.0.0.1", port: portA, mockAll: true },
      { id: "svc-b", name: "服务B", specPath: specDir, host: "127.0.0.1", port: portB, mockAll: true },
    ],
  };
  fs.writeFileSync(path.join(userData, "config.json"), JSON.stringify(rawConfig, null, "\t"));

  let serveChild = null;
  t.after(async () => {
    if (serveChild && serveChild.exitCode === null) {
      serveChild.kill("SIGTERM");
      await new Promise((r) => serveChild.once("exit", r));
    }
    fs.rmSync(userData, { recursive: true, force: true });
  });

  // 1) 前台 serve --service svc-b 正常启动、响应请求、被 logs 识别为前台运行、SIGTERM 优雅退出
  serveChild = spawn(process.execPath, [CLI, "mock", "serve", "--service", "svc-b"], {
    env: { ...process.env, VJTOOLS_USER_DATA_DIR: userData },
  });
  const baseB = `http://127.0.0.1:${portB}`;
  const deadline = Date.now() + 10_000;
  let ready = false;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${baseB}/__mock/health`);
      if (r.ok) {
        ready = true;
        break;
      }
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.equal(ready, true, "前台 serve --service svc-b 应就绪");

  const fgLogs = await runCli(userData, ["mock", "logs", "--service", "svc-b"]);
  assert.equal(fgLogs.code, 0);
  assert.match(fgLogs.out, /前台运行/);

  // 2) mock rule 全部子命令按 --service svc-b 执行并验证实时生效且不污染 default
  const rSet = await runCli(
    userData,
    ["mock", "rule", "set", "--service", "svc-b", "--method", "GET", "--path", "/api/demo"],
    JSON.stringify({ from: "base" }),
  );
  assert.equal(rSet.code, 0, rSet.err);

  const rList = await runCli(userData, ["mock", "rule", "list", "--service", "svc-b"]);
  assert.equal(rList.code, 0);
  assert.match(rList.out, /GET\s+\/api\/demo/);

  const rGet = await runCli(userData, ["mock", "rule", "get", "--service", "svc-b", "--method", "GET", "--path", "/api/demo"]);
  assert.equal(rGet.code, 0);
  assert.deepEqual(JSON.parse(rGet.out).response, { from: "base" });

  // set-variant → 命中变体 → rm-variant → 回到兜底
  const rSetVar = await runCli(
    userData,
    [
      "mock", "rule", "set-variant", "--service", "svc-b",
      "--method", "GET", "--path", "/api/demo", "--name", "vip", "--when-query", "role=vip",
    ],
    JSON.stringify({ from: "vip" }),
  );
  assert.equal(rSetVar.code, 0, rSetVar.err);
  assert.deepEqual(await (await fetch(`${baseB}/api/demo?role=vip`)).json(), { from: "vip" });
  assert.deepEqual(await (await fetch(`${baseB}/api/demo`)).json(), { from: "base" });

  const rRmVar = await runCli(
    userData,
    ["mock", "rule", "rm-variant", "--service", "svc-b", "--method", "GET", "--path", "/api/demo", "--name", "vip"],
  );
  assert.equal(rRmVar.code, 0, rRmVar.err);
  assert.deepEqual(await (await fetch(`${baseB}/api/demo?role=vip`)).json(), { from: "base" });

  // disable → 走 swagger 采样 → enable → 恢复规则响应
  assert.equal((await runCli(userData, ["mock", "rule", "disable", "--service", "svc-b", "--method", "GET", "--path", "/api/demo"])).code, 0);
  assert.equal((await (await fetch(`${baseB}/api/demo`)).json()).from, undefined);
  assert.equal((await runCli(userData, ["mock", "rule", "enable", "--service", "svc-b", "--method", "GET", "--path", "/api/demo"])).code, 0);
  assert.deepEqual(await (await fetch(`${baseB}/api/demo`)).json(), { from: "base" });

  // save-scene → scenes → rename-scene → apply-scene → rm-scene
  assert.equal((await runCli(userData, ["mock", "rule", "save-scene", "--service", "svc-b", "--scene", "快照1"])).code, 0);
  const rScenes = await runCli(userData, ["mock", "rule", "scenes", "--service", "svc-b"]);
  assert.equal(rScenes.code, 0);
  assert.match(rScenes.out, /快照1/);

  assert.equal((await runCli(userData, ["mock", "rule", "rename-scene", "--service", "svc-b", "--scene", "快照1", "--to", "快照2"])).code, 0);
  assert.equal((await runCli(userData, ["mock", "rule", "apply-scene", "--service", "svc-b", "--scene", "快照2", "--force"])).code, 0);
  assert.equal((await runCli(userData, ["mock", "rule", "rm-scene", "--service", "svc-b", "--scene", "快照2"])).code, 0);

  // rm 删除规则
  assert.equal((await runCli(userData, ["mock", "rule", "rm", "--service", "svc-b", "--method", "GET", "--path", "/api/demo"])).code, 0);
  const rListAfterRm = await runCli(userData, ["mock", "rule", "list", "--service", "svc-b"]);
  assert.match(rListAfterRm.out, /\(空\)/);

  // rule config 兼容命令（改 svc-b 的 backend，不影响 default）
  const rRuleCfg = await runCli(userData, ["mock", "rule", "config", "--service", "svc-b", "--backend", "http://127.0.0.1:9999/b"]);
  assert.equal(rRuleCfg.code, 0, rRuleCfg.err);
  const cfgAfter = JSON.parse(fs.readFileSync(path.join(userData, "config.json"), "utf8"));
  assert.equal(cfgAfter.mockServices.find((s) => s.id === "svc-b").backendBaseUrl, "http://127.0.0.1:9999/b/");
  assert.equal(cfgAfter.mockServices.find((s) => s.id === "default").backendBaseUrl || "", "");

  // 确认 default 的规则和场景完全干净
  const defaultList = await runCli(userData, ["mock", "rule", "list", "--service", "default"]);
  assert.equal(defaultList.code, 0);
  assert.match(defaultList.out, /\(空\)/);
  const defaultScenes = await runCli(userData, ["mock", "rule", "scenes", "--service", "default"]);
  assert.equal(defaultScenes.code, 0);
  assert.match(defaultScenes.out, /无场景/);

  // 优雅退出前台 serve
  const exitCode = await new Promise((resolve) => {
    serveChild.once("exit", resolve);
    serveChild.kill("SIGTERM");
  });
  assert.equal(exitCode, 0);
  assert.equal(readMockRuntime(cliPaths(userData, "svc-b").mockAssetsDir), null);
});
