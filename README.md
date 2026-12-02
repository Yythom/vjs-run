# vjtools

> 桌面端接口 Mock 与开发工具箱 —— 一站式管理多实例接口 Mock 联调、OpenAPI 转换与常用开发工具。

基于 Electron 构建,目前**仅支持 macOS(Apple Silicon / arm64)**。

## 功能概览

- **Mock 服务** —— 内置多实例 mock server（可同时运行多个独立 Mock 服务，各自隔离端口、spec、规则、场景、录制与历史），支持路径占位符(`/api/user/{id}`)、变体、按次返回与热载。
- **OpenAPI 转换** —— 支持从 Swagger URL 或本地文件转换为 OpenAPI JSON。
- **运维与开发工具** —— 开发环境体检、端口占用管理、应用缓存清理、统计数据计算。
- **配置管理** —— 基于 `electron-store`,配置落在 `~/Library/Application Support/vjtools/config.json`。
- **自动更新** —— 基于 `electron-updater`,侧栏底部可手动检查更新。

## 开发

依赖 [pnpm](https://pnpm.io/)。

```bash
pnpm install

# 开发模式(Vite 热更新 + Electron,自动 attach inspector)
pnpm dev

# 生产模式本地运行(先构建 renderer 再起 Electron)
pnpm start

# 代码检查
pnpm lint         # 只查 src
pnpm lint:all     # src + renderer
```

## 构建 / 发布

```bash
# 打包 macOS(arm64,产出 dmg + zip 到 dist/)
pnpm build:mac

# 版本号 patch 自增并发布到 GitHub Releases
pnpm release:mac
```

## 目录结构

```
src/
  main.js          # 主进程入口:生命周期编排
  config/          # electron-store 配置读写与 normalize
  ipc/             # 主进程 IPC handler
  mock/            # mock server、规则校验与读写(rules.js / scenes.js)、请求历史
  cli/             # vjtools 命令行(不依赖 Electron,与 app 共用 mock 代码和数据)
  services/        # 窗口、自动更新、右键菜单等
renderer/          # 前端(Vite + React),控制台与 mock 配置页
packages/cli/      # vjtools-cli 的 npm 包(构建时从 src/ 收集 CLI 用到的源码)
scripts/           # 测试(node --test)
.claude/skills/    # 配套的 Claude Code / Agent skill
```

## Claude Code Skill

本仓库自带 [`mock-rules`](.claude/skills/mock-rules/SKILL.md) skill,让 Claude Code / Agent 直接帮你安全地增删改 mock 规则(改某个接口返回什么、造假数据联调、关掉某条 mock 等),底层走 `vjtools` 命令:装了 vjtools app 的在「开发环境体检」页点「安装到命令行」即可(用 app 自带的运行时,不需要 node);没装 app 的 `npm i -g vjtools-cli`(见 [packages/cli](packages/cli/README.md))。带校验、幂等、原子写盘,并自动被 mock server 热载。不装 vjtools app 也能用。

### 安装

用 [`skills`](https://github.com/vercel-labs/skills) CLI 从 GitHub 安装(注意命令是 `skills`,复数):

```bash
# 装到当前项目
npx skills add https://github.com/Yythom/vjs-run/tree/main/.claude/skills/mock-rules

# 全局安装(跨项目可用),-g / --global
npx skills add https://github.com/Yythom/vjs-run/tree/main/.claude/skills/mock-rules -g

# 全局 + 指定 agent 为 claude-code,并跳过交互确认
npx skills add https://github.com/Yythom/vjs-run/tree/main/.claude/skills/mock-rules -a claude-code -g -y
```

安装后在 Claude Code 里说「让 `/api/user/profile` 返回 …」「造一份假数据联调」「关掉某条 mock」即可触发。

### 手动直接用 CLI

不装 skill 也可以直接用 `vjtools`(启停、查请求历史等完整命令见 [packages/cli/README.md](packages/cli/README.md)):

```bash
# 管理多个 Mock 服务(新增 / 列表 / 切换默认 / 删除；其余命令加 --service <ID或名称> 或设置 VJTOOLS_MOCK_SERVICE)
vjtools mock ls
vjtools mock add 运营端 --port 3003
vjtools mock use 运营端
vjtools mock rm 运营端

# 列出现有规则
vjtools mock rule list

# 让 GET /api/user/profile 返回自定义数据(response 从 stdin 读 JSON)
echo '{"rc":0,"code":"SUCCESS","data":{"name":"张三","vip":true}}' \
  | vjtools mock rule set --method GET --path /api/user/profile --status 200

# 查看 / 开关 / 删除单条
vjtools mock rule get     --method GET --path /api/user/profile
vjtools mock rule disable --method GET --path /api/user/profile
vjtools mock rule rm      --method GET --path /api/user/profile
```

规则文件默认在 `~/Library/Application Support/vjtools/mock-assets/mock-rules.json`,写盘后 mock server 的 watcher 会自动热载,无需重启。

### Swagger 源服务器 / 后端代理地址

```bash
# 查看
vjtools mock config

# 修改(可只传一个;传 "" 清空)。软件会自动重新加载,改后端代理地址时如果 mock 在运行会自动重启
vjtools mock config --backend https://api.example.com/t2 --swagger-server http://swagger.example.com/t2
```

### 场景(scenes)

把一次联调要 mock 的一组接口收敛成一个命名「场景」(`scenes/<名>.json`,结构与活动规则一致),之后在软件 mock 配置页里「应用」即可一键切换。加 `--scene <名>` 时所有命令改为操作场景文件,**不碰活动规则**:

```bash
# 列出所有场景
vjtools mock rule scenes

# 新建空场景(同名报错)
vjtools mock rule new-scene --scene 登录联调

# 往场景里加/改接口
echo '{"rc":0,"code":"SUCCESS","data":{"token":"abc"}}' \
  | vjtools mock rule set --scene 登录联调 --method POST --path /api/login --status 200

# 查看场景内容
vjtools mock rule list --scene 登录联调

# 应用场景(覆盖活动规则):仅当活动规则为空、或该场景正是当前应用的场景时执行,否则退出码 2;--force 跳过检查
vjtools mock rule apply-scene --scene 登录联调
```

场景文件落在 `~/Library/Application Support/vjtools/mock-assets/scenes/` 下,app 和 CLI 共用,先用 CLI 建的场景之后装了 app 也能直接看到。注意:场景**只是快照**,需要「应用」后才覆盖活动规则生效。软件里点「应用」或用上面的 `apply-scene` 都行。AI 建完场景后会自动尝试不带 `--force` 的 `apply-scene`:活动规则为空、或改的正是当前应用的场景时直接生效;其他情况会先问你,你明确同意后才覆盖。

## License

ISC
