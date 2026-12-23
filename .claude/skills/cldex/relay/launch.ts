import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";

import { API_VERSION, TOKEN_ENV, type RelayReady } from "./api.ts";
import { isObject, messageOf } from "./json.ts";

const HOST = "127.0.0.1";

async function freePort(): Promise<number> {
  const socket = createServer();
  await new Promise<void>((resolve, reject) => {
    socket.once("error", reject);
    socket.listen(0, HOST, resolve);
  });
  const address = socket.address();
  await new Promise<void>((resolve, reject) => {
    socket.close((error) => (error ? reject(error) : resolve()));
  });
  if (!address || typeof address === "string") throw new Error("Could not reserve a loopback port");
  return address.port;
}

async function launch(token: string, ownerPid: number): Promise<RelayReady> {
  const port = await freePort();
  const relay = spawn(
    process.execPath,
    [join(import.meta.dirname, "relay.ts"), String(port), String(ownerPid)],
    {
      detached: true,
      windowsHide: true,
      stdio: "ignore",
    },
  );
  let startupError: string | undefined;
  relay.once("error", (error) => {
    startupError = error.message;
  });
  relay.once("exit", (code, signal) => {
    startupError = `Relay exited (${signal ?? `code ${code}`})`;
  });
  const deadline = Date.now() + 10_000;
  try {
    while (Date.now() < deadline) {
      if (startupError) throw new Error(startupError);
      const response = await fetch(`http://${HOST}:${port}/health`, {
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(Math.max(1, Math.min(250, deadline - Date.now()))),
      }).catch(() => undefined);
      if (response) {
        const health: unknown = await response.json().catch(() => undefined);
        if (
          response.ok &&
          relay.pid !== undefined &&
          isObject(health) &&
          health.ok === true &&
          health.pid === relay.pid &&
          health.version === API_VERSION
        ) {
          relay.unref();
          return { port, pid: relay.pid };
        }
      }
      await setTimeout(25);
    }
    throw new Error("Relay did not answer /health within 10 seconds");
  } catch (error) {
    if (!startupError) relay.kill();
    throw error;
  }
}

try {
  const token = process.env[TOKEN_ENV];
  if (!token) throw new Error(`${TOKEN_ENV} is required`);
  const ready = await launch(token, process.ppid);
  process.stdout.write(`${JSON.stringify(ready)}\n`);
} catch (error) {
  process.stderr.write(`${messageOf(error)}\n`);
  process.exitCode = 1;
}
