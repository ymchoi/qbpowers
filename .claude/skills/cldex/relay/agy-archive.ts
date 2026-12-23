import { existsSync, mkdirSync, readdirSync, renameSync } from "node:fs";
import { join } from "node:path";

export function isAgyId(value: unknown): value is string {
  return typeof value === "string" && /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(value);
}

export function moveAgyConversation(dataDir: string, id: string, toArchive: boolean): boolean {
  const active = join(dataDir, "conversations");
  const archive = join(dataDir, "cldex-archive");
  const [source, destination] = toArchive ? [active, archive] : [archive, active];
  const db = `${id}.db`;
  if (!existsSync(join(source, db))) return false;
  const sidecars = readdirSync(source).filter((file) => file.startsWith(`${db}-`));
  // The database publishes a complete archive on exit and claims it before restore.
  const files = toArchive ? [...sidecars, db] : [db, ...sidecars];
  mkdirSync(destination, { recursive: true });
  if (files.some((file) => existsSync(join(destination, file)))) {
    throw new Error(`Gemini conversation files for ${id} already exist in ${destination}`);
  }
  const moved: string[] = [];
  try {
    for (const file of files) {
      renameSync(join(source, file), join(destination, file));
      moved.push(file);
    }
  } catch (error) {
    for (const file of moved.reverse()) renameSync(join(destination, file), join(source, file));
    throw error;
  }
  return true;
}
