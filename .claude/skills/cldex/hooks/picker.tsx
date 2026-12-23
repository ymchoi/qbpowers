import type { Elements, RenderElement, UiPressArgument } from "claude-code";
import type {
  HostCapabilities,
  Kind,
  PickerRow,
  PickerState,
  Runner,
  Runners,
  Selection,
} from "../types/index.d.ts";
import { EFFORT_COLORS, KIND_COLORS, MODEL_COLORS, RUNNER_COLORS } from "./appearance";
import { rainbowLetters } from "./rainbow";
import {
  availableHeaderRunners,
  KIND_IDS,
  LEVELS,
  normalizeComputerUse,
  preset,
  routePreview,
  RUNNERS,
  usableRunners,
} from "./routing";
import { hasAnyCodex, headerValue, MODES, SPEEDS } from "./settings";

export const PICKER_COLUMNS = 53;
export const PICKER_ROWS = 20;

const RUNNER_COLUMN_WIDTH = 13;

const CARET_COLOR = "#d77758";
const SAVED_COLOR = "#b5cd9e";
const CHIP_FG = "#111111";
const DIM_CHIP_BG = "#6f6f6f";
// #2c2c2c quantizes to 48;5;235 in 256-color, matching the fullscreen dock pane background.
const KIND_CHIP_BG = "#3a3a3a";
const DEFAULT_EFFORT_COLOR = "#d0d0d0";
const RULE_COLOR = "#4f4a45";
const HEADER_ROWS: readonly PickerRow[] = ["mode", "speed", "level", "mix", "runner"];

type PickerLayout = {
  hasMix: boolean;
  parts: string[];
  footer1: string;
  showGap1: boolean;
  showRule: boolean;
  showGap2: boolean;
};

export function isPickerRow(value: unknown): value is PickerRow {
  return (
    typeof value === "string" &&
    (HEADER_ROWS.some((row) => row === value) || KIND_IDS.some((kind) => kind === value))
  );
}

function mixValues(state: Pick<PickerState, "slot" | "custom">): ("saved" | "custom")[] {
  const values: ("saved" | "custom")[] = [];
  if (state.slot) values.push("saved");
  if (state.custom) values.push("custom");
  return values;
}

export function hasMix(state: Pick<PickerState, "slot" | "custom">): boolean {
  return mixValues(state).length > 0;
}

export function createPickerState(
  session: Selection,
  slot: Runners | null,
  capabilities: HostCapabilities,
): PickerState {
  const draft: Selection = {
    ...session,
    mode: "on",
    runners: { ...session.runners },
  };
  const hv = headerValue(draft.runners, slot, capabilities);
  return {
    session: { ...session, runners: { ...session.runners } },
    draft,
    slot: slot ? { ...slot } : null,
    custom: hv === "custom" ? { ...draft.runners } : null,
    focus: "runner",
    capabilities,
  };
}

function stepIndex(length: number, index: number, delta: -1 | 1): number {
  return Math.max(0, Math.min(length - 1, index + delta));
}

export function stepPickerValue(
  state: PickerState,
  delta: -1 | 1,
): { next: PickerState; changed: boolean } {
  const { focus, draft, slot, custom, capabilities } = state;
  if (focus === null) return { next: state, changed: false };
  if (focus === "mode") {
    const idx = MODES.indexOf(draft.mode);
    const nextIdx = stepIndex(MODES.length, idx, delta);
    if (nextIdx === idx) return { next: state, changed: false };
    return { next: { ...state, draft: { ...draft, mode: MODES[nextIdx]! } }, changed: true };
  }
  if (focus === "speed") {
    const idx = SPEEDS.indexOf(draft.speed);
    const nextIdx = stepIndex(SPEEDS.length, idx, delta);
    if (nextIdx === idx) return { next: state, changed: false };
    return {
      next: { ...state, draft: { ...draft, mode: "on", speed: SPEEDS[nextIdx]! } },
      changed: true,
    };
  }
  if (focus === "level") {
    const idx = LEVELS.indexOf(draft.level);
    const nextIdx = stepIndex(LEVELS.length, idx, delta);
    if (nextIdx === idx) return { next: state, changed: false };
    return {
      next: { ...state, draft: { ...draft, mode: "on", level: LEVELS[nextIdx]! } },
      changed: true,
    };
  }
  if (focus === "runner") {
    const choices = availableHeaderRunners(capabilities);
    const hv = headerValue(draft.runners, slot, capabilities);
    const idx = choices.indexOf(hv as Runner);
    let picked: Runner;
    if (idx !== -1) {
      const nextIdx = stepIndex(choices.length, idx, delta);
      if (nextIdx === idx) return { next: state, changed: false };
      picked = choices[nextIdx]!;
    } else {
      picked = delta > 0 ? choices[0]! : choices[choices.length - 1]!;
    }
    return {
      next: { ...state, draft: { ...draft, mode: "on", runners: preset(picked, capabilities) } },
      changed: true,
    };
  }
  if (focus === "mix") {
    const values = mixValues(state);
    if (values.length === 0) return { next: state, changed: false };
    const hv = headerValue(draft.runners, slot, capabilities);
    const idx = hv === "saved" || hv === "custom" ? values.indexOf(hv) : -1;
    let picked: "saved" | "custom";
    if (idx !== -1) {
      const nextIdx = stepIndex(values.length, idx, delta);
      if (nextIdx === idx) return { next: state, changed: false };
      picked = values[nextIdx]!;
    } else {
      picked = delta > 0 ? values[0]! : values[values.length - 1]!;
    }
    const source = picked === "saved" ? slot! : custom!;
    return {
      next: {
        ...state,
        draft: { ...draft, mode: "on", runners: normalizeComputerUse(source, capabilities) },
      },
      changed: true,
    };
  }
  const allowed = usableRunners(focus, capabilities);
  const idx = allowed.indexOf(draft.runners[focus]);
  let picked: Runner;
  if (idx !== -1) {
    const nextIdx = stepIndex(allowed.length, idx, delta);
    if (nextIdx === idx) return { next: state, changed: false };
    picked = allowed[nextIdx]!;
  } else {
    picked = delta > 0 ? allowed[0]! : allowed[allowed.length - 1]!;
  }
  const runners: Runners = { ...draft.runners, [focus]: picked };
  const hv = headerValue(runners, slot, capabilities);
  return {
    next: {
      ...state,
      draft: { ...draft, mode: "on", runners },
      custom: hv === "custom" ? { ...runners } : custom,
    },
    changed: true,
  };
}

export function savePickerMix(state: PickerState): { next: PickerState; saved: Runners | null } {
  if (headerValue(state.draft.runners, state.slot, state.capabilities) !== "custom") {
    return { next: state, saved: null };
  }
  const saved = { ...state.draft.runners };
  return {
    next: { ...state, slot: saved, custom: null },
    saved,
  };
}

function diffParts(
  state: Pick<PickerState, "session" | "draft" | "slot" | "capabilities">,
): string[] {
  const { session, draft, slot, capabilities } = state;
  const parts: string[] = [];
  if (draft.mode !== session.mode) {
    parts.push(`cldex → ${draft.mode}`);
    if (draft.mode !== "on") return parts;
  }
  if (draft.level !== session.level) parts.push(`level → ${draft.level}`);
  if (draft.speed !== session.speed) parts.push(`speed → ${draft.speed}`);
  const changedKinds = KIND_IDS.filter((kind) => draft.runners[kind] !== session.runners[kind]);
  if (changedKinds.length > 0) {
    const hv = headerValue(draft.runners, slot, capabilities);
    if (hv === "codex" || hv === "claude" || hv === "gemini") {
      parts.push(`전체 → ${hv}`);
    } else if (hv === "saved") {
      parts.push("조합 → saved");
    } else {
      const first = changedKinds[0]!;
      const head = `${first} → ${draft.runners[first]}`;
      parts.push(changedKinds.length > 1 ? `${head} 외 ${changedKinds.length - 1}개` : head);
    }
  }
  return parts;
}

function displayCells(text: string): number {
  return text.length + (text.match(/[가-힣]/g)?.length ?? 0);
}

function wrappedLineCount(text: string, maxWidth: number): number {
  const widthLimit = Math.max(1, maxWidth);
  const words = text.split(" ");
  let lines = 1;
  let used = 0;
  for (const word of words) {
    const width = displayCells(word);
    if (used > 0 && used + 1 + width > widthLimit) {
      lines++;
      used = width;
    } else {
      used = used > 0 ? used + 1 + width : width;
    }
    while (used > widthLimit) {
      lines++;
      used -= widthLimit;
    }
  }
  return lines;
}

function pickerLayout(state: PickerState, bodyColumns: number, bodyRows: number): PickerLayout {
  const hv = headerValue(state.draft.runners, state.slot, state.capabilities);
  const isCustom = hv === "custom";
  const showMix = hasMix(state);
  const parts = diffParts(state);
  const footer1 = `  ↑↓ 줄 · ←→ 값 · ${isCustom ? "s 저장 · " : ""}Enter 적용 · Esc 취소`;
  const footer2 = parts.length === 0 ? "바뀐 것 없음" : `적용하면: ${parts.join(" · ")}`;
  const footer2Rows = wrappedLineCount(footer2, bodyColumns - 2);
  const contentRows = 3 + (showMix ? 1 : 0) + 1 + KIND_IDS.length + 1 + footer2Rows;
  const drop = Math.max(0, contentRows + 3 - bodyRows);
  return {
    hasMix: showMix,
    parts,
    footer1,
    showGap1: drop < 1,
    showGap2: drop < 2,
    showRule: drop < 3,
  };
}

export function renderPicker(
  elements: Pick<Elements["terminal"], "Box" | "Button" | "Text">,
  state: PickerState,
  bodyColumns: number,
  bodyRows: number,
  onPress: (arg: UiPressArgument) => void | Promise<unknown>,
): RenderElement {
  const { Box, Button, Text } = elements;
  const { draft, slot, capabilities, focus } = state;
  const layout = pickerLayout(state, bodyColumns, bodyRows);
  const hv = headerValue(draft.runners, slot, capabilities);
  const mVals = mixValues(state);
  const modeNotOn = draft.mode !== "on";
  const noCodex = !hasAnyCodex(draft.runners, capabilities);

  const rowButton = (key: PickerRow, dimRow: boolean, children: (RenderElement | string)[]) => {
    const isFocused = focus === key;
    return (
      <Button
        key={key}
        label={key}
        plain
        autoFocus={key === "runner" ? true : undefined}
        dimColor={dimRow || undefined}
        onPress={onPress}
      >
        <Text wrap="clip" maxLines={1}>
          {isFocused ? (
            <Text color={dimRow ? undefined : CARET_COLOR} dimColor={dimRow || undefined}>
              {"▸ "}
            </Text>
          ) : (
            "  "
          )}
          {children}
        </Text>
      </Button>
    );
  };

  const radioRow = <T extends string>(
    key: PickerRow,
    label: string,
    values: readonly T[],
    selectedValue: string,
    dimRow: boolean,
    rainbow: boolean,
  ) => {
    const isFocused = focus === key;
    const children: (RenderElement | string)[] = [
      <Text dimColor={dimRow || undefined} weight={isFocused && !dimRow ? "bold" : undefined}>
        {label.padEnd(12)}
      </Text>,
    ];
    values.forEach((value, idx) => {
      const selected = value === selectedValue;
      if (selected) {
        const rainbowSpeed =
          !rainbow || dimRow
            ? null
            : value === "fast"
              ? "fast"
              : value === "ultrafast"
                ? "ultrafast"
                : null;
        if (rainbowSpeed) {
          children.push(" ");
          for (const { letter, color } of rainbowLetters(rainbowSpeed, 0)) {
            children.push(
              <Text color={color} weight="bold">
                {letter}
              </Text>,
            );
          }
          children.push(" ");
        } else {
          children.push(
            <Text
              color={CHIP_FG}
              backgroundColor={dimRow ? DIM_CHIP_BG : SAVED_COLOR}
              weight="bold"
            >
              {` ${value} `}
            </Text>,
          );
        }
      } else {
        children.push(<Text dimColor>{` ${value} `}</Text>);
      }
      if (idx < values.length - 1) children.push(" ");
    });
    return rowButton(key, dimRow, children);
  };

  const runnerChildren: (RenderElement | string)[] = [
    <Text
      dimColor={modeNotOn || undefined}
      weight={focus === "runner" && !modeNotOn ? "bold" : undefined}
    >
      {"runner".padEnd(12)}
    </Text>,
  ];
  RUNNERS.forEach((runner, idx) => {
    const isLast = idx === RUNNERS.length - 1;
    if (runner === "gemini" && !capabilities.gemini) {
      runnerChildren.push(<Text dimColor>{" –"}</Text>);
      return;
    }
    const selected = hv === runner;
    const chipText = ` ${runner} `;
    const trail = isLast ? "" : " ".repeat(Math.max(0, RUNNER_COLUMN_WIDTH - chipText.length));
    if (selected) {
      runnerChildren.push(
        <Text
          color={CHIP_FG}
          backgroundColor={modeNotOn ? DIM_CHIP_BG : RUNNER_COLORS[runner]}
          weight="bold"
        >
          {chipText}
        </Text>,
      );
      if (trail) runnerChildren.push(<Text dimColor>{trail}</Text>);
    } else {
      runnerChildren.push(<Text dimColor>{chipText + trail}</Text>);
    }
  });

  const kindRows = KIND_IDS.map((kind: Kind) => {
    const isFocused = focus === kind;
    const children: (RenderElement | string)[] = [
      <Text
        color={modeNotOn ? undefined : KIND_COLORS[kind]}
        dimColor={modeNotOn || undefined}
        weight={isFocused && !modeNotOn ? "bold" : undefined}
      >
        {kind.padEnd(13)}
      </Text>,
    ];
    RUNNERS.forEach((runner, idx) => {
      const isLast = idx === RUNNERS.length - 1;
      const route = routePreview(kind, runner, draft.level, capabilities, draft.runners);
      if (!route) {
        children.push(<Text dimColor>{isLast ? "–" : "–".padEnd(RUNNER_COLUMN_WIDTH)}</Text>);
        return;
      }
      const [model, effort] = route;
      const effortText = effort === "medium" ? "med" : effort;
      const text = `${model} ${effortText}`;
      const pad = isLast ? "" : " ".repeat(Math.max(0, RUNNER_COLUMN_WIDTH - text.length));
      if (draft.runners[kind] === runner) {
        if (modeNotOn) {
          children.push(<Text dimColor>{text + pad}</Text>);
        } else {
          // Each span carries backgroundColor because Ink resets styles between sibling Text nodes.
          children.push(
            <Text color={MODEL_COLORS.get(model)} backgroundColor={KIND_CHIP_BG} weight="bold">
              {model}
            </Text>,
            <Text backgroundColor={KIND_CHIP_BG}> </Text>,
            <Text
              color={EFFORT_COLORS[effort] ?? DEFAULT_EFFORT_COLOR}
              backgroundColor={KIND_CHIP_BG}
              weight="bold"
            >
              {effortText}
            </Text>,
          );
          if (pad) children.push(<Text dimColor>{pad}</Text>);
        }
      } else {
        children.push(<Text dimColor>{text + pad}</Text>);
      }
    });
    return rowButton(kind, modeNotOn, children);
  });

  return (
    <Box flexDirection="column" mono>
      {radioRow("mode", "cldex", MODES, draft.mode, false, false)}
      {radioRow("speed", "codex speed", SPEEDS, draft.speed, modeNotOn || noCodex, true)}
      {radioRow("level", "level", LEVELS, draft.level, modeNotOn, false)}
      {layout.showGap1 && <Box height={1} />}
      {layout.hasMix && radioRow("mix", "mix", mVals, hv, modeNotOn, false)}
      {rowButton("runner", modeNotOn, runnerChildren)}
      {layout.showRule && (
        <Text color={RULE_COLOR} dimColor={modeNotOn || undefined} wrap="clip" maxLines={1}>
          {"  " + "─".repeat(PICKER_COLUMNS - 2)}
        </Text>
      )}
      {kindRows}
      {layout.showGap2 && <Box height={1} />}
      <Text dimColor wrap="clip" maxLines={1}>
        {layout.footer1}
      </Text>
      <Box flexDirection="row">
        <Box width={2} flexShrink={0}>
          <Text>{"  "}</Text>
        </Box>
        <Box flexShrink={1} minWidth={0}>
          <Text wrap="wrap">
            {layout.parts.length === 0 ? (
              <Text dimColor>바뀐 것 없음</Text>
            ) : (
              [<Text dimColor>{"적용하면: "}</Text>, layout.parts.join(" · ")]
            )}
          </Text>
        </Box>
      </Box>
    </Box>
  );
}
