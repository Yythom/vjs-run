// 默认配置。所有字段在 UI 里都可改，这里的默认值仅用于：
//   - 首次启动 config.json 不存在时
//   - 用户漏填某些字段时的兜底
//
// 这里不做任何硬编码：mockSpecPath 默认为空 → 启动 mock 前会强制要求用户在
// Settings 里填路径；frontendProjectGroups 默认为空数组 → 引导用户在 UI 新增 Repo。
//
// mockDataDir / mockRulesFile 由 app.whenReady 阶段的 ensureUserMockAssets()
// 写入 userData 目录后，再覆盖到 DEFAULT_CONFIG 的对应字段。

import path from "node:path";
import { BUILTIN_MOCK_ASSETS_DIR } from "../paths.js";
import { DEFAULT_MOCK_SERVICE_ID, DEFAULT_MOCK_SERVICE_NAME } from "../mock/service-id.js";

export const DEFAULT_MOCK_SERVICE = {
  id: DEFAULT_MOCK_SERVICE_ID,
  name: DEFAULT_MOCK_SERVICE_NAME,
  specPath: "",
  swaggerServer: "",
  // 默认监听所有网卡：手机 / 同事电脑在局域网里也能直接连 mock。只想本机用就改成 127.0.0.1
  host: "0.0.0.0",
  port: 3002,
  serviceAddress: "",
  backendBaseUrl: "",
  mockAll: false,
  vjToken: "",
};

export const DEFAULT_CONFIG = {
  // 用户在 UI 里新增 Repo；首次启动空列表，避免硬编码绝对路径换机就报错
  frontendProjectGroups: [],

  // 多 Mock 服务列表（每个服务配置、规则、场景、日志、运行态各自独立）
  mockServices: [{ ...DEFAULT_MOCK_SERVICE }],
  defaultMockServiceId: DEFAULT_MOCK_SERVICE_ID,

  // 兼容旧版顶层 mock 字段（始终与默认服务镜像同步，老配置和外部读取方不受影响）
  mockSpecPath: "",
  // swagger 源服务器地址（如 http://xxx/t2）。在设置页点击「生成 OpenAPI JSON」
  // 时，从该服务器拉取 swagger 文档写入 mockSpecPath
  mockSwaggerServer: "",
  mockHost: "0.0.0.0",
  mockPort: 3002,
  mockServiceAddress: "",
  // 这两条会在 ensureUserMockAssets 之后被覆盖到 userData 路径
  mockDataDir: path.join(BUILTIN_MOCK_ASSETS_DIR, "mock-data"),
  mockRulesFile: path.join(BUILTIN_MOCK_ASSETS_DIR, "mock-rules.json"),
  mockBackendBaseUrl: "",
  mockAll: false,
  mockVjToken: "",

  // UI 偏好
  sidebarWidth: 248,

  // 端口占用查看器默认监听的端口
  watchedPorts: [3000, 3001, 5173, 3002],

  // 改动测试台：把 commit-range-test 派给 T3 Code 跑。provider / model 是 T3 里的
  // provider 实例 id 和模型 slug；recordsDir 和 skill 的产物目录约定一致；
  // skillDir 是 commit-range-test 的安装目录（也可直接填 coverage.mjs 的路径）
  rangeTest: {
    provider: "magpie",
    model: "commandcode/deepseek/deepseek-v4.1-flash-fast[1m]",
    recordsDir: "~/test-records",
    skillDir: "~/.claude/skills/commit-range-test",
  },
};
