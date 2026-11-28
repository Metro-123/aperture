import type { Peer } from '@shared/types'
import { colorForReplica } from '@shared/ids'
import { store, shallowEqual, useAppSelector } from '../store/store.ts'
import { DocMenu } from './DocMenu.tsx'
import {
  ChevronDownIcon,
  FitIcon,
  LinkIcon,
  MinusIcon,
  PlusIcon,
  RedoIcon,
  UndoIcon,
} from './Icons.tsx'

function initials(name: string): string {
  const parts = name.trim().split(/\s+/).slice(0, 2)
  if (parts.length === 0) return '?'
  return parts.map((part) => part[0]?.toUpperCase() ?? '').join('')
}

function Avatar({
  name,
  color,
  you,
}: {
  name: string
  color: string
  you?: boolean
}) {
  return (
    <span
      className={`avatar${you ? ' avatar--you' : ''}`}
      style={{ background: color }}
      title={you ? `${name} (you)` : name}
    >
      {initials(name)}
    </span>
  )
}

function ConnectionPill() {
  const app = useAppSelector(
    (state) => ({
      status: state.connection,
      queued: state.pendingCount,
      note: state.connectionNote,
    }),
    shallowEqual,
  )
  const status = app.status
  const queued = app.queued
  let label = 'Live'
  if (status === 'connecting') label = 'Connecting'
  else if (status === 'offline') label = queued > 0 ? `Offline · ${queued} queued` : 'Offline'
  else if (queued > 0) label = `Syncing ${queued}`

  return (
    <span className={`conn conn--${status}`} title={app.note}>
      <span className="conn__dot" />
      {label}
    </span>
  )
}

function BrandMark() {
  return (
    <svg className="brand__mark" viewBox="0 0 32 32" aria-hidden="true">
      <rect width="32" height="32" rx="9" fill="#141925" stroke="#232936" />
      <circle cx="16" cy="16" r="8.5" fill="none" stroke="#7C9CFF" strokeWidth="2.4" />
      <circle cx="16" cy="16" r="2.8" fill="#FFB86B" />
      <path d="M16 3.5v4M16 24.5v4M3.5 16h4M24.5 16h4" stroke="#3A4356" strokeWidth="1.4" strokeLinecap="round" />
    </svg>
  )
}

export function TopBar() {
  const app = useAppSelector(
    (state) => ({
      docName: state.docName,
      docsOpen: state.docsOpen,
      peers: state.peers,
      replica: state.replica,
      name: state.name,
      undoDepth: state.undoDepth,
      redoDepth: state.redoDepth,
      cameraScale: state.camera.scale,
    }),
    shallowEqual,
  )
  const peers: Peer[] = Object.values(app.peers)
  const selfColor = colorForReplica(app.replica)
  const visiblePeers = peers.slice(0, 3)
  const overflow = peers.length - visiblePeers.length
  const zoomPercent = Math.round(app.cameraScale * 100)

  return (
    <header className="topbar">
      <div className="brand">
        <BrandMark />
        <span className="brand__word">Aperture</span>
      </div>

      <button
        className={`doc-title${app.docsOpen ? ' doc-title--open' : ''}`}
        onClick={() => store.setDocsOpen(!app.docsOpen)}
        title="Switch canvas"
        aria-expanded={app.docsOpen}
        aria-controls={app.docsOpen ? 'canvas-menu' : undefined}
      >
        <span className="doc-title__name">{app.docName}</span>
        <ChevronDownIcon size={14} />
      </button>

      {app.docsOpen && <DocMenu />}

      <div className="spacer" />

      <div className="presence" title={`${peers.length + 1} in this canvas`}>
        <Avatar name={app.name} color={selfColor} you />
        {visiblePeers.map((peer) => (
          <Avatar key={peer.replica} name={peer.name} color={peer.color} />
        ))}
        {overflow > 0 && <span className="avatar avatar--more">+{overflow}</span>}
      </div>

      <ConnectionPill />

      <div className="topbar__divider" />

      <button
        className="icon-btn"
        onClick={() => store.undo()}
        disabled={app.undoDepth === 0}
        title="Undo (Ctrl/Cmd+Z)"
        aria-label="Undo"
      >
        <UndoIcon />
      </button>
      <button
        className="icon-btn"
        onClick={() => store.redo()}
        disabled={app.redoDepth === 0}
        title="Redo (Shift+Ctrl/Cmd+Z)"
        aria-label="Redo"
      >
        <RedoIcon />
      </button>

      <div className="zoom">
        <button className="zoom__btn" onClick={() => store.zoomBy(1 / 1.2)} title="Zoom out" aria-label="Zoom out">
          <MinusIcon size={15} />
        </button>
        <button
          className="zoom__value"
          onClick={() => store.zoomTo(1)}
          title="Reset to 100%"
          aria-label={`Reset zoom, currently ${zoomPercent}%`}
        >
          {zoomPercent}%
        </button>
        <button className="zoom__btn" onClick={() => store.zoomBy(1.2)} title="Zoom in" aria-label="Zoom in">
          <PlusIcon size={15} />
        </button>
        <button
          className="zoom__btn"
          onClick={() => store.fitToContent()}
          title="Fit to content (Shift+1)"
          aria-label="Fit to content"
        >
          <FitIcon size={15} />
        </button>
      </div>

      <button
        className="share-btn"
        onClick={() => void store.copyLink()}
        title="Copy canvas link"
        aria-label="Copy canvas link"
      >
        <LinkIcon size={15} />
        Share
      </button>
    </header>
  )
}
