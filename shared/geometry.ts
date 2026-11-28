import type { Point, ShapeRecord } from './types.ts'

export type Bounds = { x: number; y: number; w: number; h: number }

export function normalizeRect(a: Point, b: Point): Bounds {
  const x = Math.min(a.x, b.x)
  const y = Math.min(a.y, b.y)
  return { x, y, w: Math.abs(a.x - b.x), h: Math.abs(a.y - b.y) }
}

export function shapeBounds(shape: ShapeRecord): Bounds {
  const { x, y, w, h } = shape.props
  return { x: Math.min(x, x + w), y: Math.min(y, y + h), w: Math.abs(w), h: Math.abs(h) }
}

export function unionBounds(a: Bounds, b: Bounds): Bounds {
  const x = Math.min(a.x, b.x)
  const y = Math.min(a.y, b.y)
  const right = Math.max(a.x + a.w, b.x + b.w)
  const bottom = Math.max(a.y + a.h, b.y + b.h)
  return { x, y, w: right - x, h: bottom - y }
}

export function boundsOf(shapes: ShapeRecord[]): Bounds | null {
  if (shapes.length === 0) return null
  let out = shapeBounds(shapes[0])
  for (let i = 1; i < shapes.length; i++) out = unionBounds(out, shapeBounds(shapes[i]))
  return out
}

export function boundsIntersect(a: Bounds, b: Bounds): boolean {
  return a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y
}

export function pointInBounds(p: Point, b: Bounds, pad = 0): boolean {
  return p.x >= b.x - pad && p.x <= b.x + b.w + pad && p.y >= b.y - pad && p.y <= b.y + b.h + pad
}

export function pointInShape(shape: ShapeRecord, p: Point, pad = 0): boolean {
  const b = shapeBounds(shape)
  if (!pointInBounds(p, b, pad)) return false

  if (shape.kind === 'ellipse') {
    const rx = b.w / 2 + pad
    const ry = b.h / 2 + pad
    if (rx <= 0 || ry <= 0) return false
    const nx = (p.x - (b.x + b.w / 2)) / rx
    const ny = (p.y - (b.y + b.h / 2)) / ry
    return nx * nx + ny * ny <= 1
  }

  return true
}

/** True when a shape's bounds are fully inside the marquee. */
export function boundsContained(inner: Bounds, outer: Bounds): boolean {
  return (
    inner.x >= outer.x &&
    inner.y >= outer.y &&
    inner.x + inner.w <= outer.x + outer.w &&
    inner.y + inner.h <= outer.y + outer.h
  )
}

export function expandBounds(b: Bounds, pad: number): Bounds {
  return { x: b.x - pad, y: b.y - pad, w: b.w + pad * 2, h: b.h + pad * 2 }
}

export function rectCenter(b: Bounds): Point {
  return { x: b.x + b.w / 2, y: b.y + b.h / 2 }
}

export function distance(a: Point, b: Point): number {
  return Math.hypot(a.x - b.x, a.y - b.y)
}

export function clamp(v: number, min: number, max: number): number {
  return v < min ? min : v > max ? max : v
}
