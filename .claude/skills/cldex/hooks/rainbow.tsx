import type { ClientModule, Color } from "claude-code";
import type { Speed } from "../types/index.d.ts";

const FRAME_MS = 80;
const SATURATION = 0.6;
type RainbowSpeed = Exclude<Speed, "normal">;

const Rainbow: ClientModule<RainbowSpeed, number> = (speed, surface) => {
  const { Text } = surface.elements;
  const seconds = surface.state ?? 0;
  if (surface.state === undefined) {
    const startedAt = Date.now();
    surface.setState(0);
    surface.every(FRAME_MS, () => surface.setState((Date.now() - startedAt) / 1000));
  }

  return (
    <Text weight="bold" wrap="clip" maxLines={1}>
      {rainbowLetters(speed, seconds).map(({ letter, color }) => (
        <Text color={color}>{letter}</Text>
      ))}
    </Text>
  );
};

export function rainbowLetters(
  speed: RainbowSpeed,
  seconds: number,
): { letter: string; color: Color }[] {
  const cyclesPerSecond = speed === "ultrafast" ? 3 : 0.6;
  return Array.from(speed, (letter, index) => ({
    letter,
    color: hueColor(seconds * cyclesPerSecond - index * 0.09),
  }));
}

function hueColor(hue: number): Color {
  const sector = (hue - Math.floor(hue)) * 6;
  const channel = (offset: number): string => {
    const phase = (offset + sector) % 6;
    const intensity = 1 - SATURATION * Math.max(0, Math.min(phase, 4 - phase, 1));

    return Math.floor(intensity * 255)
      .toString(16)
      .padStart(2, "0");
  };

  return `#${channel(5)}${channel(3)}${channel(1)}`;
}

export default Rainbow;
