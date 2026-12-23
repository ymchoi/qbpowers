import assert from "node:assert/strict";
import {
  existsSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
  type Dirent,
} from "node:fs";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";

export const AGENTS_BYTE_LIMIT = 20_000;

const FENCE = /^ {0,3}(?:\x60{3,}|~{3,})/;
const ATX_HEADING = /^ {0,3}#{1,6}(?:[ \t]+(.*?))?[ \t]*$/;
const CODE_SPAN = /(?<!\x60)(\x60+)(.+?)(?<!\x60)\1(?!\x60)/g;
const INLINE_LINK = /!?\[[^\]]*\]\(\s*(<[^>]*>|[^)\s]+)(?:\s+(?:"[^"]*"|'[^']*'))?\s*\)/g;
const REFERENCE_DEF = /^ {0,3}\[[^\]]+\]:\s*(<[^>]*>|\S+)/;
const SCHEME = /^[A-Za-z][A-Za-z0-9+.-]*:/;
const SHELL_INFOS = new Set(["sh", "bash", "zsh", "shell", "console"]);
const PLACEHOLDERS = ["<", ">", "*", "{", "$", "...", "(", "|"];
const LOCATION_SUFFIX = /:[^/]*$/;
const numberFormat = new Intl.NumberFormat("en-US");

type Problem = { file: string; line?: number; message: string };
type Link = { file: string; line: number; written: string; target: string; fragment: string };

function readLines(path: string): string[] {
  return readFileSync(path, "utf8").split(/\r\n|\n|\r/);
}

function fsCode(error: unknown): unknown {
  return typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
}

function resolvedPath(path: string): string {
  const absolute = isAbsolute(path) ? path : process.cwd() + sep + path;
  const suffix: string[] = [];
  let ancestor = absolute;
  for (;;) {
    try {
      return resolve(realpathSync.native(ancestor), ...suffix);
    } catch (error) {
      if (fsCode(error) !== "ENOENT" && fsCode(error) !== "ENOTDIR") throw error;
      const parent = dirname(ancestor);
      if (parent === ancestor) return resolve(absolute);
      suffix.unshift(basename(ancestor));
      ancestor = parent;
    }
  }
}

function isFile(path: string): boolean {
  return statSync(path, { throwIfNoEntry: false })?.isFile() === true;
}

function fileEntries(path: string): Dirent[] {
  if (!statSync(path, { throwIfNoEntry: false })?.isDirectory()) return [];
  return readdirSync(path, { withFileTypes: true });
}

export function findRepoRoot(subproject: string): string | undefined {
  let directory = subproject;
  while (!existsSync(join(directory, ".git"))) {
    const parent = dirname(directory);
    if (parent === directory) return undefined;
    directory = parent;
  }
  return directory;
}

function* markdownFiles(directory: string): Generator<string> {
  for (const entry of fileEntries(directory)) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) yield* markdownFiles(path);
    else if (entry.name.endsWith(".md") && isFile(path)) yield path;
  }
}

function subprojectDocuments(subproject: string): string[] {
  const agents = join(subproject, "AGENTS.md");
  return [
    ...(isFile(agents) ? [agents] : []),
    ...[...markdownFiles(join(subproject, "docs"))].sort(),
  ];
}

function fenceInfos(lines: readonly string[]): (string | undefined)[] {
  let fence: string | undefined;
  let info = "";
  return lines.map((line) => {
    const match = FENCE.exec(line);
    if (!match) return fence === undefined ? undefined : info;
    const marker = match[0].trimStart();
    const rest = line.slice(match[0].length).trim();
    if (fence === undefined) {
      fence = marker;
      info = rest.replace(/\s.*/s, "").toLowerCase();
    } else if (marker.startsWith(fence) && rest === "") {
      fence = undefined;
    }
    return info;
  });
}

function* proseLines(lines: readonly string[]): Generator<[number, string]> {
  const infos = fenceInfos(lines);
  for (const [index, line] of lines.entries()) {
    if (infos[index] === undefined) yield [index + 1, line];
  }
}

function captured(match: RegExpExecArray, group: number): string {
  const text = match[group];
  assert(text !== undefined, `a pattern matched without capturing group ${group}: ${match[0]}`);
  return text;
}

function codeSpans(line: string): string[] {
  return [...line.matchAll(CODE_SPAN)].map((match) => captured(match, 2));
}

function renderedText(markup: string): string {
  return markup
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/<[^>]+>/g, "")
    .replaceAll("*", "");
}

export function githubAnchor(heading: string): string {
  const parts: string[] = [];
  let last = 0;
  for (const match of heading.matchAll(CODE_SPAN)) {
    parts.push(renderedText(heading.slice(last, match.index)), match[0]);
    last = match.index + match[0].length;
  }
  parts.push(renderedText(heading.slice(last)));
  return parts
    .join("")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}_\- ]/gu, "")
    .replaceAll(" ", "-");
}

export function headingAnchors(path: string): Set<string> {
  const anchors = new Set<string>();
  const seen = new Map<string, number>();
  for (const [, line] of proseLines(readLines(path))) {
    const match = ATX_HEADING.exec(line);
    if (!match) continue;
    const text = (match[1] ?? "").replace(/[ \t]+#+$/, "");
    const base = githubAnchor(text.trim());
    const count = seen.get(base) ?? 0;
    seen.set(base, count + 1);
    anchors.add(count === 0 ? base : `${base}-${count}`);
  }
  return anchors;
}

function relativeLinkTargets(line: string): string[] {
  const stripped = line.replace(CODE_SPAN, (match) => " ".repeat(match.length));
  const written = [...stripped.matchAll(INLINE_LINK)].map((match) => captured(match, 1));
  const definition = REFERENCE_DEF.exec(stripped);
  if (definition) written.push(captured(definition, 1));
  return written
    .map((target) => (target.startsWith("<") ? target.slice(1, -1) : target))
    .filter((target) => target && !SCHEME.test(target) && !target.startsWith("/"));
}

function unquote(text: string): string {
  return text.replace(/(?:%[0-9a-f]{2})+/gi, (bytes) =>
    Buffer.from(bytes.replaceAll("%", ""), "hex").toString("utf8"),
  );
}

function* iterLinks(file: string): Generator<Link> {
  for (const [line, text] of proseLines(readLines(file))) {
    for (const written of relativeLinkTargets(text)) {
      const hash = written.indexOf("#");
      const location = unquote(hash < 0 ? written : written.slice(0, hash));
      const path = location ? dirname(file) + sep + location : file;
      const fragment = hash < 0 ? "" : unquote(written.slice(hash + 1)).toLowerCase();
      yield { file, line, written, target: resolvedPath(path), fragment };
    }
  }
}

function isUnderTempFiles(target: string, base: string): boolean {
  return relative(base, target).split(sep).includes(".temp_files");
}

function brokenLinkReason(link: Link): string | undefined {
  if (!existsSync(link.target)) return `link \`${link.written}\`: target does not exist`;
  if (
    link.fragment &&
    extname(link.target) === ".md" &&
    !headingAnchors(link.target).has(link.fragment)
  ) {
    return `link \`${link.written}\`: no heading with anchor #${link.fragment}`;
  }
}

function linkProblems(links: Iterable<Link>, subproject: string): Problem[] {
  const base = resolvedPath(subproject);
  const problems: Problem[] = [];
  for (const link of links) {
    if (isUnderTempFiles(link.target, base)) continue;
    const message = brokenLinkReason(link);
    if (message) problems.push({ file: link.file, line: link.line, message });
  }
  return problems;
}

export function checkDocumentTable(subproject: string): Problem[] {
  const agents = join(subproject, "AGENTS.md");
  if (!isFile(agents)) return [{ file: agents, message: "does not exist" }];
  const links = [...iterLinks(agents)];
  const linked = new Set(links.map((link) => link.target));
  const problems: Problem[] = [];
  for (const doc of subprojectDocuments(subproject)) {
    if (doc !== agents && !linked.has(resolvedPath(doc))) {
      problems.push({ file: doc, message: "not linked from AGENTS.md" });
    }
  }
  return problems.concat(linkProblems(links, subproject));
}

export function checkLinks(subproject: string): Problem[] {
  const agents = join(subproject, "AGENTS.md");
  return subprojectDocuments(subproject)
    .filter((doc) => doc !== agents)
    .flatMap((doc) => linkProblems(iterLinks(doc), subproject));
}

function isPlaceholder(text: string): boolean {
  return PLACEHOLDERS.some((mark) => text.includes(mark));
}

function isMissingPath(word: string, bases: readonly string[]): boolean {
  if (!word.includes("/") || word.includes("://") || isPlaceholder(word)) return false;
  const path = word.replace(LOCATION_SUFFIX, "");
  const first = path.replace(/\/.*/, "");
  if (first === "" || first === "." || first === ".." || first === ".temp_files") return false;
  const roots = bases.filter((base) => existsSync(join(base, first)));
  return roots.length > 0 && !roots.some((base) => existsSync(`${base}${sep}${path}`));
}

export function missingPaths(text: string, bases: readonly string[]): string[] {
  return text
    .split(/\s+/)
    .filter((word) => !word.startsWith("-"))
    .map((word) => word.replace(/^['"]+|['"]+$/g, ""))
    .filter((word) => isMissingPath(word, bases));
}

export function checkPaths(subproject: string, repoRoot: string | undefined): Problem[] {
  const bases = repoRoot === undefined ? [subproject] : [repoRoot, subproject];
  const problems: Problem[] = [];
  for (const doc of subprojectDocuments(subproject)) {
    const lines = readLines(doc);
    const infos = fenceInfos(lines);
    for (const [index, line] of lines.entries()) {
      const info = infos[index];
      const texts = info === undefined ? codeSpans(line) : SHELL_INFOS.has(info) ? [line] : [];
      for (const text of texts) {
        for (const path of missingPaths(text, bases)) {
          problems.push({
            file: doc,
            line: index + 1,
            message: `\`${path}\` does not exist; for a path that exists only at run time use a placeholder such as \`<work_dir>/pages/\``,
          });
        }
      }
    }
  }
  return problems;
}

export function checkSize(subproject: string): Problem[] {
  const agents = join(subproject, "AGENTS.md");
  const stat = statSync(agents, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.size <= AGENTS_BYTE_LIMIT) return [];
  return [
    {
      file: agents,
      message: `${numberFormat.format(stat.size)} bytes; keep it at or under ${numberFormat.format(AGENTS_BYTE_LIMIT)} (a tool that loads this file cuts it at 24,000)`,
    },
  ];
}

function formatProblem(problem: Problem, subproject: string): string {
  const file = relative(subproject, problem.file).split(sep).join("/");
  const where = problem.line === undefined ? file : `${file}:${problem.line}`;
  return `${where}: ${problem.message}`;
}

export function checkSubproject(
  subproject: string,
  repoRoot: string | undefined,
): { code: number; output: string } {
  const problems = [
    ...checkDocumentTable(subproject),
    ...checkLinks(subproject),
    ...checkPaths(subproject, repoRoot),
    ...checkSize(subproject),
  ];
  if (problems.length === 0) return { code: 0, output: "ok" };
  return {
    code: 1,
    output: problems.map((problem) => formatProblem(problem, subproject)).join("\n"),
  };
}

const USAGE = "usage: check_docs.ts <subproject>";

function usageError(message: string): number {
  console.error(`${USAGE}\ncheck_docs.ts: error: ${message}`);
  return 2;
}

function main(args: readonly string[]): number {
  if (args.length !== 1) return usageError("expected one subproject directory");
  const [target] = args;
  if (!target) return usageError("not a directory: ");
  const subproject = resolvedPath(target);
  if (!statSync(subproject, { throwIfNoEntry: false })?.isDirectory())
    return usageError(`not a directory: ${subproject}`);
  const result = checkSubproject(subproject, findRepoRoot(subproject));
  console.log(result.output);
  return result.code;
}

if (import.meta.main) process.exitCode = main(process.argv.slice(2));
