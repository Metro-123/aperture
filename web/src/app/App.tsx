import { useEffect, useState } from 'react'
import type { DocMeta } from '@shared/types'
import { shallowEqual, store, useAppSelector } from '../store/store.ts'
import { readCachedDoc, readCachedDocs } from '../store/persistence.ts'
import { CanvasStage } from '../canvas/CanvasStage.tsx'
import { Inspector } from '../ui/Inspector.tsx'
import { ToolRail } from '../ui/ToolRail.tsx'
import { TopBar } from '../ui/TopBar.tsx'

function BrandGlyph({ size = 44 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" aria-hidden="true">
      <rect width="32" height="32" rx="9" fill="#141925" stroke="#232936" />
      <circle cx="16" cy="16" r="8.5" fill="none" stroke="#7C9CFF" strokeWidth="2.4" />
      <circle cx="16" cy="16" r="2.8" fill="#FFB86B" />
      <path
        d="M16 3.5v4M16 24.5v4M3.5 16h4M24.5 16h4"
        stroke="#3A4356"
        strokeWidth="1.4"
        strokeLinecap="round"
      />
    </svg>
  )
}

function BootScreen({ error }: { error: string | null }) {
  return (
    <div className="boot">
      <div className={`boot__mark${error ? '' : ' boot__mark--pulse'}`}>
        <BrandGlyph size={56} />
      </div>
      <h1 className="boot__title">Aperture</h1>
      {error ? (
        <>
          <p className="boot__error">Could not reach the canvas server.</p>
          <p className="boot__hint">{error}</p>
          <button className="share-btn" onClick={() => location.reload()}>
            Retry
          </button>
          <p className="boot__hint boot__hint--dim">
            Start it with <code>npm run dev</code>. If you edited this canvas before, its local copy will open as soon
            as the browser has one.
          </p>
        </>
      ) : (
        <p className="boot__hint">Opening a local-first canvas…</p>
      )}
    </div>
  )
}

function setUrlDoc(docId: string): void {
  const params = new URLSearchParams(location.search)
  if (params.get('doc') === docId) return
  params.set('doc', docId)
  history.replaceState(null, '', `${location.pathname}?${params.toString()}`)
}

export function App() {
  const app = useAppSelector(
    (state) => ({ booted: state.booted, fatal: state.fatal, toast: state.toast }),
    shallowEqual,
  )
  const [bootError, setBootError] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    let started = false

    const startWith = (docId: string, docs: DocMeta[], cached: Awaited<ReturnType<typeof readCachedDoc>>) => {
      if (cancelled || started) return
      started = true
      setUrlDoc(docId)
      store.start(docId, docs, cached)
    }

    const boot = async () => {
      const params = new URLSearchParams(location.search)
      const requested = params.get('doc')
      const cachedDocs = await readCachedDocs()

      let docId = requested ?? cachedDocs[0]?.id ?? null
      let cached = docId ? await readCachedDoc(docId) : null

      // Prefer the requested canvas, but when offline fall back to whichever
      // canvas actually has a durable local snapshot.
      if (!cached) {
        for (const doc of cachedDocs) {
          if (doc.id === docId) continue
          const candidate = await readCachedDoc(doc.id)
          if (candidate) {
            if (docId && requested) store.showToast('Offline — opened your most recent local canvas')
            docId = doc.id
            cached = candidate
            break
          }
        }
      }

      if (docId && cached) {
        const docs = cachedDocs.some((doc) => doc.id === docId) ? cachedDocs : [cached.doc, ...cachedDocs]
        startWith(docId, docs, cached)
      }

      try {
        const response = await fetch('/api/docs')
        if (!response.ok) throw new Error(`API responded with ${response.status}`)
        const payload = (await response.json()) as { docs: DocMeta[] }
        let docs = payload.docs

        if (docs.length === 0) {
          const created = await fetch('/api/docs', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ name: 'My canvas' }),
          })
          if (!created.ok) throw new Error(`Could not create a canvas (${created.status})`)
          const createdPayload = (await created.json()) as { doc: DocMeta }
          docs = [createdPayload.doc]
        }

        if (cancelled) return

        if (!started) {
          docId = docId && docs.some((doc) => doc.id === docId) ? docId : docs[0].id
          const fallback = await readCachedDoc(docId)
          startWith(docId, docs, fallback)
        } else {
          store.applyDocs(docs)
          if (docId && !docs.some((doc) => doc.id === docId)) {
            store.showToast('This canvas is only in the local cache — the server copy is missing')
          }
        }
      } catch (err) {
        if (started) {
          store.showToast('Offline — your edits are queued and saved locally')
        } else if (!cancelled) {
          setBootError((err as Error).message)
        }
      }
    }

    void boot()
    return () => {
      cancelled = true
    }
  }, [])

  if (bootError) return <BootScreen error={bootError} />
  if (!app.booted && !app.fatal) return <BootScreen error={null} />

  return (
    <div className="app">
      <TopBar />
      <div className="stage">
        <CanvasStage />
        <ToolRail />
        <Inspector />
      </div>

      {app.toast && (
        <div className="toast" key={app.toast.id}>
          {app.toast.text}
        </div>
      )}

      {app.fatal && (
        <div className="fatal">
          <div className="fatal__card">
            <h2>This canvas could not be opened</h2>
            <p>{app.fatal}</p>
            <div className="row">
              <button className="share-btn" onClick={() => location.reload()}>
                Reload
              </button>
              <button className="ghost-btn" onClick={() => (location.href = location.pathname)}>
                Back to canvases
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
