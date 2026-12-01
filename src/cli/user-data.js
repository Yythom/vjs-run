// vjtools CLI 的数据目录。必须与 app 的 app.getPath("userData") 完全一致：
// 两边共用 config.json、mock 规则、场景，只装 CLI 的用户以后装了 app 也能直接接上。
//
// Electron 的 userData = appData/<productName>，按平台分别是：
//   macOS   ~/Library/Application Support/vjtools
//   Windows %APPDATA%\vjtools
//   Linux   $XDG_CONFIG_HOME/vjtools（缺省 ~/.config/vjtools）
// VJTOOLS_USER_DATA_DIR 优先（e2e / 隔离环境，和 main.js 的约定一致）。

import os from "node:os";
import path from "node:path";
import { DEFAULT_MOCK_SERVICE_ID, normalizeMockServiceId } from "../mock/service-id.js";

const APP_NAME = "vjtools";

function defaultUserDataDir() {
  const home = os.homedir();
  if (process.platform === "darwin") {
    return path.join(home, "Library", "Application Support", APP_NAME);
  }
  if (process.platform === "win32") {
    return path.join(process.env.APPDATA || path.join(home, "AppData", "Roaming"), APP_NAME);
  }
  return path.join(process.env.XDG_CONFIG_HOME || path.join(home, ".config"), APP_NAME);
}

export function resolveUserDataDir() {
  return process.env.VJTOOLS_USER_DATA_DIR
    ? path.resolve(process.env.VJTOOLS_USER_DATA_DIR)
    : defaultUserDataDir();
}

/**
 * 某个 mock 服务的磁盘路径集合。
 * - 默认服务（default）沿用老目录 <userData>/mock-assets 与 logs/mock-cli.log，升级零迁移。
 * - 其余服务各自隔离在 <userData>/mock-assets/services/<id>/ 与 logs/mock-<id>.log。
 */
export function cliPaths(userDataDir = resolveUserDataDir(), serviceId = DEFAULT_MOCK_SERVICE_ID) {
  const sid = normalizeMockServiceId(serviceId);
  const isDefault = sid === DEFAULT_MOCK_SERVICE_ID;
  const mockAssetsDir = isDefault
    ? path.join(userDataDir, "mock-assets")
    : path.join(userDataDir, "mock-assets", "services", sid);
  return {
    serviceId: sid,
    userDataDir,
    configFile: path.join(userDataDir, "config.json"),
    mockAssetsDir,
    rulesFile: path.join(mockAssetsDir, "mock-rules.json"),
    dataDir: path.join(mockAssetsDir, "mock-data"),
    // 只装 CLI 的用户没有设置页，spec 目录默认放这里，不用操心路径
    defaultSpecDir: isDefault
      ? path.join(userDataDir, "mock-specs")
      : path.join(userDataDir, "mock-specs", sid),
    logFile: isDefault
      ? path.join(userDataDir, "logs", "mock-cli.log")
      : path.join(userDataDir, "logs", `mock-${sid}.log`),
  };
}
