import type { Interval, Subproject } from "../types";
import { CYCLE_SHARE } from "./decide";

const BYTES_PER_TOKEN = 4.65;
export const AUTO_START_HINT = ` · ${CYCLE_SHARE * 100}%에서 자동 시작`;

type RequestFields = {
  subproject: string;
  rules: string;
  "import line": string;
  problems: string;
};

export function fill(template: string, fields: Partial<RequestFields>): string {
  return template.replace(
    /\{(subproject|rules|import line|problems)\}/g,
    (whole, name: keyof RequestFields) => fields[name] ?? whole,
  );
}

export function newMarker(): string {
  return crypto.randomUUID().slice(0, 8);
}

export function markerOf(text: string): string | undefined {
  return /\[context-doc ([0-9a-f]{8})\]/.exec(text)?.[1];
}

const DRIVE_PATH = /^[a-z]:[/\\]/i;

export function normalizePath(path: string): string {
  const drive = DRIVE_PATH.test(path) ? path.slice(0, 2) : "";
  const tail = drive === "" ? path : path.slice(2).replaceAll("\\", "/");
  const parts: string[] = [];
  for (const part of tail.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") parts.pop();
    else parts.push(part);
  }
  return `${drive}/${parts.join("/")}`;
}

export function repositoryRoot(pluginRoot: string): string {
  return pluginRoot.replace(/\/\.claude\/skills\/[^/]+$/, "");
}

export function subprojectFrom(root: string, path: string): Subproject | "root" | null {
  const prefix = root + "/";
  const windows = DRIVE_PATH.test(prefix);
  const absolute =
    path.startsWith("/") || (windows && (path.startsWith("\\") || DRIVE_PATH.test(path)));
  const dir = normalizePath(absolute ? path : prefix + path);
  const matches = (left: string, right: string) =>
    windows ? left.toLowerCase() === right.toLowerCase() : left === right;
  if (matches(dir, root)) return "root";
  if (!matches(dir.slice(0, prefix.length), prefix)) return null;
  const label = dir.slice(prefix.length);
  return { dir: prefix + label, label };
}

export function relativePath(fromDir: string, toPath: string): string {
  const from = fromDir.split("/").filter(Boolean);
  const to = toPath.split("/").filter(Boolean);
  let shared = 0;
  while (shared < from.length && shared < to.length && from[shared] === to[shared]) shared += 1;
  return [...Array<string>(from.length - shared).fill(".."), ...to.slice(shared)].join("/");
}

export function importLineFor(subprojectDir: string, rulesFile: string): string {
  return `Document rules: @${relativePath(subprojectDir, rulesFile)}`;
}

export function hasImportLine(agentsText: string, expected: string): boolean {
  return agentsText.split(/\r?\n/).some((row) => row.trimEnd() === expected);
}

export function formatTokens(bytes: number): string {
  const tokens = bytes / BYTES_PER_TOKEN;
  const hundreds = Math.round(tokens / 100);
  if (hundreds < 10) return `약 ${hundreds * 100} 토큰`;
  if (hundreds < 100) return `약 ${(hundreds / 10).toFixed(1).replace(/\.0$/, "")}천 토큰`;
  return `약 ${(Math.round(tokens / 1000) / 10).toFixed(1).replace(/\.0$/, "")}만 토큰`;
}

export function splitProjectPath(path: string): [prefix: string, suffix: string] {
  const splitAt = Math.max(path.lastIndexOf("/"), 0);
  return [path.slice(0, splitAt), path.slice(splitAt)];
}

export function docsValue(count: number, bytes: number): string {
  return `${count}개 · ${formatTokens(bytes)}`;
}

export function contextFigures(used: number | undefined, threshold: number | undefined): string {
  if (used === undefined) return "아직 값 없음";
  const toK = (value: number) => `${(value / 1000).toFixed(0)}k`;
  if (threshold === undefined) return toK(used);
  return `${toK(used)} / ${toK(threshold)} (${Math.round((100 * used) / threshold)}%)`;
}

export function lightenCountLine(
  interval: Exclude<Interval, "off">,
  compactions: number,
  lastLighten: number,
): string {
  return `경량화 뒤 압축 ${compactions - lastLighten}/${interval}`;
}
