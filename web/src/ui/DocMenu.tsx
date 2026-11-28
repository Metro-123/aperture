import { useEffect, useRef, useState } from 'react'
import { store, useAppState } from '../store/store.ts'
import { CheckIcon, PlusIcon } from './Icons.tsx'

function relativeTime(timestamp: number): string {
  const delta = Date.now() - timestamp
  if (delta < 60_000) return 'just now'
  if (delta < 3_600_000) return `${Math.floor(delta / 60_000)}m ago`
  if (delta < 86_400_000) return `${Math.floor(delta / 3_600_000)}h ago`
  return `${Math.floor(delta / 86_400_000)}d ago`
}

export function DocMenu() {
  const app = useAppState()
  const rootRef = useRef<HTMLDivElement | null>(null)
  const [name, setName] = useState(app.docName)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    setName(app.docName)
  }, [app.docName])

  useEffect(() => {
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target
      if (!(target instanceof Node)) return
      if (rootRef.current?.contains(target)) return
      if (target instanceof Element && target.closest('.doc-title')) return
      store.setDocsOpen(false)
    }
    window.addEventListener('pointerdown', onPointerDown)
    return () => window.removeEventListener('pointerdown', onPointerDown)
  }, [])

  const commitName = () => {
    if (name.trim() && name.trim() !== app.docName) void store.renameCurrentDoc(name)
    else setName(app.docName)
  }

  const createCanvas = async () => {
    if (busy) return
    setBusy(true)
    const doc = await store.createDoc()
    if (doc) {
      await store.refreshDocs()
      store.openDoc(doc.id)
    }
    setBusy(false)
  }

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      store.setDocsOpen(false)
      document.querySelector<HTMLButtonElement>('.doc-title')?.focus()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])

  useEffect(() => {
    const first = rootRef.current?.querySelector<HTMLButtonElement>('button')
    first?.focus()
  }, [])

  return (
    <div className="doc-menu" id="canvas-menu" ref={rootRef} role="dialog" aria-label="Canvases">
      <div className="doc-menu__head">
        <span className="section__title">Canvases</span>
        <button className="ghost-btn" onClick={() => void createCanvas()} disabled={busy}>
          <PlusIcon size={14} />
          {busy ? 'Creating…' : 'New canvas'}
        </button>
      </div>

      <div className="doc-menu__list">
        {app.docs.map((doc) => {
          const active = doc.id === app.docId
          return (
            <button
              key={doc.id}
              className={`doc-item${active ? ' doc-item--active' : ''}`}
              onClick={() => store.openDoc(doc.id)}
              aria-current={active ? 'page' : undefined}
            >
              <span className="doc-item__name">{doc.name}</span>
              <span className="doc-item__meta">
                {relativeTime(doc.updatedAt)}
                {active && <CheckIcon size={14} />}
              </span>
            </button>
          )
        })}
      </div>

      <div className="doc-menu__rename">
        <label className="section__title" htmlFor="canvas-name">
          Current canvas
        </label>
        <div className="row">
          <input
            id="canvas-name"
            className="text-input"
            value={name}
            maxLength={80}
            onChange={(event) => setName(event.target.value)}
            onBlur={commitName}
            onKeyDown={(event) => {
              if (event.key === 'Enter') event.currentTarget.blur()
              if (event.key === 'Escape') {
                setName(app.docName)
                event.currentTarget.blur()
              }
            }}
          />
        </div>
      </div>

      <div className="doc-menu__foot">Local-first · every edit is an immutable op</div>
    </div>
  )
}
