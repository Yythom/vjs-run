// 把内置 mock 资源（mock-rules.json / mock-data）作为种子复制到 <userData>/mock-assets。
// 纯 node 实现，app（user-assets.js 传 app.getPath("userData")）和 vjtools CLI 共用。

import fs from "node:fs";
import path from "node:path";
import { BUILTIN_MOCK_ASSETS_DIR } from "../paths.js";
import { cliPaths } from "../cli/user-data.js";
import { DEFAULT_MOCK_SERVICE_ID } from "./service-id.js";

export function seedMockAssets(userDataDir, serviceId = DEFAULT_MOCK_SERVICE_ID) {
  const { mockAssetsDir: userDir, rulesFile, dataDir, serviceId: sid } = cliPaths(userDataDir, serviceId);
  if (!fs.existsSync(userDir)) fs.mkdirSync(userDir, { recursive: true });

  if (!fs.existsSync(rulesFile)) {
    const seed = path.join(BUILTIN_MOCK_ASSETS_DIR, "mock-rules.json");
    try {
      // 只有默认服务带内置示例规则；新增的独立服务从空规则集开始
      if (sid === DEFAULT_MOCK_SERVICE_ID && fs.existsSync(seed)) fs.copyFileSync(seed, rulesFile);
      else fs.writeFileSync(rulesFile, "[]\n");
    } catch (_) {
      fs.writeFileSync(rulesFile, "[]\n");
    }
  }

  if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });

  return { userDir, rulesFile, dataDir };
}
