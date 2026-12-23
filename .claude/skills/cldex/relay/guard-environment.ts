import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

import { isObject } from "./json.ts";

export const binDir = resolve(import.meta.dirname, "../bin");

export function isGuardedPlatform(platform: NodeJS.Platform): boolean {
  return platform === "darwin" || platform === "linux";
}

export function sessionExports(platform: NodeJS.Platform, dir: string): string {
  if (!isGuardedPlatform(platform)) return "";
  const quoted = "'" + dir.replaceAll("'", "'\\''") + "'";
  return `export PATH=${quoted}:"$PATH"\nunset CLDEX_KILL_ROOT\n`;
}

export function threadEnvironment(
  platform: NodeJS.Platform,
  policy: unknown,
  pid: number,
  relayPath = process.env.PATH,
) {
  if (!isGuardedPlatform(platform)) return undefined;
  const set = isObject(policy) && isObject(policy.set) ? policy.set : {};
  const path = set.PATH === undefined ? relayPath : set.PATH;
  if (typeof path !== "string" || !path) return undefined;
  return { set: { PATH: `${binDir}:${path}`, CLDEX_KILL_ROOT: String(pid) } };
}

if (import.meta.main) {
  const exports = sessionExports(process.platform, binDir);
  if (exports) {
    const file = process.env.CLAUDE_ENV_FILE;
    if (!file) throw new Error("Missing CLAUDE_ENV_FILE");
    if (!existsSync(file) || !readFileSync(file, "utf8").includes(exports))
      appendFileSync(file, exports);
  }
}
