import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";

import { TOKEN_ENV } from "./api.ts";
import { systemClock } from "./clock.ts";
import { threadEnvironment } from "./guard-environment.ts";
import { isObject, messageOf, type JsonObject } from "./json.ts";

export type AppServerCommand = { file: string; args: readonly string[] };
export type Log = (line: string) => void;

export const codexCommand: AppServerCommand = {
  file: "codex",
  args: [
    "app-server",
    "--disable",
    "multi_agent",
    "--disable",
    "multi_agent_v2",
    "--disable",
    "goals",
    "-c",
    "agents.enabled=false",
  ],
};

const CLOSE_GRACE_MS = 4_000;

export class AppServerExit extends Error {}

export class AppServerRpcError extends Error {
  readonly code: number | null;

  constructor(message: string, code: unknown) {
    super(message);
    this.code = typeof code === "number" ? code : null;
  }
}

type Pending = { receive: (message: JsonObject) => void; reject: (error: Error) => void };
type RequestOptions = {
  signal?: AbortSignal;
  received?: (result: JsonObject) => void;
  sent?: () => void;
};

export function rpcObject(value: unknown, field: string): JsonObject {
  if (!isObject(value)) throw new Error(`Invalid app-server ${field}: expected an object`);
  return value;
}

export function rpcString(value: unknown, field: string): string {
  if (typeof value !== "string") throw new Error(`Invalid app-server ${field}: expected a string`);
  return value;
}

function approvalDenial(method: string): JsonObject | undefined {
  switch (method) {
    case "item/commandExecution/requestApproval":
    case "item/fileChange/requestApproval":
      return { decision: "decline" };
    case "item/permissions/requestApproval":
      return { permissions: {}, scope: "turn" };
  }
}

export class AppServer {
  readonly loadedThreads = new Set<string>();
  readonly ready: Promise<void>;
  readonly #closed = Promise.withResolvers<void>();
  readonly #child: ChildProcessWithoutNullStreams;
  readonly #log: Log;
  readonly #pending = new Map<number, Pending>();
  #closing: Promise<void> | undefined;
  #lastId = 0;
  #exited: AppServerExit | undefined;

  constructor(
    command: AppServerCommand,
    log: Log,
    notify: (server: AppServer, method: string, params: JsonObject) => void,
    exited: (server: AppServer, error: AppServerExit) => void,
  ) {
    this.#log = log;
    const env = { ...process.env };
    delete env[TOKEN_ENV];
    this.#child = spawn(command.file, command.args, { windowsHide: true, env });
    log(`app-server started (PID ${this.#child.pid ?? "unavailable"})`);

    let processError: Error | undefined;
    this.#child.on("error", (error) => {
      processError = error;
      this.#failPending(new AppServerExit(`app-server: ${error.message}`));
    });
    this.#child.stdin.on("error", (error) => {
      log(`app-server stdin: ${error.message}`);
      this.#failPending(new AppServerExit(`app-server stdin: ${error.message}`));
    });
    this.#child.once("close", (code, signal) => {
      const error = new AppServerExit(
        processError
          ? `app-server: ${processError.message}`
          : `app-server exited (${signal ?? `code ${code}`})`,
      );
      this.#exited = error;
      this.#failPending(error);
      log(error.message);
      exited(this, error);
      this.#closed.resolve();
    });

    createInterface({ input: this.#child.stdout, crlfDelay: Infinity }).on("line", (line) => {
      try {
        const message: unknown = JSON.parse(line);
        const envelope = rpcObject(message, "message");
        const { id, method } = envelope;
        if (typeof method === "string") {
          if (typeof id === "number" || typeof id === "string") {
            this.#answerRequest(id, method, log);
          } else if (id === undefined) {
            notify(this, method, rpcObject(envelope.params, `${method} params`));
          } else {
            throw new Error(`Invalid app-server ${method} request id`);
          }
        } else if (method === undefined && typeof id === "number") {
          this.#pending.get(id)?.receive(envelope);
        } else {
          throw new Error("Invalid app-server message envelope");
        }
      } catch (error) {
        log(messageOf(error));
      }
    });
    createInterface({ input: this.#child.stderr, crlfDelay: Infinity }).on("line", (line) => {
      log(`app-server stderr: ${line}`);
    });

    this.ready = this.request("initialize", {
      clientInfo: { name: "cldex", title: "cldex", version: "1" },
      capabilities: { experimentalApi: true, explicitGatewayOauth: true },
    })
      .then((result) => {
        rpcString(result.userAgent, "initialize userAgent");
        this.#write({ method: "initialized" });
      })
      .catch((error: unknown) => {
        void this.close();
        throw error;
      });
  }

  request(method: string, params?: JsonObject, options: RequestOptions = {}): Promise<JsonObject> {
    return new Promise((resolve, reject) => {
      const id = ++this.#lastId;
      const { signal, received, sent } = options;
      const clear = () => {
        this.#pending.delete(id);
        signal?.removeEventListener("abort", abort);
      };
      const abort = () => {
        clear();
        reject(signal?.reason);
      };
      const fail = (error: Error) => {
        clear();
        reject(error);
      };
      if (signal?.aborted) return abort();
      this.#pending.set(id, {
        receive(message) {
          clear();
          try {
            if (message.error !== undefined) {
              const error = rpcObject(message.error, `${method} error`);
              throw new AppServerRpcError(
                `${method}: ${rpcString(error.message, "error message")}`,
                error.code,
              );
            }
            const result = rpcObject(message.result, `${method} result`);
            received?.(result);
            resolve(result);
          } catch (error) {
            reject(error);
          }
        },
        reject: fail,
      });
      signal?.addEventListener("abort", abort, { once: true });
      try {
        this.#write({ id, method, params });
        sent?.();
      } catch (error) {
        clear();
        reject(error);
      }
    });
  }

  async modelTiers(model: string, signal: AbortSignal): Promise<string[] | undefined> {
    let cursor: string | null = null;
    do {
      const { data, nextCursor } = await this.request(
        "model/list",
        { includeHidden: true, cursor: cursor ?? undefined },
        { signal },
      );
      cursor = nextCursor === null ? null : rpcString(nextCursor, "model/list nextCursor");
      if (!Array.isArray(data))
        throw new Error("Invalid app-server model/list data: expected an array");
      for (const entry of data) {
        if (!isObject(entry) || entry.model !== model) continue;
        const { serviceTiers } = entry;
        if (!Array.isArray(serviceTiers))
          throw new Error("Invalid app-server model/list serviceTiers: expected an array");
        return serviceTiers.map((tier: unknown) =>
          rpcString(rpcObject(tier, "model/list tier").id, "model/list tier id"),
        );
      }
    } while (cursor !== null);
    return undefined;
  }

  async threadConfig(cwd: string, computerUse: boolean): Promise<JsonObject | undefined> {
    const { config } = await this.request("config/read", { includeLayers: false, cwd });
    const { mcp_servers, shell_environment_policy } = rpcObject(config, "config/read config");
    const environment = threadEnvironment(
      process.platform,
      shell_environment_policy,
      this.#child.pid!,
    );
    const settings: JsonObject = environment ? { shell_environment_policy: environment } : {};
    const servers =
      mcp_servers === undefined ? {} : rpcObject(mcp_servers, "config/read config.mcp_servers");
    const overrides: JsonObject = {};
    if (Object.hasOwn(servers, "node_repl")) overrides.node_repl = { enabled: computerUse };
    if (Object.hasOwn(servers, "qb-statusline")) overrides["qb-statusline"] = { enabled: false };
    if (Object.keys(overrides).length) settings.mcp_servers = overrides;
    return Object.keys(settings).length ? settings : undefined;
  }

  close(): Promise<void> {
    return (this.#closing ??= this.#shutdown());
  }

  async #shutdown(): Promise<void> {
    this.#child.stdin.end();
    const timer = new AbortController();
    const exited = await Promise.race([
      this.#closed.promise.then(() => true),
      systemClock.sleep(CLOSE_GRACE_MS, timer.signal).then(() => false),
    ]).finally(() => timer.abort());
    if (exited) return;

    this.#log(`Forcing app-server shutdown (PID ${this.#child.pid})`);
    this.#child.stdin.destroy();
    this.#child.stdout.destroy();
    this.#child.stderr.destroy();
    this.#child.kill("SIGKILL");
    this.#child.unref();
  }

  #write(message: JsonObject): void {
    if (this.#exited) throw this.#exited;
    if (!this.#child.stdin.writable) throw new AppServerExit("app-server stdin is closed");
    this.#child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  #failPending(error: Error): void {
    for (const pending of this.#pending.values()) pending.reject(error);
  }

  #answerRequest(id: number | string, method: string, log: Log): void {
    const denial = approvalDenial(method);
    if (denial) {
      log(`Denied app-server request ${method}`);
      this.#write({ id, result: denial });
    } else {
      log(`Rejected app-server request ${method} (-32601)`);
      this.#write({ id, error: { code: -32601, message: `cldex has no handler for ${method}` } });
    }
  }
}
