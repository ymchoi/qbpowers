import { AgyTurns, type AgyOptions } from "./agy-turns.ts";
import type {
  CommentaryPage,
  RelayRunner,
  TurnPollResponse,
  TurnStartRequest,
  TurnStartResult,
  TurnStopResponse,
} from "./api.ts";
import type { AppServerCommand, Log } from "./app-server.ts";
import type { Clock } from "./clock.ts";
import { CodexTurns } from "./codex-turns.ts";

export class Turns {
  readonly #codex: CodexTurns;
  readonly #gemini: AgyTurns;
  readonly #runners = new Map<string, RelayRunner>();

  constructor(clock: Clock, command: AppServerCommand, log: Log, agy: AgyOptions) {
    this.#codex = new CodexTurns(clock, command, log);
    this.#gemini = new AgyTurns(clock, log, agy);
  }

  async start(request: TurnStartRequest): Promise<TurnStartResult> {
    const runner = this.#runners.get(request.id);
    if (runner && runner !== request.runner) {
      return { status: 409, body: { error: "The worker already belongs to another runner" } };
    }
    this.#runners.set(request.id, request.runner);
    return request.runner === "gemini" ? this.#gemini.start(request) : this.#codex.start(request);
  }

  poll(id: string, holdMs: number, signal: AbortSignal): Promise<TurnPollResponse | undefined> {
    return this.#runners.get(id) === "gemini"
      ? this.#gemini.poll(id, holdMs, signal)
      : this.#codex.poll(id, holdMs, signal);
  }

  async history(
    runner: RelayRunner,
    id: string,
    cursor: string | null,
    signal: AbortSignal,
  ): Promise<CommentaryPage> {
    return runner === "gemini"
      ? { turns: this.#gemini.history(id) }
      : this.#codex.history(id, cursor, signal);
  }

  steer(id: string, text: string): Promise<boolean | undefined> {
    return this.#runners.get(id) === "gemini"
      ? this.#gemini.steer(id, text)
      : this.#codex.steer(id, text);
  }

  async stop(id: string): Promise<TurnStopResponse | undefined> {
    if (this.#runners.get(id) === "gemini") return this.#gemini.stop(id);
    return (await this.#codex.stop(id)) ? {} : undefined;
  }

  stopGemini(id: string): Promise<TurnStopResponse | undefined> | undefined {
    if (this.#runners.get(id) === "gemini") return this.#gemini.stop(id);
  }

  async close(): Promise<void> {
    await Promise.all([this.#codex.close(), this.#gemini.close()]);
  }
}
