import { useEffect, useRef, useState } from 'react'
import type { ShapeProps, ShapeRecord } from '@shared/types'
import { boundsOf } from '@shared/geometry'
import { liveShapes } from '@shared/crdt'
import { colorForReplica, SHAPE_PALETTE } from '@shared/ids'
import { store, shallowEqual, useAppSelector } from '../store/store.ts'
import {
  BringFrontIcon,
  CopyIcon,
  SendBackIcon,
  SparkIcon,
  TrashIcon,
  UsersIcon,
} from './Icons.tsx'

function formatNumber(value: number): string {
  const rounded = Math.round(value * 10) / 10
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1)
}

function kindLabel(shape: ShapeRecord): string {
  if (shape.kind === 'rect') return 'Rectangle'
  if (shape.kind === 'ellipse') return 'Ellipse'
  return 'Text'
}

function NumberField({
  label,
  value,
  onCommit,
  disabled,
  min,
  max,
}: {
  label: string
  value: number
  onCommit: (value: number) => void
  disabled?: boolean
  min?: number
  max?: number
}) {
  const [text, setText] = useState(formatNumber(value))
  const [focused, setFocused] = useState(false)

  useEffect(() => {
    if (!focused) setText(formatNumber(value))
  }, [value, focused])

  const commit = () => {
    const parsed = Number(text)
    if (Number.isFinite(parsed)) {
      let next = parsed
      if (min !== undefined) next = Math.max(min, next)
      if (max !== undefined) next = Math.min(max, next)
      onCommit(next)
      setText(formatNumber(next))
    } else {
      setText(formatNumber(value))
    }
  }

  return (
    <label className={`field${disabled ? ' field--disabled' : ''}`}>
      <span>{label}</span>
      <input
        value={text}
        disabled={disabled}
        inputMode="decimal"
        onFocus={() => setFocused(true)}
        onChange={(event) => setText(event.target.value)}
        onBlur={() => {
          setFocused(false)
          commit()
        }}
        onKeyDown={(event) => {
          if (event.key === 'Enter') event.currentTarget.blur()
          if (event.key === 'Escape') {
            setText(formatNumber(value))
            event.currentTarget.blur()
          }
        }}
      />
    </label>
  )
}

function Shortcut({ keys, label }: { keys: string; label: string }) {
  return (
    <div className="shortcut">
      <span className="shortcut__keys">
        {keys.split(' ').map((key) => (
          <kbd key={key}>{key}</kbd>
        ))}
      </span>
      <span className="shortcut__label">{label}</span>
    </div>
  )
}

export function Inspector() {
  const app = useAppSelector(
    (state) => ({
      state: state.state,
      selected: state.selected,
      peers: state.peers,
      connection: state.connection,
      pendingCount: state.pendingCount,
      name: state.name,
      replica: state.replica,
      editingTextId: state.editingTextId,
    }),
    shallowEqual,
  )
  const selected = app.selected
    .map((id) => app.state.shapes[id])
    .filter((shape): shape is ShapeRecord => !!shape && !shape.deleted)
  const single = selected.length === 1 ? selected[0] : null
  const bounds = boundsOf(selected)
  const count = liveShapes(app.state).length
  const people = Object.keys(app.peers).length + 1

  const [name, setName] = useState(app.name)
  useEffect(() => setName(app.name), [app.name])

  const colorBefore = useRef<Map<string, Partial<ShapeProps>> | null>(null)
  const opacityBefore = useRef<Map<string, Partial<ShapeProps>> | null>(null)

  const commitName = () => {
    store.setName(name)
  }

  const applyFill = (fill: string, record: boolean, coalesce = false) => {
    store.updateShapes(
      selected.map((shape) => ({ id: shape.id, patch: { fill } })),
      { record, label: 'Change fill', coalesce },
    )
  }

  const currentFill = single?.props.fill ?? selected[0]?.props.fill ?? '#7C9CFF'
  const currentOpacity = single?.props.opacity ?? selected[0]?.props.opacity ?? 1
  const editing = Boolean(app.editingTextId)
  const syncLabel =
    app.connection === 'offline'
      ? app.pendingCount > 0
        ? `Offline · ${app.pendingCount} queued`
        : 'Offline'
      : app.pendingCount > 0
        ? `Syncing ${app.pendingCount}…`
        : 'Synced'

  return (
    <aside className="inspector">
      {selected.length > 0 ? (
        <section className="section">
          <div className="section__head">
            <span className="section__title">Selection</span>
            <span className="section__badge">
              {selected.length === 1 ? kindLabel(selected[0]) : `${selected.length} shapes`}
            </span>
          </div>

          <div className="card">
            {single ? (
              <>
                <div className="field-grid">
                  <NumberField
                    label="X"
                    value={single.props.x}
                    onCommit={(value) =>
                      store.updateShapes([{ id: single.id, patch: { x: value } }], { label: 'Move' })
                    }
                  />
                  <NumberField
                    label="Y"
                    value={single.props.y}
                    onCommit={(value) =>
                      store.updateShapes([{ id: single.id, patch: { y: value } }], { label: 'Move' })
                    }
                  />
                  <NumberField
                    label="W"
                    value={single.props.w}
                    min={1}
                    onCommit={(value) =>
                      store.updateShapes([{ id: single.id, patch: { w: value } }], { label: 'Resize' })
                    }
                  />
                  <NumberField
                    label="H"
                    value={single.props.h}
                    min={1}
                    onCommit={(value) =>
                      store.updateShapes([{ id: single.id, patch: { h: value } }], { label: 'Resize' })
                    }
                  />
                </div>

                {single.kind === 'rect' && (
                  <div className="field-grid field-grid--single">
                    <NumberField
                      label="R"
                      value={single.props.radius}
                      min={0}
                      onCommit={(value) =>
                        store.updateShapes([{ id: single.id, patch: { radius: value } }], {
                          label: 'Corner radius',
                        })
                      }
                    />
                  </div>
                )}

                {single.kind === 'text' && (
                  <div className="field-grid field-grid--single">
                    <NumberField
                      label="Aa"
                      value={single.props.fontSize}
                      min={1}
                      max={512}
                      onCommit={(value) =>
                        store.updateShapes([{ id: single.id, patch: { fontSize: value } }], {
                          label: 'Font size',
                        })
                      }
                    />
                  </div>
                )}
              </>
            ) : (
              <div className="field-grid">
                <NumberField label="X" value={bounds?.x ?? 0} disabled onCommit={() => {}} />
                <NumberField label="Y" value={bounds?.y ?? 0} disabled onCommit={() => {}} />
                <NumberField label="W" value={bounds?.w ?? 0} disabled onCommit={() => {}} />
                <NumberField label="H" value={bounds?.h ?? 0} disabled onCommit={() => {}} />
              </div>
            )}
          </div>

          <div className="field-label">Fill</div>
          <div className="swatches">
            {SHAPE_PALETTE.map((color) => (
              <button
                key={color}
                className={`swatch${currentFill.toLowerCase() === color.toLowerCase() ? ' swatch--active' : ''}`}
                style={{ background: color }}
                onClick={() => applyFill(color, true)}
                title={color}
                aria-label={`Set fill ${color}`}
              />
            ))}
            <label className="color-custom" title="Custom color">
              <span className="sr-only">Custom color</span>
              <input
                type="color"
                value={/^#[0-9a-f]{6}$/i.test(currentFill) ? currentFill : '#7C9CFF'}
                onFocus={() => {
                  colorBefore.current = store.captureSelectionProps(['fill'])
                }}
                onChange={(event) => applyFill(event.target.value, false, true)}
                onBlur={() => {
                  if (colorBefore.current) {
                    store.commitSelectionChange(colorBefore.current, 'Change fill')
                    colorBefore.current = null
                  }
                }}
              />
            </label>
          </div>

          <div className="field-label field-label--row">
            <span>Opacity</span>
            <span className="field-value">{Math.round(currentOpacity * 100)}%</span>
          </div>
          <input
            className="range"
            type="range"
            min={0}
            max={100}
            value={Math.round(currentOpacity * 100)}
            onPointerDown={() => {
              opacityBefore.current = store.captureSelectionProps(['opacity'])
            }}
            onChange={(event) => {
              const opacity = Number(event.target.value) / 100
              store.updateShapes(
                selected.map((shape) => ({ id: shape.id, patch: { opacity } })),
                { record: false, coalesce: true },
              )
            }}
            onPointerUp={() => {
              if (opacityBefore.current) {
                store.commitSelectionChange(opacityBefore.current, 'Opacity')
                opacityBefore.current = null
              }
            }}
            onBlur={() => {
              if (opacityBefore.current) {
                store.commitSelectionChange(opacityBefore.current, 'Opacity')
                opacityBefore.current = null
              }
            }}
          />

          <div className="button-grid">
            <button className="ghost-btn" onClick={() => store.bringToFront()} title="Bring to front">
              <BringFrontIcon size={14} />
              Front
            </button>
            <button className="ghost-btn" onClick={() => store.sendToBack()} title="Send to back">
              <SendBackIcon size={14} />
              Back
            </button>
            <button
              className="ghost-btn"
              onClick={() => store.duplicateSelection()}
              title="Duplicate (Ctrl/Cmd+D)"
            >
              <CopyIcon size={14} />
              Duplicate
            </button>
            <button
              className="ghost-btn ghost-btn--danger"
              onClick={() => store.deleteSelection()}
              title="Delete (Del)"
            >
              <TrashIcon size={14} />
              Delete
            </button>
          </div>

          {editing && <div className="callout">Editing text — Esc cancels, Enter commits.</div>}
        </section>
      ) : (
        <section className="section">
          <div className="section__head">
            <span className="section__title">Canvas</span>
            <span className="section__badge">
              <SparkIcon size={13} /> live
            </span>
          </div>
          <div className="card stat-card">
            <div className="stat">
              <span className="stat__value">{count}</span>
              <span className="stat__label">objects</span>
            </div>
            <div className="stat">
              <span className="stat__value">{people}</span>
              <span className="stat__label">
                <UsersIcon size={13} /> here
              </span>
            </div>
            <div className="stat">
              <span className="stat__value stat__value--small">{syncLabel}</span>
              <span className="stat__label">realtime</span>
            </div>
          </div>
          <div className="callout">
            Pick a tool and drag. Everything syncs instantly and survives a refresh.
          </div>
        </section>
      )}

      <section className="section">
        <div className="section__head">
          <span className="section__title">You</span>
          <span className={`presence-dot presence-dot--${app.connection}`} />
        </div>
        <div className="you-card">
          <span className="you-card__swatch" style={{ background: colorForReplica(app.replica) }} />
          <input
            className="text-input"
            aria-label="Your display name"
            value={name}
            maxLength={48}
            onChange={(event) => setName(event.target.value)}
            onBlur={commitName}
            onKeyDown={(event) => {
              if (event.key === 'Enter') event.currentTarget.blur()
              if (event.key === 'Escape') {
                setName(app.name)
                event.currentTarget.blur()
              }
            }}
          />
        </div>
        <div className="you-card__meta">
          Replica <code>{app.replica}</code>
        </div>
      </section>

      <section className="section">
        <div className="section__head">
          <span className="section__title">Shortcuts</span>
        </div>
        <div className="shortcuts">
          <Shortcut keys="V H R O T" label="Tools" />
          <Shortcut keys="Space" label="Pan" />
          <Shortcut keys="Ctrl Z" label="Undo" />
          <Shortcut keys="Ctrl Shift Z" label="Redo" />
          <Shortcut keys="Ctrl D" label="Duplicate" />
          <Shortcut keys="Ctrl A" label="Select all" />
          <Shortcut keys="Del" label="Delete" />
          <Shortcut keys="Shift 1" label="Fit" />
          <Shortcut keys="Ctrl Scroll" label="Zoom" />
        </div>
      </section>

      <div className="inspector__foot">
        <span>Aperture</span>
        <span>v0.1 · local-first</span>
      </div>
    </aside>
  )
}
