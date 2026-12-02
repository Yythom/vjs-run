// 通用窗口、系统对话框与日志 IPC：
//   - get-log：拉取主进程内存日志缓冲（用于独立副窗口/重开日志面板恢复历史）
//   - get-running：返回当前运行中的 Mock 面板 id 列表
//   - open-window / close-window：多窗口日志查看
//   - open-external / open-directory / select-directory：系统浏览器与访达交互

import { ipcMain, dialog, BrowserWindow, shell } from "electron";
import fs from "node:fs";
import { ipcSafe } from "./safe.js";
import { getRunningMockPaneIds } from "../mock/service.js";
import { getLog } from "../log-buffer.js";
import { flushLogs } from "../ui-channel.js";
import { createSecondaryWindow } from "../services/window.js";

export function registerAppIpc() {
  ipcMain.handle("get-log", (_, paneId) => {
    // 攒批中的日志先落进缓冲，拉到的历史才是完整的
    flushLogs();
    return getLog(paneId);
  });

  ipcSafe("open-window", (_, route) => {
    createSecondaryWindow(route);
  });

  // 用系统浏览器打开链接（日志里打印的地址等）；只放行 http(s)
  ipcSafe("open-external", async (_, url) => {
    const { protocol } = new URL(url);
    if (protocol !== "http:" && protocol !== "https:") {
      throw new Error(`不支持的链接：${url}`);
    }
    await shell.openExternal(url);
  });

  ipcMain.handle("close-window", (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (win) {
      win.close();
    }
  });

  // 返回当前正在运行的 Mock 服务面板 id 列表，供窗口刷新时同步状态
  ipcMain.handle("get-running", () => {
    return getRunningMockPaneIds();
  });

  // 在系统文件管理器中打开指定目录（Finder / 资源管理器）。
  // create=true 时目录不存在就先建出来——调用方（设置页）已经向用户确认过。
  ipcSafe("open-directory", async (_, dirPath, options) => {
    const target = String(dirPath || "").trim();
    if (!target) throw new Error("目录路径为空");
    if (!fs.existsSync(target)) {
      if (!options?.create) throw new Error(`目录不存在: ${target}`);
      fs.mkdirSync(target, { recursive: true });
    }
    const error = await shell.openPath(target);
    if (error) throw new Error(error);
  });

  // 打开系统文件选择器，选择一个文件夹目录
  ipcMain.handle("select-directory", async (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    const { canceled, filePaths } = await dialog.showOpenDialog(win, {
      title: "选择文件夹",
      properties: ["openDirectory"],
    });
    if (canceled) {
      return null;
    }
    return filePaths[0];
  });
}
