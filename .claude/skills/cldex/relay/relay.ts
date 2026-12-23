import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { isAbsolute } from "node:path";

import {
  API_VERSION,
  isRelayRunner,
  isTier,
  TOKEN_ENV,
  type ApiError,
  type Health,
  type LogResponse,
  type TurnStartRequest,
} from "./api.ts";
import type { AgyOptions } from "./agy-turns.ts";
import { codexCommand, type AppServerCommand } from "./app-server.ts";
import { systemClock, type Clock } from "./clock.ts";
import { isObject, messageOf, type JsonObject } from "./json.ts";
import { Slots } from "./slots.ts";
import { Turns } from "./runner-turns.ts";

const LOOPBACK = "127.0.0.1";
const MAX_HOLD_MS = 2_147_483_647;

class BadRequest extends Error {}

type RelayOptions = {
  token: string;
  port: number;
  ownerPid: number;
  ownerAlive?: (pid: number) => boolean;
  appServer?: AppServerCommand;
  agy?: AgyOptions;
  clock?: Clock;
};

function pidExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error) {
      if (error.code === "ESRCH") return false;
      if (error.code === "EPERM") return true;
    }
    throw error;
  }
}

function json(response: ServerResponse, status: number, body: object): void {
  if (response.destroyed) return;
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(body));
}

function reject(response: ServerResponse, status: number, error: string): void {
  json(response, status, { error } satisfies ApiError);
}

async function body(request: IncomingMessage, optional = false): Promise<JsonObject> {
  request.setEncoding("utf8");
  let text = "";
  for await (const chunk of request) text += String(chunk);
  if (optional && text === "") return {};
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new BadRequest("Expected a JSON request body");
  }
  if (!isObject(value)) throw new BadRequest("Expected a JSON object");
  return value;
}

function string(value: unknown, field: string, allowEmpty = false): string {
  if (typeof value !== "string" || (!allowEmpty && !value.trim())) {
    throw new BadRequest(`${field} must be ${allowEmpty ? "a string" : "a nonempty string"}`);
  }
  return value;
}

function milliseconds(value: unknown, field: string, max: number): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > max) {
    throw new BadRequest(`${field} must be an integer from 0 to ${max}`);
  }
  return value;
}

function holdTime(url: URL): number {
  const raw = url.searchParams.get("holdMs");
  if (raw === null) return 0;
  return milliseconds(/^\d+$/.test(raw) ? Number(raw) : NaN, "holdMs", MAX_HOLD_MS);
}

function turnId(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    throw new BadRequest("Invalid turn id encoding");
  }
}

function turnRequest(value: JsonObject): TurnStartRequest {
  const { runner, tier, computerUse, outputSchema, priorTokens } = value;
  if (!isRelayRunner(runner)) throw new BadRequest("Invalid runner");
  if (!isTier(tier)) throw new BadRequest("Invalid tier");
  if (typeof computerUse !== "boolean") throw new BadRequest("computerUse must be a boolean");
  if (runner === "gemini" && (tier !== "default" || computerUse))
    throw new BadRequest("Invalid Gemini assignment");
  if (
    priorTokens !== undefined &&
    (typeof priorTokens !== "number" || !Number.isSafeInteger(priorTokens) || priorTokens < 0)
  ) {
    throw new BadRequest("priorTokens must be a nonnegative safe integer");
  }
  const cwd = string(value.cwd, "cwd");
  if (!isAbsolute(cwd)) throw new BadRequest("cwd must be an absolute path");
  return {
    id: string(value.id, "id"),
    runner,
    conversationId:
      value.conversationId === null ? null : string(value.conversationId, "conversationId"),
    priorTokens,
    input: string(value.input, "input", true),
    model: string(value.model, "model"),
    effort: string(value.effort, "effort"),
    tier,
    cwd,
    outputSchema,
    computerUse,
  };
}

export async function serveRelay(
  options: RelayOptions,
): Promise<{ port: number; close: () => Promise<void>; ownerWatch: Promise<void> }> {
  const {
    token,
    port,
    ownerPid,
    ownerAlive = pidExists,
    appServer = codexCommand,
    agy = {},
    clock = systemClock,
  } = options;
  const lines: string[] = [];
  const log = (line: string) => {
    lines.push(`${new Date(clock.now()).toISOString()} ${line.replace(/[\r\n]+/g, " ")}`);
    if (lines.length > 200) lines.shift();
  };
  const slots = new Slots(clock);
  const turns = new Turns(clock, appServer, log, agy);
  const shutdown = new AbortController();
  let closing: Promise<void> | undefined;

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (request.headers.authorization !== `Bearer ${token}`)
      return reject(response, 401, "Unauthorized");
    const client = new AbortController();
    response.once("close", () => client.abort());
    const url = new URL(request.url ?? "/", `http://${LOOPBACK}`);
    const { method } = request;
    const path = url.pathname;
    if (method === "GET" && path === "/health") {
      return json(response, 200, {
        ok: true,
        pid: process.pid,
        version: API_VERSION,
      } satisfies Health);
    }
    if (method === "GET" && path === "/log") {
      return json(response, 200, { lines } satisfies LogResponse);
    }
    if (method === "POST" && path === "/slots/acquire") {
      const value = await body(request);
      const granted = await slots.acquire(
        string(value.id, "id"),
        milliseconds(value.holdMs, "holdMs", MAX_HOLD_MS),
        client.signal,
      );
      return json(response, 200, { granted });
    }
    if (method === "POST" && path === "/slots/release") {
      const id = string((await body(request)).id, "id");
      const stopped = await turns.stopGemini(id);
      slots.release(id);
      return json(response, 200, stopped ?? {});
    }
    if (method === "POST" && path === "/sleep") {
      await clock.sleep(milliseconds((await body(request)).ms, "ms", 10_000), client.signal);
      return json(response, 200, {});
    }
    if (method === "POST" && path === "/turns") {
      const value = await body(request);
      if (response.destroyed) return;
      if (shutdown.signal.aborted) return reject(response, 503, "The relay is closing");
      const input = turnRequest(value);
      if (input.runner === "gemini" && !slots.holds(input.id))
        return reject(response, 409, "The Gemini worker has no slot");
      const result = await turns.start(input);
      return json(response, result.status, result.body);
    }
    const [, runner, conversation] =
      /^\/conversations\/([^/]+)\/([^/]+)\/commentary$/.exec(path) ?? [];
    if (method === "GET" && conversation !== undefined) {
      if (!isRelayRunner(runner)) throw new BadRequest("Invalid runner");
      return json(
        response,
        200,
        await turns.history(
          runner,
          turnId(conversation),
          url.searchParams.get("cursor"),
          client.signal,
        ),
      );
    }

    const [, worker, action] = /^\/turns\/([^/]+)(?:\/(steer|stop))?$/.exec(path) ?? [];
    if (worker !== undefined) {
      const id = turnId(worker);
      if (method === "GET" && action === undefined) {
        const state = await turns.poll(id, holdTime(url), client.signal);
        return state ? json(response, 200, state) : reject(response, 404, "Unknown worker");
      }
      if (method === "POST" && action === "steer") {
        const accepted = await turns.steer(id, string((await body(request)).text, "text", true));
        return accepted === undefined
          ? reject(response, 404, "Unknown worker")
          : json(response, 200, { accepted });
      }
      if (method === "POST" && action === "stop") {
        await body(request, true);
        const stopped = await turns.stop(id);
        return stopped ? json(response, 200, stopped) : reject(response, 404, "Unknown worker");
      }
    }
    reject(response, 404, "Unknown path");
  }

  const server = createServer((request, response) => {
    void handle(request, response).catch((error: unknown) => {
      if (response.destroyed) return;
      if (
        error instanceof BadRequest ||
        (error instanceof TypeError && "code" in error && error.code === "ERR_INVALID_URL")
      ) {
        reject(response, 400, error.message);
      } else {
        log(messageOf(error));
        reject(response, 500, "Relay request failed");
      }
    });
  });
  await new Promise<void>((resolve, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(port, LOOPBACK, () => {
      server.off("error", rejectListen);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Relay did not bind a TCP port");

  function close(): Promise<void> {
    closing ??= (async () => {
      shutdown.abort();
      const disconnected = new Promise<void>((resolve) => server.close(() => resolve()));
      server.closeAllConnections();
      await turns.close();
      await disconnected;
    })();
    return closing;
  }

  async function watchOwner(): Promise<void> {
    while (!shutdown.signal.aborted) {
      if (!ownerAlive(ownerPid)) {
        await close();
        return;
      }
      slots.sweep();
      await clock.sleep(200, shutdown.signal);
    }
  }
  const ownerWatch = watchOwner();
  return { port: address.port, close, ownerWatch };
}

if (import.meta.main) {
  const token = process.env[TOKEN_ENV];
  const port = Number(process.argv[2]);
  const ownerPid = Number(process.argv[3]);
  if (!token) throw new Error(`${TOKEN_ENV} is required`);
  if (!Number.isInteger(port) || port < 1 || port > 65_535)
    throw new Error("A TCP port is required");
  if (!Number.isSafeInteger(ownerPid) || ownerPid < 1) throw new Error("An owner PID is required");
  const { ownerWatch, close } = await serveRelay({ token, port, ownerPid });
  process.once("SIGINT", () => {
    void close();
  });
  process.once("SIGTERM", () => {
    void close();
  });
  await ownerWatch;
  await close();
  process.exit(0);
}
