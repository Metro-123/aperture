import type { Bounds } from '@shared/geometry'
import { boundsOf, shapeBounds } from '@shared/geometry'
import type { Camera, Peer, ShapeKind, ShapeRecord } from '@shared/types'
import { HANDLE_IDS, handlePoints, screenBounds } from './handles.ts'

export type DraftShape = { kind: ShapeKind; rect: Bounds }

export type RenderInput = {
  ctx: CanvasRenderingContext2D
  width: number
  height: number
  dpr: number
  camera: Camera
  shapes: ShapeRecord[]
  selected: Set<string>
  peers: Peer[]
  editingTextId: string | null
  hoverId: string | null
  marquee: Bounds | null
  draft: DraftShape | null
  resizing: boolean
}

const FONT_STACK =
  "Inter, 'Segoe UI Variable', 'Segoe UI', system-ui, -apple-system, BlinkMacSystemFont, sans-serif"
const SELECT_BLUE = '#5B9BFF'
const BG_TOP = '#0b0d11'
const BG_BOTTOM = '#0e1219'

function isPaintable(color: string): boolean {
  return color !== 'transparent' && color !== 'none' && color.length > 0
}

export function drawScene(input: RenderInput): void {
  const { ctx, width, height, dpr, camera } = input

  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  ctx.clearRect(0, 0, width, height)

  const gradient = ctx.createLinearGradient(0, 0, width * 0.6, height)
  gradient.addColorStop(0, BG_TOP)
  gradient.addColorStop(1, BG_BOTTOM)
  ctx.fillStyle = gradient
  ctx.fillRect(0, 0, width, height)

  drawGrid(ctx, width, height, camera)

  // Shapes are drawn under one world transform so fills, strokes and text all
  // zoom together.
  const view = {
    x: camera.x,
    y: camera.y,
    w: width / camera.scale,
    h: height / camera.scale,
  }
  ctx.save()
  ctx.translate(-camera.x * camera.scale, -camera.y * camera.scale)
  ctx.scale(camera.scale, camera.scale)
  for (const shape of input.shapes) {
    const bounds = shapeBounds(shape)
    if (
      bounds.x > view.x + view.w ||
      bounds.y > view.y + view.h ||
      bounds.x + bounds.w < view.x ||
      bounds.y + bounds.h < view.y
    ) {
      continue
    }
    drawShape(ctx, shape, input.editingTextId)
  }
  const hovered = input.hoverId ? input.shapes.find((shape) => shape.id === input.hoverId) : null
  if (hovered && !input.selected.has(hovered.id)) {
    drawHoverOutline(ctx, hovered, camera.scale)
  }
  ctx.restore()

  drawRemoteSelections(ctx, input)
  drawSelection(ctx, input)
  drawDraft(ctx, input)
  drawMarquee(ctx, input)
  drawCursors(ctx, input)
}

function drawGrid(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  camera: Camera,
): void {
  let step = 32
  while (step * camera.scale < 18) step *= 2
  while (step * camera.scale > 90) step /= 2
  const screenStep = step * camera.scale

  const startX = Math.ceil(camera.x / step) * step
  const startY = Math.ceil(camera.y / step) * step
  const endX = camera.x + width / camera.scale
  const endY = camera.y + height / camera.scale

  ctx.save()
  for (let wx = startX; wx <= endX; wx += step) {
    const sx = (wx - camera.x) * camera.scale
    for (let wy = startY; wy <= endY; wy += step) {
      const sy = (wy - camera.y) * camera.scale
      const major = Math.round(wx / step) % 5 === 0 && Math.round(wy / step) % 5 === 0
      ctx.beginPath()
      ctx.arc(sx, sy, major ? 1.5 : 1, 0, Math.PI * 2)
      ctx.fillStyle = major ? 'rgba(140, 156, 186, 0.30)' : 'rgba(120, 136, 166, 0.16)'
      ctx.fill()
    }
  }
  ctx.restore()
  void screenStep
}

function drawShape(
  ctx: CanvasRenderingContext2D,
  shape: ShapeRecord,
  editingTextId: string | null,
): void {
  const { x, y, w, h } = shape.props
  const nx = Math.min(x, x + w)
  const ny = Math.min(y, y + h)
  const nw = Math.abs(w)
  const nh = Math.abs(h)

  ctx.save()
  ctx.globalAlpha = Math.min(1, Math.max(0, shape.props.opacity))

  if (shape.kind === 'rect') {
    const radius = Math.min(Math.max(0, shape.props.radius), Math.min(nw, nh) / 2)
    ctx.beginPath()
    ctx.roundRect(nx, ny, nw, nh, radius)
    paint(ctx, shape)
  } else if (shape.kind === 'ellipse') {
    ctx.beginPath()
    ctx.ellipse(nx + nw / 2, ny + nh / 2, nw / 2, nh / 2, 0, 0, Math.PI * 2)
    paint(ctx, shape)
  } else if (shape.kind === 'text') {
    if (shape.id !== editingTextId && shape.props.text) {
      drawText(ctx, shape)
    }
  }

  ctx.restore()
}

function paint(ctx: CanvasRenderingContext2D, shape: ShapeRecord): void {
  if (isPaintable(shape.props.fill)) {
    ctx.fillStyle = shape.props.fill
    ctx.fill()
  }
  if (shape.props.strokeWidth > 0 && isPaintable(shape.props.stroke)) {
    ctx.lineWidth = shape.props.strokeWidth
    ctx.strokeStyle = shape.props.stroke
    ctx.stroke()
  }
}

function drawText(ctx: CanvasRenderingContext2D, shape: ShapeRecord): void {
  const { x, y, w, fontSize, fill } = shape.props
  const nx = Math.min(x, x + w)
  const ny = Math.min(y, y + shape.props.h)
  const maxWidth = Math.max(1, Math.abs(w) - 12)
  const lineHeight = fontSize * 1.32

  ctx.font = `600 ${fontSize}px ${FONT_STACK}`
  ctx.textBaseline = 'top'
  ctx.textAlign = 'left'
  ctx.fillStyle = fill

  const lines = layoutLines(ctx, shape.props.text, maxWidth, fontSize)
  for (let i = 0; i < lines.length; i++) {
    ctx.fillText(lines[i], nx + 6, ny + 6 + i * lineHeight)
  }
}

const textLayoutCache = new Map<string, string[]>()

function layoutLines(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number,
  fontSize: number,
): string[] {
  const key = `${fontSize}\u0000${maxWidth}\u0000${text}`
  const cached = textLayoutCache.get(key)
  if (cached) return cached
  const lines = wrapLines(ctx, text, maxWidth)
  if (textLayoutCache.size > 600) textLayoutCache.clear()
  textLayoutCache.set(key, lines)
  return lines
}

function wrapLines(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number,
): string[] {
  const out: string[] = []
  for (const paragraph of text.split('\n')) {
    if (paragraph === '') {
      out.push('')
      continue
    }
    const words = paragraph.split(' ')
    let line = ''
    for (const word of words) {
      const candidate = line ? `${line} ${word}` : word
      if (ctx.measureText(candidate).width <= maxWidth || line === '') {
        // A single word wider than the box still needs to be broken up.
        if (ctx.measureText(candidate).width > maxWidth && line === '') {
          let piece = ''
          for (const char of candidate) {
            if (ctx.measureText(piece + char).width > maxWidth && piece) {
              out.push(piece)
              piece = char
            } else {
              piece += char
            }
          }
          line = piece
        } else {
          line = candidate
        }
      } else {
        out.push(line)
        line = word
      }
    }
    out.push(line)
  }
  return out
}

function drawHoverOutline(
  ctx: CanvasRenderingContext2D,
  shape: ShapeRecord,
  scale: number,
): void {
  const b = shapeBounds(shape)
  ctx.save()
  ctx.strokeStyle = 'rgba(124, 156, 255, 0.55)'
  ctx.lineWidth = 1 / scale
  ctx.strokeRect(b.x, b.y, b.w, b.h)
  ctx.restore()
}

function drawSelection(ctx: CanvasRenderingContext2D, input: RenderInput): void {
  const selectedShapes = input.shapes.filter((shape) => input.selected.has(shape.id))
  if (selectedShapes.length === 0) return
  const bounds = boundsOf(selectedShapes)
  if (!bounds) return

  const sb = screenBounds(bounds, input.camera)
  if (sb.w < 0.5 || sb.h < 0.5) sb.w = Math.max(sb.w, 1)

  ctx.save()
  ctx.strokeStyle = SELECT_BLUE
  ctx.lineWidth = 1.4
  ctx.strokeRect(sb.x, sb.y, Math.max(sb.w, 1), Math.max(sb.h, 1))

  const single = selectedShapes.length === 1 && input.editingTextId === null
  if (single) {
    const points = handlePoints(sb)
    for (const id of HANDLE_IDS) {
      const point = points[id]
      ctx.beginPath()
      ctx.rect(point.x - 4, point.y - 4, 8, 8)
      ctx.fillStyle = '#F4F7FF'
      ctx.fill()
      ctx.strokeStyle = SELECT_BLUE
      ctx.lineWidth = 1.4
      ctx.stroke()
    }
  } else if (selectedShapes.length > 1) {
    const label = `${selectedShapes.length}`
    ctx.font = `600 11px ${FONT_STACK}`
    const width = ctx.measureText(label).width + 12
    ctx.fillStyle = SELECT_BLUE
    ctx.beginPath()
    ctx.roundRect(sb.x, sb.y - 22, width, 18, 5)
    ctx.fill()
    ctx.fillStyle = '#0B0D11'
    ctx.textBaseline = 'middle'
    ctx.fillText(label, sb.x + 6, sb.y - 12)
  }

  if (input.resizing) {
    const label = `${Math.round(bounds.w)} × ${Math.round(bounds.h)}`
    ctx.font = `600 11px ${FONT_STACK}`
    const textWidth = ctx.measureText(label).width
    const boxWidth = textWidth + 16
    const bx = sb.x + sb.w / 2 - boxWidth / 2
    const by = sb.y + sb.h + 10
    ctx.fillStyle = SELECT_BLUE
    ctx.beginPath()
    ctx.roundRect(bx, by, boxWidth, 20, 6)
    ctx.fill()
    ctx.fillStyle = '#08101F'
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    ctx.fillText(label, bx + boxWidth / 2, by + 10)
  }

  ctx.restore()
}

function drawRemoteSelections(ctx: CanvasRenderingContext2D, input: RenderInput): void {
  ctx.save()
  for (const peer of input.peers) {
    if (peer.selection.length === 0) continue
    const shapes = input.shapes.filter((shape) => peer.selection.includes(shape.id))
    if (shapes.length === 0) continue
    const bounds = boundsOf(shapes)
    if (!bounds) continue
    const sb = screenBounds(bounds, input.camera)
    ctx.strokeStyle = peer.color
    ctx.globalAlpha = 0.55
    ctx.lineWidth = 1.2
    ctx.setLineDash([5, 4])
    ctx.strokeRect(sb.x, sb.y, Math.max(sb.w, 1), Math.max(sb.h, 1))
  }
  ctx.restore()
}

function drawDraft(ctx: CanvasRenderingContext2D, input: RenderInput): void {
  if (!input.draft) return
  const sb = screenBounds(input.draft.rect, input.camera)
  ctx.save()
  ctx.globalAlpha = 0.9
  ctx.fillStyle = 'rgba(91, 155, 255, 0.14)'
  ctx.strokeStyle = SELECT_BLUE
  ctx.lineWidth = 1.2
  ctx.setLineDash([6, 4])
  if (input.draft.kind === 'ellipse') {
    ctx.beginPath()
    ctx.ellipse(sb.x + sb.w / 2, sb.y + sb.h / 2, Math.abs(sb.w / 2), Math.abs(sb.h / 2), 0, 0, Math.PI * 2)
    ctx.fill()
    ctx.stroke()
  } else {
    ctx.beginPath()
    ctx.roundRect(sb.x, sb.y, Math.max(sb.w, 1), Math.max(sb.h, 1), Math.min(10, Math.min(sb.w, sb.h) / 4))
    ctx.fill()
    ctx.stroke()
  }
  ctx.restore()
}

function drawMarquee(ctx: CanvasRenderingContext2D, input: RenderInput): void {
  if (!input.marquee) return
  const sb = screenBounds(input.marquee, input.camera)
  ctx.save()
  ctx.fillStyle = 'rgba(91, 155, 255, 0.08)'
  ctx.strokeStyle = 'rgba(91, 155, 255, 0.8)'
  ctx.lineWidth = 1
  ctx.fillRect(sb.x, sb.y, sb.w, sb.h)
  ctx.strokeRect(sb.x, sb.y, sb.w, sb.h)
  ctx.restore()
}

function drawCursors(ctx: CanvasRenderingContext2D, input: RenderInput): void {
  for (const peer of input.peers) {
    if (!peer.cursor) continue
    const sx = (peer.cursor.x - input.camera.x) * input.camera.scale
    const sy = (peer.cursor.y - input.camera.y) * input.camera.scale
    if (sx < -60 || sy < -60 || sx > input.width + 200 || sy > input.height + 60) continue

    ctx.save()
    ctx.translate(sx, sy)

    ctx.beginPath()
    ctx.moveTo(0, 0)
    ctx.lineTo(0, 17)
    ctx.lineTo(4.6, 12.6)
    ctx.lineTo(7.4, 19)
    ctx.lineTo(10.4, 17.4)
    ctx.lineTo(7.8, 11.4)
    ctx.lineTo(13.6, 10.8)
    ctx.closePath()
    ctx.fillStyle = peer.color
    ctx.strokeStyle = '#0A0C10'
    ctx.lineWidth = 1.4
    ctx.fill()
    ctx.stroke()

    const label = peer.name.length > 20 ? `${peer.name.slice(0, 19)}…` : peer.name
    ctx.font = `600 11px ${FONT_STACK}`
    const textWidth = ctx.measureText(label).width
    const boxWidth = textWidth + 14
    const boxHeight = 20
    const bx = 12
    const by = 20
    ctx.beginPath()
    ctx.roundRect(bx, by, boxWidth, boxHeight, 6)
    ctx.fillStyle = peer.color
    ctx.fill()
    ctx.fillStyle = contrastInk(peer.color)
    ctx.textBaseline = 'middle'
    ctx.textAlign = 'left'
    ctx.fillText(label, bx + 7, by + boxHeight / 2 + 0.5)
    ctx.restore()
  }
}

function contrastInk(color: string): string {
  const match = /^#([0-9a-f]{6})$/i.exec(color)
  if (!match) return '#0B0D11'
  const value = parseInt(match[1], 16)
  const r = (value >> 16) & 255
  const g = (value >> 8) & 255
  const b = value & 255
  const luminance = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255
  return luminance > 0.62 ? '#0B0D11' : '#FFFFFF'
}
