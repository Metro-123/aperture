import { useCallback, useEffect, useRef, useState } from 'react'
import type { CSSProperties, PointerEvent as ReactPointerEvent } from 'react'
import { liveShapes } from '@shared/crdt'
import {
  boundsIntersect,
  distance,
  normalizeRect,
  pointInShape,
  shapeBounds,
} from '@shared/geometry'
import type { Bounds } from '@shared/geometry'
import type { Camera, Point, ShapeKind, ShapeProps, ShapeRecord } from '@shared/types'
import { store, useAppState } from '../store/store.ts'
import { drawScene } from './renderer.ts'
import { HANDLE_IDS, handleCursor, handlePoints, screenBounds } from './handles.ts'
import type { HandleId } from './handles.ts'

type Interaction =
  | { mode: 'idle' }
  | { mode: 'pan'; last: Point }
  | { mode: 'marquee'; startWorld: Point; currentWorld: Point; base: string[] }
  | {
      mode: 'move'
      startWorld: Point
      ids: string[]
      before: Map<string, Partial<ShapeProps>>
      moved: boolean
    }
  | {
      mode: 'resize'
      handle: HandleId
      shapeId: string
      startWorld: Point
      startBounds: Bounds
      before: Partial<ShapeProps>
      moved: boolean
    }
  | { mode: 'draw'; kind: ShapeKind; startWorld: Point; currentWorld: Point }

const DEFAULT_SIZE: Record<ShapeKind, { w: number; h: number }> = {
  rect: { w: 180, h: 120 },
  ellipse: { w: 160, h: 160 },
  text: { w: 260, h: 48 },
}

function toWorld(point: Point, camera: Camera): Point {
  return { x: point.x / camera.scale + camera.x, y: point.y / camera.scale + camera.y }
}

function topmostAt(world: Point): ShapeRecord | null {
  const app = store.get()
  const shapes = liveShapes(app.state)
  const pad = 6 / app.camera.scale
  for (let i = shapes.length - 1; i >= 0; i--) {
    if (pointInShape(shapes[i], world, pad)) return shapes[i]
  }
  return null
}

function handleAt(screen: Point): { handle: HandleId; shape: ShapeRecord } | null {
  const app = store.get()
  if (app.selected.length !== 1) return null
  const shape = app.state.shapes[app.selected[0]]
  if (!shape || shape.deleted) return null
  const sb = screenBounds(shapeBounds(shape), app.camera)
  const points = handlePoints(sb)
  for (const handle of HANDLE_IDS) {
    if (distance(screen, points[handle]) <= 8) return { handle, shape }
  }
  return null
}

function resizeBounds(
  start: Bounds,
  handle: HandleId,
  dx: number,
  dy: number,
  keepAspect: boolean,
): Bounds {
  let left = start.x
  let top = start.y
  let right = start.x + start.w
  let bottom = start.y + start.h

  if (handle.includes('w')) left += dx
  if (handle.includes('e')) right += dx
  if (handle.includes('n')) top += dy
  if (handle.includes('s')) bottom += dy

  const min = 4
  if (right - left < min) {
    if (handle.includes('w')) left = right - min
    else right = left + min
  }
  if (bottom - top < min) {
    if (handle.includes('n')) top = bottom - min
    else bottom = top + min
  }

  const corner = handle === 'nw' || handle === 'ne' || handle === 'se' || handle === 'sw'
  if (keepAspect && corner && start.w > 0 && start.h > 0) {
    const aspect = start.w / start.h
    let width = right - left
    let height = bottom - top
    if (Math.abs(width) / Math.abs(height) > aspect) height = Math.abs(width) / aspect
    else width = Math.abs(height) * aspect
    if (handle.includes('w')) left = right - width
    else right = left + width
    if (handle.includes('n')) top = bottom - height
    else bottom = top + height
  }

  return { x: left, y: top, w: right - left, h: bottom - top }
}

export function CanvasStage(): React.JSX.Element {
  const app = useAppState()
  const containerRef = useRef<HTMLDivElement | null>(null)
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const editorRef = useRef<HTMLTextAreaElement | null>(null)
  const interactionRef = useRef<Interaction>({ mode: 'idle' })
  const rafRef = useRef(0)
  const [hoverId, setHoverId] = useState<string | null>(null)
  const [cursor, setCursor] = useState('default')

  const screenOf = useCallback((clientX: number, clientY: number): Point => {
    const canvas = canvasRef.current
    if (!canvas) return { x: 0, y: 0 }
    const rect = canvas.getBoundingClientRect()
    return { x: clientX - rect.left, y: clientY - rect.top }
  }, [])

  const drawRef = useRef<() => void>(() => {})
  drawRef.current = () => {
    const canvas = canvasRef.current
    if (!canvas) return
    const ctx = canvas.getContext('2d')
    if (!ctx) return

    const cssWidth = canvas.clientWidth
    const cssHeight = canvas.clientHeight
    const dpr = Math.min(window.devicePixelRatio || 1, 2.5)
    const pixelWidth = Math.max(1, Math.round(cssWidth * dpr))
    const pixelHeight = Math.max(1, Math.round(cssHeight * dpr))
    if (canvas.width !== pixelWidth || canvas.height !== pixelHeight) {
      canvas.width = pixelWidth
      canvas.height = pixelHeight
    }

    const current = store.get()
    const interaction = interactionRef.current
    const marquee =
      interaction.mode === 'marquee'
        ? normalizeRect(interaction.startWorld, interaction.currentWorld)
        : null
    const draft =
      interaction.mode === 'draw'
        ? { kind: interaction.kind, rect: normalizeRect(interaction.startWorld, interaction.currentWorld) }
        : null

    const shapes = liveShapes(current.state)
    drawScene({
      ctx,
      width: cssWidth,
      height: cssHeight,
      dpr,
      camera: current.camera,
      shapes,
      selected: new Set(current.selected),
      peers: Object.values(current.peers),
      editingTextId: current.editingTextId,
      hoverId,
      marquee,
      draft,
      resizing: interaction.mode === 'resize',
    })
  }

  const requestRender = useCallback(() => {
    if (rafRef.current) return
    rafRef.current = window.requestAnimationFrame(() => {
      rafRef.current = 0
      drawRef.current()
    })
  }, [])

  useEffect(() => {
    const unsubscribe = store.subscribe(requestRender)
    requestRender()
    return unsubscribe
  }, [requestRender])

  useEffect(() => {
    const container = containerRef.current
    if (!container) return
    const observer = new ResizeObserver((entries) => {
      const entry = entries[0]
      if (!entry) return
      const { width, height } = entry.contentRect
      store.setViewport(Math.round(width), Math.round(height))
      requestRender()
    })
    observer.observe(container)
    return () => observer.disconnect()
  }, [requestRender])

  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const onWheel = (event: WheelEvent) => {
      event.preventDefault()
      const screen = screenOf(event.clientX, event.clientY)
      if (event.ctrlKey || event.metaKey) {
        const factor = Math.exp(-event.deltaY * 0.0016)
        store.zoomAt(screen, factor)
      } else {
        const dx = event.shiftKey ? event.deltaY || event.deltaX : event.deltaX
        const dy = event.shiftKey ? 0 : event.deltaY
        store.panBy(-dx, -dy)
      }
    }
    canvas.addEventListener('wheel', onWheel, { passive: false })
    return () => canvas.removeEventListener('wheel', onWheel)
  }, [screenOf])

  useEffect(() => {
    const editable = (target: EventTarget | null): boolean => {
      if (!(target instanceof HTMLElement)) return false
      return (
        target.tagName === 'INPUT' ||
        target.tagName === 'TEXTAREA' ||
        target.tagName === 'SELECT' ||
        target.isContentEditable
      )
    }

    const onKeyDown = (event: KeyboardEvent) => {
      if (editable(event.target)) return
      const mod = event.metaKey || event.ctrlKey
      const key = event.key.toLowerCase()

      if (event.code === 'Space') {
        if (!event.repeat) store.setSpaceDown(true)
        event.preventDefault()
        return
      }

      if (mod) {
        if (key === 'z') {
          event.preventDefault()
          if (event.shiftKey) store.redo()
          else store.undo()
          return
        }
        if (key === 'y') {
          event.preventDefault()
          store.redo()
          return
        }
        if (key === 'a') {
          event.preventDefault()
          store.selectAll()
          return
        }
        if (key === 'd') {
          event.preventDefault()
          store.duplicateSelection()
          return
        }
        if (key === 'c') {
          event.preventDefault()
          store.copySelection()
          return
        }
        if (key === 'v') {
          event.preventDefault()
          store.paste()
          return
        }
        return
      }

      if (event.shiftKey && event.code === 'Digit1') {
        event.preventDefault()
        store.fitToContent()
        return
      }
      if (event.shiftKey && event.code === 'Digit0') {
        event.preventDefault()
        store.zoomTo(1)
        return
      }
      if (key === '=' || key === '+') {
        event.preventDefault()
        store.zoomBy(1.2)
        return
      }
      if (key === '-' || key === '_') {
        event.preventDefault()
        store.zoomBy(1 / 1.2)
        return
      }

      if (key === 'v') store.setTool('select')
      else if (key === 'h') store.setTool('hand')
      else if (key === 'r') store.setTool('rect')
      else if (key === 'o') store.setTool('ellipse')
      else if (key === 't') store.setTool('text')
      else if (key === 'escape') {
        if (store.get().editingTextId) store.cancelTextEdit()
        else {
          store.clearSelection()
          store.setTool('select')
        }
      } else if (key === 'delete' || key === 'backspace') {
        event.preventDefault()
        store.deleteSelection()
      } else if (key.startsWith('arrow')) {
        const current = store.get()
        if (current.selected.length === 0) return
        event.preventDefault()
        const step = event.shiftKey ? 10 : 1
        const dx = key === 'arrowleft' ? -step : key === 'arrowright' ? step : 0
        const dy = key === 'arrowup' ? -step : key === 'arrowdown' ? step : 0
        const updates = current.selected
          .map((id) => current.state.shapes[id])
          .filter((shape): shape is ShapeRecord => !!shape && !shape.deleted)
          .map((shape) => ({
            id: shape.id,
            patch: { x: shape.props.x + dx, y: shape.props.y + dy },
          }))
        store.updateShapes(updates, { label: 'Nudge' })
      }
    }

    const onKeyUp = (event: KeyboardEvent) => {
      if (event.code === 'Space') store.setSpaceDown(false)
    }
    const onBlur = () => store.setSpaceDown(false)

    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('keyup', onKeyUp)
    window.addEventListener('blur', onBlur)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('keyup', onKeyUp)
      window.removeEventListener('blur', onBlur)
    }
  }, [])

  useEffect(() => {
    if (!app.editingTextId) return
    const editor = editorRef.current
    if (!editor) return
    editor.focus()
    const end = editor.value.length
    editor.setSelectionRange(end, end)
  }, [app.editingTextId])

  const updateHover = useCallback((screen: Point) => {
    const current = store.get()
    const interaction = interactionRef.current
    if (interaction.mode !== 'idle') {
      const next =
        interaction.mode === 'move' || interaction.mode === 'resize'
          ? 'grabbing'
          : interaction.mode === 'pan'
            ? 'grabbing'
            : 'crosshair'
      setCursor((prev) => (prev === next ? prev : next))
      return
    }
    if (current.spaceDown || current.tool === 'hand') {
      setCursor((prev) => (prev === 'grab' ? prev : 'grab'))
      setHoverId(null)
      return
    }
    if (current.tool !== 'select') {
      setCursor((prev) => (prev === 'crosshair' ? prev : 'crosshair'))
      setHoverId(null)
      return
    }

    const handle = handleAt(screen)
    if (handle) {
      const next = handleCursor(handle.handle)
      setCursor((prev) => (prev === next ? prev : next))
      setHoverId(handle.shape.id)
      return
    }

    const world = toWorld(screen, current.camera)
    const shape = topmostAt(world)
    setHoverId(shape?.id ?? null)
    setCursor((prev) => (prev === (shape ? 'move' : 'default') ? prev : shape ? 'move' : 'default'))
  }, [])

  const onPointerDown = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    if (event.button !== 0 && event.button !== 1) return
    const canvas = canvasRef.current
    if (!canvas) return
    event.preventDefault()
    try {
      canvas.setPointerCapture(event.pointerId)
    } catch {
      // Synthetic pointers (tests) have no capture target; dragging still works
      // because move/up events keep bubbling to the canvas.
    }
    store.setDocsOpen(false)

    const screen = screenOf(event.clientX, event.clientY)
    const current = store.get()
    const world = toWorld(screen, current.camera)

    if (current.editingTextId) store.commitTextEdit()

    if (event.button === 1 || current.spaceDown || current.tool === 'hand') {
      interactionRef.current = { mode: 'pan', last: screen }
      setCursor('grabbing')
      return
    }

    if (current.tool === 'rect' || current.tool === 'ellipse' || current.tool === 'text') {
      interactionRef.current = {
        mode: 'draw',
        kind: current.tool,
        startWorld: world,
        currentWorld: world,
      }
      setCursor('crosshair')
      requestRender()
      return
    }

    const handle = handleAt(screen)
    if (handle) {
      const shape = handle.shape
      interactionRef.current = {
        mode: 'resize',
        handle: handle.handle,
        shapeId: shape.id,
        startWorld: world,
        startBounds: shapeBounds(shape),
        before: { x: shape.props.x, y: shape.props.y, w: shape.props.w, h: shape.props.h },
        moved: false,
      }
      setCursor(handleCursor(handle.handle))
      return
    }

    const hit = topmostAt(world)
    if (hit) {
      let selected = current.selected
      if (event.shiftKey) {
        if (!selected.includes(hit.id)) {
          selected = [...selected, hit.id]
          store.select(selected)
        }
      } else if (!selected.includes(hit.id)) {
        selected = [hit.id]
        store.select(selected)
      }

      const before = store.captureSelectionProps(['x', 'y'])
      interactionRef.current = {
        mode: 'move',
        startWorld: world,
        ids: selected.filter((id) => before.has(id)),
        before,
        moved: false,
      }
      setCursor('move')
      return
    }

    const base = event.shiftKey ? current.selected : []
    if (!event.shiftKey) store.clearSelection()
    interactionRef.current = {
      mode: 'marquee',
      startWorld: world,
      currentWorld: world,
      base,
    }
    setCursor('crosshair')
    requestRender()
  }

  const onPointerMove = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    const screen = screenOf(event.clientX, event.clientY)
    const current = store.get()
    const world = toWorld(screen, current.camera)
    store.setCursor(world)

    const interaction = interactionRef.current
    if (interaction.mode === 'idle') {
      updateHover(screen)
      return
    }

    if (interaction.mode === 'pan') {
      const dx = screen.x - interaction.last.x
      const dy = screen.y - interaction.last.y
      interaction.last = screen
      store.panBy(dx, dy)
      return
    }

    if (interaction.mode === 'marquee') {
      interaction.currentWorld = world
      const marquee = normalizeRect(interaction.startWorld, interaction.currentWorld)
      const next = [...interaction.base]
      for (const shape of Object.values(current.state.shapes)) {
        if (shape.deleted) continue
        if (next.includes(shape.id)) continue
        if (boundsIntersect(shapeBounds(shape), marquee)) next.push(shape.id)
      }
      const selected = store.get().selected
      const same = selected.length === next.length && selected.every((id, index) => id === next[index])
      if (!same) store.select(next)
      requestRender()
      return
    }

    if (interaction.mode === 'move') {
      const dx = world.x - interaction.startWorld.x
      const dy = world.y - interaction.startWorld.y
      if (!interaction.moved && Math.hypot(dx, dy) * current.camera.scale > 2) {
        interaction.moved = true
      }
      if (interaction.moved) {
        const updates: Array<{ id: string; patch: Partial<ShapeProps> }> = []
        for (const id of interaction.ids) {
          const baseline = interaction.before.get(id)
          if (!baseline) continue
          updates.push({ id, patch: { x: (baseline.x ?? 0) + dx, y: (baseline.y ?? 0) + dy } })
        }
        store.updateShapes(updates, { record: false, coalesce: true })
      }
      return
    }

    if (interaction.mode === 'resize') {
      const dx = world.x - interaction.startWorld.x
      const dy = world.y - interaction.startWorld.y
      if (!interaction.moved && Math.hypot(dx, dy) * current.camera.scale > 1) {
        interaction.moved = true
      }
      if (interaction.moved) {
        const bounds = resizeBounds(interaction.startBounds, interaction.handle, dx, dy, event.shiftKey)
        store.updateShapes(
          [{ id: interaction.shapeId, patch: { ...bounds } }],
          { record: false, coalesce: true },
        )
      }
      return
    }

    if (interaction.mode === 'draw') {
      interaction.currentWorld = world
      requestRender()
    }
  }

  const finishPointer = () => {
    const interaction = interactionRef.current
    if (interaction.mode === 'move' && interaction.moved) {
      store.commitSelectionChange(interaction.before, 'Move')
    } else if (interaction.mode === 'resize' && interaction.moved) {
      const before = new Map<string, Partial<ShapeProps>>([[interaction.shapeId, interaction.before]])
      store.commitSelectionChange(before, 'Resize')
    } else if (interaction.mode === 'draw') {
      const rect = normalizeRect(interaction.startWorld, interaction.currentWorld)
      let { w, h } = rect
      if (w < 5 || h < 5) {
        const size = DEFAULT_SIZE[interaction.kind]
        w = size.w
        h = size.h
      }
      store.createShape(interaction.kind, { x: rect.x, y: rect.y, w, h })
    }
    interactionRef.current = { mode: 'idle' }
    setCursor('default')
    requestRender()
  }

  const onPointerUp = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current
    try {
      if (canvas?.hasPointerCapture(event.pointerId)) canvas.releasePointerCapture(event.pointerId)
    } catch {
      // ignore
    }
    finishPointer()
  }

  const onPointerCancel = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current
    try {
      if (canvas?.hasPointerCapture(event.pointerId)) canvas.releasePointerCapture(event.pointerId)
    } catch {
      // ignore
    }
    interactionRef.current = { mode: 'idle' }
    setCursor('default')
    requestRender()
  }

  const onPointerLeave = () => {
    store.setCursor(null)
    if (interactionRef.current.mode === 'idle') {
      setHoverId(null)
      setCursor('default')
    }
  }

  const onDoubleClick = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    const screen = screenOf(event.clientX, event.clientY)
    const current = store.get()
    const world = toWorld(screen, current.camera)
    const hit = topmostAt(world)
    if (hit) {
      if (hit.kind === 'text') store.startTextEdit(hit.id, false)
      return
    }
    const size = DEFAULT_SIZE.text
    store.createShape('text', { x: world.x, y: world.y, w: size.w, h: size.h })
  }

  const editingShape =
    app.editingTextId && app.state.shapes[app.editingTextId] && !app.state.shapes[app.editingTextId].deleted
      ? app.state.shapes[app.editingTextId]
      : null
  const editingBounds = editingShape ? shapeBounds(editingShape) : null
  const scale = app.camera.scale
  const editorStyle: CSSProperties | null =
    editingShape && editingBounds
      ? {
          left: (editingBounds.x - app.camera.x) * scale,
          top: (editingBounds.y - app.camera.y) * scale,
          width: Math.max(24, editingBounds.w * scale),
          height: Math.max(24, editingBounds.h * scale),
          padding: Math.max(1, 6 * scale),
          fontSize: Math.max(4, editingShape.props.fontSize * scale),
          lineHeight: 1.32,
          color: editingShape.props.fill,
          caretColor: editingShape.props.fill,
          fontWeight: 600,
        }
      : null

  const visibleCount = liveShapes(app.state).length

  return (
    <div className="canvas-stage" ref={containerRef}>
      <canvas
        ref={canvasRef}
        className="canvas-stage__canvas"
        style={{ cursor }}
        tabIndex={0}
        role="application"
        aria-roledescription="Canvas editor"
        aria-label={`${app.docName} canvas`}
        aria-describedby="canvas-help"
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerCancel}
        onPointerLeave={onPointerLeave}
        onDoubleClick={onDoubleClick}
      />
      <div id="canvas-help" className="sr-only">
        Draw with R, O and T. Press V to select, Space to pan, Control or Command plus Z to undo, and Shift 1 to fit
        everything.
      </div>
      <div className="sr-only" aria-live="polite">
        {app.selected.length > 0
          ? `${app.selected.length} ${app.selected.length === 1 ? 'object' : 'objects'} selected.`
          : `${visibleCount} ${visibleCount === 1 ? 'object' : 'objects'} on the canvas.`}
      </div>

      {editingShape && editorStyle && (
        <textarea
          ref={editorRef}
          className="text-editor"
          style={editorStyle}
          value={editingShape.props.text}
          spellCheck={false}
          aria-label="Edit text"
          onChange={(event) => store.updateTextLive(editingShape.id, event.target.value)}
          onBlur={() => store.commitTextEdit()}
          onKeyDown={(event) => {
            if (event.key === 'Escape') {
              event.preventDefault()
              event.stopPropagation()
              store.cancelTextEdit()
            } else if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
              event.preventDefault()
              store.commitTextEdit()
            }
          }}
        />
      )}

      {visibleCount === 0 && !editingShape && (
        <div className="canvas-empty">
          <div className="canvas-empty__title">A blank canvas</div>
          <div className="canvas-empty__hint">
            Press <kbd>R</kbd> <kbd>O</kbd> <kbd>T</kbd> to draw — or double-click to add text.
          </div>
        </div>
      )}
    </div>
  )
}
