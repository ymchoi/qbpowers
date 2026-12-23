import type { EngineInterface, On } from "claude-code";
import type { CommentaryPage, CommentaryTurn, RelayRunner, TurnPollResponse } from "../relay/api";
import type { KeptWorker, RelayAddress } from "../types/index.d.ts";
import { errorText, readHistory } from "./relay-client";
import { RUNNER_NAMES } from "./routing";
import { workerRecord } from "./workers";

const PANE = "cldex-messages";

type Viewed = {
  worker: string;
  runner: RelayRunner;
  relay?: RelayAddress;
  firstDraw: boolean;
  turns: CommentaryTurn[];
  load?: { loaded?: true; error?: string };
  newestStoredTurn?: string;
  olderCursor?: string;
  older?: { pending: boolean; reveal: boolean; error?: string };
  live?: CommentaryTurn;
};

function clockText(time: number | null): string {
  if (time === null) return "시간 미기록";
  const date = new Date(time);
  return [date.getHours(), date.getMinutes(), date.getSeconds()]
    .map((part) => String(part).padStart(2, "0"))
    .join(":");
}

function withLive(history: CommentaryTurn[], live?: CommentaryTurn): CommentaryTurn[] {
  if (!live) return history;
  if (!history.some((turn) => turn.id === live.id)) return [...history, live];
  return history.map((turn) => {
    if (turn.id !== live.id) return turn;
    const messages = new Map(turn.messages.map((message) => [message.id, message]));
    for (const message of live.messages) messages.set(message.id, message);
    return { id: turn.id, messages: [...messages.values()] };
  });
}

function refreshCodexHistory(target: Viewed, { turns, nextCursor }: CommentaryPage): void {
  const ids = new Set(turns.map((turn) => turn.id));
  if (target.newestStoredTurn !== undefined && ids.has(target.newestStoredTurn)) {
    const start = target.turns.findIndex((turn) => ids.has(turn.id));
    const end = target.turns.findLastIndex((turn) => ids.has(turn.id));
    target.turns = [...target.turns.slice(0, start), ...turns, ...target.turns.slice(end + 1)];
  } else {
    target.turns = turns;
    target.olderCursor = nextCursor;
    target.older = undefined;
  }
  target.newestStoredTurn = turns.at(-1)?.id;
}

export function messageText(
  history: CommentaryTurn[],
  numbered: boolean,
  live?: CommentaryTurn,
): string {
  return withLive(history, live)
    .flatMap((turn, index) => {
      if (!turn.messages.length) return [];
      const messages = turn.messages.map(
        (message) => `${clockText(message.time)}  ${message.text}`,
      );
      return [numbered ? `── 턴 ${index + 1} ──` : "── 턴 ──", ...messages].join("\n\n");
    })
    .join("\n\n");
}

let viewed: Viewed | undefined;
let selected: string | undefined;
let dismissed: string | undefined;

export async function selectWorker(
  $: EngineInterface,
  id?: string,
): Promise<KeptWorker | null | undefined> {
  if (selected !== id) dismissed = undefined;
  selected = id;
  const worker = id ? (await $.state.get({ plugin: "cldex", key: "worker", id })).value : undefined;
  const runner = worker?.assignment.runner;
  if (selected !== id) return;
  if (!id || !worker || !runner || runner === "claude" || dismissed === id) {
    if (viewed) {
      viewed = undefined;
      await $.ui.close({ id: PANE });
    }
    return worker;
  }
  if (viewed?.worker === id) return worker;
  viewed = { worker: id, runner, firstDraw: true, turns: [] };
  const title = worker.title.replace(/[\p{Cc}\u2028\u2029]+/gu, " ").trim() || RUNNER_NAMES[runner];
  await $.ui.open({ id: PANE, title, closeOnEscape: true });
  $.ui.invalidate("ui.render");
  return worker;
}

function useGeminiRelay(target: Viewed, relay: RelayAddress | undefined): void {
  if (target.runner !== "gemini" || target.relay?.token === relay?.token) return;
  target.relay = relay;
  target.turns = [];
  target.load = undefined;
  target.live = undefined;
}

function loadOlder($: EngineInterface, target: Viewed, conversationId: string): void {
  const cursor = target.olderCursor;
  if (viewed !== target || cursor === undefined || target.older?.pending) return;
  const load: NonNullable<Viewed["older"]> = { pending: true, reveal: true };
  target.older = load;
  $.ui.invalidate("ui.render");
  $.clock.after(0, async () => {
    if (viewed !== target || target.older !== load) return;
    try {
      const page = await readHistory($, "codex", conversationId, undefined, cursor);
      if (viewed !== target || target.older !== load) return;
      const known = new Set(target.turns.map((turn) => turn.id));
      target.turns = [...page.turns.filter((turn) => !known.has(turn.id)), ...target.turns];
      target.olderCursor = page.nextCursor;
    } catch (error) {
      load.error = errorText(error);
      load.reveal = false;
    }
    load.pending = false;
    if (viewed === target && target.older === load) $.ui.invalidate("ui.render");
  });
}

export function registerMessages(on: On): void {
  on("ui.close", { id: PANE }, async (_, e, next) => {
    const result = await next(e);
    if (e.origin.kind === "person") {
      dismissed = selected;
      viewed = undefined;
    }
    return result;
  });

  on("ui.scroll", { component: "Pane", requestId: PANE }, async ($, e, next) => {
    const target = viewed;
    const result = await next(e);
    if (
      !result.deny &&
      e.origin.kind === "person" &&
      e.by > 0 &&
      e.offset >= e.contentRows - e.bodyRows
    ) {
      await $.ui.scroll({ in: PANE, to: "end" });
    }
    if (!result.deny && e.origin.kind === "person" && e.by > 0 && target?.older)
      target.older.reveal = false;
    return result;
  });

  on("ui.render", { component: "Pane", surface: "terminal", requestId: PANE }, async ($, e) => {
    const { Box, Button, Text } = $.ui.resolve(e);
    const target = viewed;
    if (!target || target.worker !== e.props.view.agentId) return <Text>{""}</Text>;
    const { value: kept } = await $.state.get({
      plugin: "cldex",
      key: "worker",
      id: target.worker,
    });
    const relay =
      target.runner === "gemini"
        ? (await $.state.get({ plugin: "cldex", key: "relay" })).value
        : undefined;
    if (viewed !== target) return <Text>{""}</Text>;
    useGeminiRelay(target, relay && relay !== "launching" ? relay : undefined);
    const conversationId = kept && workerRecord(kept).conversationId;
    if (target.firstDraw) {
      target.firstDraw = false;
      await $.ui.scroll({ in: PANE, to: "end" });
    }
    if (conversationId && !target.load && (target.runner === "codex" || target.relay)) {
      const load: NonNullable<Viewed["load"]> = {};
      target.load = load;
      $.clock.after(0, async () => {
        if (viewed !== target || target.load !== load) return;
        const attempt = target.live?.id;
        try {
          const page = await readHistory($, target.runner, conversationId, target.relay);
          if (viewed !== target || target.load !== load) return;
          if (target.runner === "codex") refreshCodexHistory(target, page);
          else target.turns = page.turns;
          load.loaded = true;
          if (
            target.live &&
            target.live.id !== attempt &&
            !page.turns.some((turn) => turn.id === target.live?.id)
          ) {
            target.load = undefined;
          }
        } catch (error) {
          load.error = `${errorText(error)}\n워커를 다시 선택하면 기록을 다시 읽습니다.`;
        }
        if (viewed === target) $.ui.invalidate("ui.render");
      });
    }
    const older = target.older;
    if (older?.reveal && !older.pending) {
      $.clock.after(0, async () => {
        if (viewed !== target || target.older !== older || !older.reveal) return;
        older.reveal = false;
        await $.ui.scroll({ in: PANE, to: "start" });
      });
    }
    const content = messageText(target.turns, target.runner === "gemini", target.live);
    const text = [target.load?.error, content].filter(Boolean).join("\n");
    return (
      <Box flexDirection="column">
        {conversationId &&
          target.olderCursor !== undefined &&
          (older?.pending ? (
            <Text>이전 기록을 읽는 중</Text>
          ) : (
            <Button
              key="older-history"
              label="이전 기록 읽기"
              onPress={() => loadOlder($, target, conversationId)}
            />
          ))}
        {older?.error && <Text wrap="wrap">{older.error}</Text>}
        <Text wrap="wrap">
          {text ||
            (target.load?.loaded && target.olderCursor !== undefined
              ? "이 페이지에 중간 메시지가 없습니다."
              : `${RUNNER_NAMES[target.runner]} 메시지를 기다리는 중`)}
        </Text>
      </Box>
    );
  });
}

export function updateMessages(
  $: EngineInterface,
  id: string,
  relay: RelayAddress,
  result: TurnPollResponse,
): void {
  if (!viewed || viewed.worker !== id) return;
  useGeminiRelay(viewed, relay);
  const live = result.commentary;
  if (
    live &&
    (viewed.live?.id !== live.id || viewed.live.messages.length !== live.messages.length)
  ) {
    if (live.id !== viewed.live?.id) {
      if (viewed.load?.loaded && !viewed.turns.some((turn) => turn.id === live.id))
        viewed.load = undefined;
      viewed.turns = withLive(viewed.turns, viewed.live);
    }
    viewed.live = live;
    $.ui.invalidate("ui.render");
  }
  if (result.state === "done") refreshMessages($, id);
}

export function refreshMessages($: EngineInterface, id: string): void {
  if (!viewed || viewed.worker !== id) return;
  viewed.turns = withLive(viewed.turns, viewed.live);
  viewed.live = undefined;
  viewed.load = undefined;
  $.ui.invalidate("ui.render");
}
