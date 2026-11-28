import type { Tool } from '@shared/types'
import { store, useAppSelector } from '../store/store.ts'
import { CircleIcon, CursorIcon, FitIcon, HandIcon, SquareIcon, TextIcon } from './Icons.tsx'

const TOOLS: Array<{ id: Tool; label: string; shortcut: string; icon: React.ReactNode }> = [
  { id: 'select', label: 'Move', shortcut: 'V', icon: <CursorIcon /> },
  { id: 'hand', label: 'Hand', shortcut: 'H', icon: <HandIcon /> },
  { id: 'rect', label: 'Rectangle', shortcut: 'R', icon: <SquareIcon /> },
  { id: 'ellipse', label: 'Ellipse', shortcut: 'O', icon: <CircleIcon /> },
  { id: 'text', label: 'Text', shortcut: 'T', icon: <TextIcon /> },
]

export function ToolRail() {
  const tool = useAppSelector((state) => state.tool)

  return (
    <aside className="toolrail" aria-label="Tools">
      {TOOLS.map((item) => (
        <button
          key={item.id}
          className={`tool${tool === item.id ? ' tool--active' : ''}`}
          onClick={() => store.setTool(item.id)}
          title={`${item.label} — ${item.shortcut}`}
          aria-label={`${item.label} tool`}
          aria-keyshortcuts={item.shortcut}
          aria-pressed={tool === item.id}
        >
          {item.icon}
          <span className="tool__key">{item.shortcut}</span>
        </button>
      ))}
      <div className="tool-divider" />
      <button
        className="tool"
        onClick={() => store.fitToContent()}
        title="Fit to content — Shift+1"
        aria-label="Fit to content"
        aria-keyshortcuts="Shift+1"
      >
        <FitIcon />
      </button>
    </aside>
  )
}
