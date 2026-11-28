import type { Bounds } from '@shared/geometry'
import type { Camera, Point } from '@shared/types'

export type HandleId = 'nw' | 'n' | 'ne' | 'e' | 'se' | 's' | 'sw' | 'w'

export const HANDLE_IDS: HandleId[] = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w']

export type ScreenBounds = { x: number; y: number; w: number; h: number }

export function screenBounds(bounds: Bounds, camera: Camera): ScreenBounds {
  return {
    x: (bounds.x - camera.x) * camera.scale,
    y: (bounds.y - camera.y) * camera.scale,
    w: bounds.w * camera.scale,
    h: bounds.h * camera.scale,
  }
}

export function handlePoints(bounds: ScreenBounds): Record<HandleId, Point> {
  const { x, y, w, h } = bounds
  const midX = x + w / 2
  const midY = y + h / 2
  return {
    nw: { x, y },
    n: { x: midX, y },
    ne: { x: x + w, y },
    e: { x: x + w, y: midY },
    se: { x: x + w, y: y + h },
    s: { x: midX, y: y + h },
    sw: { x, y: y + h },
    w: { x, y: midY },
  }
}

export function handleCursor(id: HandleId): string {
  switch (id) {
    case 'nw':
    case 'se':
      return 'nwse-resize'
    case 'ne':
    case 'sw':
      return 'nesw-resize'
    case 'n':
    case 's':
      return 'ns-resize'
    case 'e':
    case 'w':
      return 'ew-resize'
  }
}
