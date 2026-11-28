import { Component } from 'react'
import type { ErrorInfo, ReactNode } from 'react'

type Props = { children: ReactNode }
type State = { error: Error | null }

export class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null }

  static getDerivedStateFromError(error: Error): State {
    return { error }
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error('Aperture UI crashed', error, info.componentStack)
  }

  render(): ReactNode {
    if (!this.state.error) return this.props.children
    return (
      <div className="boot">
        <div className="boot__mark">
          <svg width="56" height="56" viewBox="0 0 32 32" aria-hidden="true">
            <rect width="32" height="32" rx="9" fill="#141925" stroke="#232936" />
            <circle cx="16" cy="16" r="8.5" fill="none" stroke="#7C9CFF" strokeWidth="2.4" />
            <circle cx="16" cy="16" r="2.8" fill="#FFB86B" />
          </svg>
        </div>
        <h1 className="boot__title">Aperture hit a snag</h1>
        <p className="boot__error">The interface stopped unexpectedly.</p>
        <p className="boot__hint">{this.state.error.message}</p>
        <button className="share-btn" onClick={() => location.reload()}>
          Reload
        </button>
        <p className="boot__hint boot__hint--dim">
          Your local copy is still in this browser. Reloading reconnects and replays queued edits.
        </p>
      </div>
    )
  }
}
