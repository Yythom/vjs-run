// commit-range-test 装在哪 & coverage.mjs 的路径规则。单拆出来是为了能在 node --test
// 里直接测（coverage.js 会通过 config/store 拉起 electron，不方便在测试里 import）。

import fs from "node:fs";
import path from "node:path";
import { expandHome } from "./records.js";

/** 默认装在哪：`npx skills add -g` / magpie 都软链到这里；可在「T3 设置」里改成实际位置 */
export const DEFAULT_SKILL_DIR = "~/.claude/skills/commit-range-test";

/**
 * skillDir 可以是 skill 目录，也可以是 coverage.mjs 本身的路径（有人只同步 scripts）。
 * 目录就拼上约定好的 scripts/coverage.mjs；路径还不存在时按扩展名猜。
 */
export function coverageScriptIn(skillDir) {
  const p = path.resolve(expandHome(skillDir || DEFAULT_SKILL_DIR));
  try {
    if (fs.statSync(p).isFile()) return p;
  } catch {
    // 不存在：按目录处理，报错里给出完整期望路径
  }
  return path.extname(p) === ".mjs" ? p : path.join(p, "scripts", "coverage.mjs");
}
