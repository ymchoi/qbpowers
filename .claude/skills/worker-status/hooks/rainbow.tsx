import type { ClientModule, Color } from 'claude-code'

const FRAME_MS = 80
const SATURATION = 0.6

const Rainbow: ClientModule<string, number> = (tier, surface) => {
  const { Text } = surface.elements
  const seconds = surface.state ?? 0
  const cyclesPerSecond = tier === 'ultrafast' ? 3 : 0.6
  if (surface.state === undefined) {
    const startedAt = Date.now()
    surface.setState(0)
    surface.every(FRAME_MS, () => surface.setState((Date.now() - startedAt) / 1000))
  }

  return (
    <Text weight="bold" wrap="clip" maxLines={1}>
      {Array.from(tier, (letter, index) => (
        <Text color={hueColor(seconds * cyclesPerSecond - index * 0.09)}>{letter}</Text>
      ))}
    </Text>
  )
}

function hueColor(hue: number): Color {
  const sector = (hue - Math.floor(hue)) * 6
  const channel = (offset: number): string => {
    const phase = (offset + sector) % 6
    const intensity = 1 - SATURATION * Math.max(0, Math.min(phase, 4 - phase, 1))

    return Math.floor(intensity * 255).toString(16).padStart(2, '0')
  }

  return `#${channel(5)}${channel(3)}${channel(1)}`
}

export default Rainbow
