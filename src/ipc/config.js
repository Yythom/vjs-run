// 配置读写 IPC：get-config 直接吐 live config，set-config 合并保存。
// 改了 mock 关键字段不用这里管：mock 后台进程自己监听 config.json 并重启，app 的订阅会自动重连。

import { app, ipcMain } from "electron";
import { ipcSafe } from "./safe.js";
import {
  getConfig,
  onExternalConfigChange,
  saveConfig,
} from "../config/store.js";
import { sendLog, sendStatus, sendToAllWindows } from "../ui-channel.js";
import { stopAllProcesses } from "../process-manager.js";
import { forgetMockClient, mockPaneId } from "../mock/service.js";
import { stopRecording } from "../mock/recorder.js";

export function registerConfigIpc() {
  // config.json 被外部（如 AI 用 vjtools mock config 命令或手改文件）改写：
  // 若有服务被移出配置，一并清理其客户端态、录制态与日志缓冲，再推给渲染层刷新
  onExternalConfigChange((prev, next) => {
    const nextIds = new Set((next.mockServices || []).map((s) => s.id));
    for (const svc of prev?.mockServices || []) {
      if (!nextIds.has(svc.id)) {
        stopRecording(svc.id);
        forgetMockClient(svc.id);
        sendStatus(mockPaneId(svc.id), "stopped");
        sendLog(mockPaneId(svc.id), null);
      }
    }
    sendToAllWindows("config-changed", { ...next, _appVersion: app.getVersion() });
  });

  ipcMain.handle("get-config", () => ({
    ...getConfig(),
    _appVersion: app.getVersion(),
  }));

  ipcSafe("set-config", async (_, partial) => {
    if (partial.frontendProjectGroups) {
      stopAllProcesses();
    }

    const next = saveConfig(partial);
    const payload = { ...next, _appVersion: app.getVersion() };
    // 同步通知其它窗口（例如独立打开的副日志窗口），确保服务名/端口等展示即时刷新
    sendToAllWindows("config-changed", payload);

    // 渲染进程拿到返回值后会整体替换 config state，这里必须把 _appVersion 一起带上，
    // 否则侧边栏的版本号会在保存配置后丢失、回落到兜底值。
    return { config: payload };
  });
}
