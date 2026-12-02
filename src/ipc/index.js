// 所有 IPC 注册的统一入口。main.js 启动期只调一次 registerAllIpc()。
// 拆按业务域：config / app / mock / diagnostics / cleanup / updater。

import { registerConfigIpc } from "./config.js";
import { registerAppIpc } from "./app.js";
import { registerMockIpc } from "../mock/ipc.js";
import { registerDiagnosticsIpc } from "./diagnostics.js";
import { registerCleanupIpc } from "./cleanup.js";
import { registerUpdaterIpc } from "./updater.js";

export function registerAllIpc() {
  registerConfigIpc();
  registerAppIpc();
  registerMockIpc();
  registerDiagnosticsIpc();
  registerCleanupIpc();
  registerUpdaterIpc();
}
