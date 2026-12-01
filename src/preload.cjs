// ─── Electron 预加载脚本 ───────────────────────────────────────────────────────
// 运行在渲染进程的独立上下文中，是主进程与渲染进程之间的安全桥梁。
// 通过 contextBridge 将主进程能力以白名单的方式暴露给页面 JS，
// 避免渲染进程直接访问 Node.js/Electron API，防止 XSS 等安全攻击。

const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("electronAPI", {
  // ── 配置管理 ────────────────────────────────────────────────────────────────

  // 获取当前用户配置（frontendProjectGroups、mock 相关字段等）
  getConfig: () => ipcRenderer.invoke("get-config"),

  // 更新用户配置，传入需要修改的字段（partial update），保存后热生效
  setConfig: (partial) => ipcRenderer.invoke("set-config", partial),
  // 监听 config.json 被外部改写后的最新配置，返回取消监听函数
  onConfigChanged: (callback) => {
    const handler = (_, data) => callback(data);
    ipcRenderer.on("config-changed", handler);
    return () => ipcRenderer.removeListener("config-changed", handler);
  },

  // ── 前端项目 ────────────────────────────────────────────────────────────────

  // 获取前端项目列表（由 main.js 中的分组配置动态派生）
  getProjects: () => ipcRenderer.invoke("get-projects"),

  // 启动指定项目的开发服务器，传入项目 id
  startProject: (projectId) => ipcRenderer.invoke("start-project", projectId),

  // 停止指定项目的开发服务器，传入项目 id
  stopProject: (projectId) => ipcRenderer.invoke("stop-project", projectId),

  // 获取当前正在运行的项目 id 列表，用于窗口刷新时同步 UI 状态
  getRunning: () => ipcRenderer.invoke("get-running"),

  // 选择文件夹，返回选择的目录绝对路径，取消返回 null
  selectDirectory: () => ipcRenderer.invoke("select-directory"),

  // 在系统文件管理器中打开指定目录，options.create=true 时不存在则先创建
  openDirectory: (dirPath, options) =>
    ipcRenderer.invoke("open-directory", dirPath, options),

  // 用系统浏览器打开 http(s) 链接
  openExternal: (url) => ipcRenderer.invoke("open-external", url),

  // ── Swagger Mock ────────────────────────────────────────────────────────────

  // 启动/停止指定 Swagger Mock 服务（serviceId 缺省为默认服务）
  startMock: (serviceId) => ipcRenderer.invoke("start-mock", { serviceId }),

  stopMock: (serviceId) => ipcRenderer.invoke("stop-mock", { serviceId }),

  // 重新检查指定服务的 mock 后台进程（命令行启动的也能接上）
  refreshMockStatus: (serviceId) =>
    ipcRenderer.invoke("refresh-mock-status", { serviceId }),

  // 批量刷新全部 Mock 服务的运行状态
  refreshAllMockStatuses: () => ipcRenderer.invoke("refresh-all-mock-statuses"),

  // 新增 / 更新 / 切换默认 / 删除 Mock 服务（主进程直接调用 CLI 基层实现）
  addMockService: (options) => ipcRenderer.invoke("add-mock-service", options),

  updateMockService: (serviceId, patch) =>
    ipcRenderer.invoke("update-mock-service", { serviceId, patch }),

  setDefaultMockService: (serviceId) =>
    ipcRenderer.invoke("set-default-mock-service", { serviceId }),

  deleteMockService: (serviceId) =>
    ipcRenderer.invoke("delete-mock-service", { serviceId }),

  // 从 swagger 源服务器生成 OpenAPI JSON 到该服务的 specPath 目录（独立操作）
  generateMockSpec: (serviceId) =>
    ipcRenderer.invoke("generate-mock-spec", { serviceId }),

  // 探查输出目录：{ exists, staleCount, foreignCount }，供生成前提示用
  inspectSpecDir: (dirPath) => ipcRenderer.invoke("inspect-spec-dir", dirPath),

  // 独立转换工具：sourceType 为 "url"（拉取地址）或 "text"（文件/粘贴的 JSON 内容）
  convertSwaggerSpec: (sourceType, value) =>
    ipcRenderer.invoke("convert-swagger-spec", { sourceType, value }),

  saveSwaggerSpec: (content, defaultFilename) =>
    ipcRenderer.invoke("save-swagger-spec", { content, defaultFilename }),

  getMockRoutes: (serviceId) =>
    ipcRenderer.invoke("get-mock-routes", { serviceId }),

  // 规则读写都是 JSON 文本（{ rulesJson }），大整数不丢位
  getMockRules: (serviceId) =>
    ipcRenderer.invoke("get-mock-rules", { serviceId }),

  saveMockRules: (rulesJson, serviceId) =>
    ipcRenderer.invoke("save-mock-rules", { rulesJson, serviceId }),

  // 根据 swagger schema 生成一份推荐 mock JSON（不写盘，仅返回供用户复制）
  previewMockResponse: ({ method, path, serviceId }) =>
    ipcRenderer.invoke("preview-mock-response", { method, path, serviceId }),

  // 接口的请求侧 schema：query/path/header 参数 + requestBody 字段
  getMockRequestSchema: ({ method, path, serviceId }) =>
    ipcRenderer.invoke("get-mock-request-schema", { method, path, serviceId }),

  // 向对应服务配置的后端地址执行当前 OpenAPI 接口的 curl 调试请求
  executeMockBackendCurl: ({ method, path, params, body, serviceId }) =>
    ipcRenderer.invoke("execute-mock-backend-curl", {
      method,
      path,
      params,
      body,
      serviceId,
    }),

  // 请求对应服务本机已启动的 mock 服务
  executeMockLocalCurl: ({ method, path, params, body, serviceId }) =>
    ipcRenderer.invoke("execute-mock-local-curl", {
      method,
      path,
      params,
      body,
      serviceId,
    }),

  // 请求历史：全量拉取 / 清空
  getMockHistory: (serviceId) =>
    ipcRenderer.invoke("get-mock-history", { serviceId }),

  clearMockHistory: (serviceId) =>
    ipcRenderer.invoke("clear-mock-history", { serviceId }),

  // 按次返回（规则 sequence）的计数清零
  resetMockSequence: (serviceId) =>
    ipcRenderer.invoke("reset-mock-sequence", { serviceId }),

  // 录制：把代理到后端的真实响应固化成 mock 场景
  getMockRecording: (serviceId) =>
    ipcRenderer.invoke("get-mock-recording", { serviceId }),

  startMockRecording: (name, excludeMock = false, serviceId) =>
    ipcRenderer.invoke("start-mock-recording", { name, excludeMock, serviceId }),

  stopMockRecording: (serviceId) =>
    ipcRenderer.invoke("stop-mock-recording", { serviceId }),

  // 场景：命名的规则文件快照，可保存 / 应用 / 编辑 / 删除
  listMockScenes: (serviceId) =>
    ipcRenderer.invoke("list-mock-scenes", { serviceId }),

  saveMockScene: (name, serviceId) =>
    ipcRenderer.invoke("save-mock-scene", { name, serviceId }),

  addRulesToMockScene: (name, rulesJson, mode, serviceId) =>
    ipcRenderer.invoke("add-rules-to-mock-scene", {
      name,
      rulesJson,
      mode,
      serviceId,
    }),

  applyMockScene: (name, serviceId) =>
    ipcRenderer.invoke("apply-mock-scene", { name, serviceId }),

  deleteMockScene: (name, serviceId) =>
    ipcRenderer.invoke("delete-mock-scene", { name, serviceId }),

  renameMockScene: (oldName, newName, serviceId) =>
    ipcRenderer.invoke("rename-mock-scene", { oldName, newName, serviceId }),

  exportMockScene: (name, serviceId) =>
    ipcRenderer.invoke("export-mock-scene", { name, serviceId }),

  importMockScene: (serviceId) =>
    ipcRenderer.invoke("import-mock-scene", { serviceId }),

  getMockSceneRules: (name, serviceId) =>
    ipcRenderer.invoke("get-mock-scene-rules", { name, serviceId }),

  saveMockSceneRules: (name, rulesJson, serviceId) =>
    ipcRenderer.invoke("save-mock-scene-rules", { name, rulesJson, serviceId }),

  // 用系统默认应用打开 mock-rules.json；传场景名则打开对应场景文件
  openMockRulesFile: (scene, serviceId) =>
    ipcRenderer.invoke("open-mock-rules-file", { scene, serviceId }),

  // 打开包含 mock-rules.json 或场景文件的文件夹，并选中该文件
  openMockRulesFolder: (opts, serviceId) =>
    ipcRenderer.invoke(
      "open-mock-rules-folder",
      typeof opts === "string"
        ? { scene: opts, serviceId }
        : { ...(opts || {}), ...(serviceId ? { serviceId } : {}) },
    ),

  // 清理 monorepo：删除指定仓库下的 node_modules / dist / .turbo / build 目录
  cleanMonorepo: (repoKey) => ipcRenderer.invoke("clean-monorepo", { repoKey }),

  // 一键重装：清理后在指定仓库执行 pnpm install
  reinstallMonorepo: (repoKey) =>
    ipcRenderer.invoke("reinstall-monorepo", { repoKey }),

  // 终止进行中的清理 / 重装
  stopCleanMonorepo: () => ipcRenderer.invoke("stop-clean-monorepo"),

  // 开发环境体检：并发检测 node / pnpm / git / brew / mock-skill 等环境版本，返回结果数组
  checkEnv: () => ipcRenderer.invoke("check-env"),

  // 把 app 内置的 vjtools 命令装到 PATH：{ success, status: installed|already|external|canceled, linkPath, error }
  installCli: () => ipcRenderer.invoke("install-cli"),

  // 从 PATH 移除 app 装的 vjtools 软链：{ success, status: removed|none|canceled, removed, remaining, error }
  uninstallCli: () => ipcRenderer.invoke("uninstall-cli"),

  // 端口占用查看：传入端口数组，返回每个端口的占用状态、进程名、PID
  checkPorts: (ports) => ipcRenderer.invoke("check-ports", { ports }),

  // 单端口 kill：用于端口查看器中逐行操作
  killSinglePort: (port) => ipcRenderer.invoke("kill-single-port", { port }),

  // 在指定项目目录执行一条调试命令（用于打包后排查问题）
  runProjectCommand: (projectId, command) =>
    ipcRenderer.invoke("run-project-command", { projectId, command }),

  getProjectLog: (projectId) =>
    ipcRenderer.invoke("get-project-log", projectId),

  openLogsWindow: () =>
    ipcRenderer.invoke("open-logs-window"),

  openWindow: (route) =>
    ipcRenderer.invoke("open-window", route),

  closeWindow: () =>
    ipcRenderer.invoke("close-window"),

  // 导出日志到本地文件
  exportLog: (logText, defaultFilename) =>
    ipcRenderer.invoke("export-log", { logText, defaultFilename }),

  // ── 应用清理 ────────────────────────────────────────────────────────────────

  // 获取各可清理项的当前体积（Chromium 缓存 / mock 资源）
  getCleanupInfo: () => ipcRenderer.invoke("get-cleanup-info"),

  // 按勾选项执行清理，传入 target id 数组（appCache / windowState / mockData / config）
  runCleanup: (targets) => ipcRenderer.invoke("run-cleanup", { targets }),

  // ── 事件监听 ────────────────────────────────────────────────────────────────

  /**
   * 监听来自主进程的日志推送
   * 每当子进程有 stdout/stderr 输出时，主进程通过 "process-log" 频道发送过来
   *
   * @param {Function} callback - 接收 { projectId, data } 的回调函数
   * @returns {Function} 调用后取消监听（可在组件卸载时调用）
   */
  onProcessLog: (callback) => {
    const handler = (_, data) => callback(data);
    ipcRenderer.on("process-log", handler);
    // 返回取消监听函数，供调用方在不需要时手动清理
    return () => ipcRenderer.removeListener("process-log", handler);
  },

  /**
   * 监听来自主进程的进程状态变更
   * 当进程状态切换（starting / running / stopped / error）时触发
   *
   * @param {Function} callback - 接收 { projectId, status } 的回调函数
   * @returns {Function} 调用后取消监听
   */
  onProcessStatus: (callback) => {
    const handler = (_, data) => callback(data);
    ipcRenderer.on("process-status", handler);
    // 返回取消监听函数，供调用方在不需要时手动清理
    return () => ipcRenderer.removeListener("process-status", handler);
  },

  /**
   * 监听 mock server 的结构化请求记录推送（请求历史面板实时更新）
   *
   * @param {Function} callback - 接收单条历史 entry 的 JSON 文本（在页面里 parseJsonLossless，
   *   不能在这里解析：rawJSON 包装过不了 contextBridge）
   * @returns {Function} 调用后取消监听
   */
  onMockRequest: (callback) => {
    const handler = (_, data) => callback(data);
    ipcRenderer.on("mock-request", handler);
    return () => ipcRenderer.removeListener("mock-request", handler);
  },

  /**
   * 监听录制状态变化推送（开始/停止/新录到一条时触发）
   *
   * @param {Function} callback - 接收 { enabled, sceneName?, count?, startedAt? }
   * @returns {Function} 调用后取消监听
   */
  onMockRecording: (callback) => {
    const handler = (_, data) => callback(data);
    ipcRenderer.on("mock-recording", handler);
    return () => ipcRenderer.removeListener("mock-recording", handler);
  },

  // ── 改动测试台（commit-range-test 派给 T3 Code 跑）──────────────────────────────

  // 发起前的候选范围：{ repoPath, branch, head, ahead: { ref, base, count } | null, commits, fetchError }
  rangeTestCandidates: (payload) => ipcRenderer.invoke("range-test-candidates", payload),
  // 所有记录（~/test-records/<仓库>/<主题>/）：{ records, recordsDir }
  rangeTestList: () => ipcRenderer.invoke("range-test-list"),
  // 发起：{ repoKey, range: { kind, count?, from?, to? }, topic, provider?, model? } → { dir, threadId }
  //（provider / model 不传就用「T3 设置」里的默认值）
  rangeTestStart: (payload) => ipcRenderer.invoke("range-test-start", payload),
  // 详情：{ dir } → { record, status, statusError, thread, threadError }
  rangeTestDetail: (payload) => ipcRenderer.invoke("range-test-detail", payload),
  // 改动块核对（慢，按需调）：{ dir } → { check }
  rangeTestCheck: (payload) => ipcRenderer.invoke("range-test-check", payload),
  // 确认点回复：{ dir, reply: { confirm, removals, edits, questions, groups, sites, note } }
  rangeTestReply: (payload) => ipcRenderer.invoke("range-test-reply", payload),
  // 开测之后的下一步：{ dir, kind: "continue" | "fix-evidence" | "check-offline" | "regress" | "new-thread", commits?, provider?, model? }
  //（provider / model 只对 new-thread 有效：原线程的模型改不了）
  rangeTestContinue: (payload) => ipcRenderer.invoke("range-test-continue", payload),
  // 回归可选的修复提交：{ dir } → { testedHead, commits }
  rangeTestFixCommits: (payload) => ipcRenderer.invoke("range-test-fix-commits", payload),
  // 常用 dev 端口的占用情况：→ { ports: [{ port, pid, command, cwd }], note }
  rangeTestPorts: () => ipcRenderer.invoke("range-test-ports"),
  // commit-range-test 是否装好、带不带 --json：→ { installed, hasJson, path }
  rangeTestSkill: () => ipcRenderer.invoke("range-test-skill"),
  // T3 里能选的 provider 和模型：→ { providers: [{ id, driver, name, enabled, loadsClaudeSkills, models }], error, defaults }
  rangeTestModels: () => ipcRenderer.invoke("range-test-models"),
  // 在浏览器里打开 T3 线程
  rangeTestOpenThread: (payload) => ipcRenderer.invoke("range-test-open-thread", payload),
  // 读证据里引用的截图（只限产物目录内）：{ dir, path } → { dataUrl }
  rangeTestAsset: (payload) => ipcRenderer.invoke("range-test-asset", payload),
  // 在访达里定位一个文件：{ path }
  rangeTestReveal: (payload) => ipcRenderer.invoke("range-test-reveal", payload),
  // 产物文件或线程状态变了：{ dir, kind: "files" | "thread" | "thread-error", thread?, error? }
  onRangeTestChanged: (callback) => {
    const handler = (_, data) => callback(data);
    ipcRenderer.on("range-test-changed", handler);
    return () => ipcRenderer.removeListener("range-test-changed", handler);
  },

  // ── 自动升级 ──────────────────────────────────────────────────────────────────

  // 手动检查更新
  checkForUpdates: () => ipcRenderer.invoke("check-for-updates"),

  // 用户确认后开始下载
  downloadUpdate: () => ipcRenderer.invoke("download-update"),

  // 下载完成后退出并安装
  quitAndInstall: () => ipcRenderer.invoke("quit-and-install"),

  // 监听升级状态推送（checking / available / not-available / downloaded / error）
  onUpdateStatus: (callback) => {
    const handler = (_, data) => callback(data);
    ipcRenderer.on("update-status", handler);
    return () => ipcRenderer.removeListener("update-status", handler);
  },

  // 监听下载进度推送（percent / bytesPerSecond / transferred / total）
  onUpdateProgress: (callback) => {
    const handler = (_, data) => callback(data);
    ipcRenderer.on("update-progress", handler);
    return () => ipcRenderer.removeListener("update-progress", handler);
  },
});
