import { Component, type ReactNode } from 'react'

// `@assistant-ui/store`'s index-keyed child-scope lookup (`useClientLookup`)
// throws — rather than returning undefined — when a subscriber reads an index
// that the message/parts list no longer has. This races during high-frequency
// store replacement (session switch mid-stream, gateway reconnect replay): a
// subscriber from the previous, longer list is still in React's notification
// queue and reads one slot past the new, shorter array before it can unmount.
// The throw is transient and self-heals on the next consistent snapshot, but
// without a local boundary it unwinds to the root and blanks the whole app.
// Upstream-tracked: assistant-ui/assistant-ui#4051, #3652.
const isTransientLookupError = (error: unknown): boolean =>
  error instanceof Error && /(useClientLookup|tapClient(Lookup|Resource)).*out of bounds/.test(error.message)

interface Props {
  // Changes whenever the message list mutates STRUCTURALLY (ids/roles/count);
  // remounting clears the caught error so the next consistent render recovers
  // silently. Deliberately NOT the per-token signature: this prop reaches
  // every turn's boundary, so a value that ticks with content length would
  // re-render every boundary — and reconcile every turn's subtree — on every
  // streamed token (measured: 540 wasted Block renders per explain() sample
  // with two threads streaming).
  resetKey: string
  children: ReactNode
}

export class MessageRenderBoundary extends Component<Props, { error: Error | null }> {
  state: { error: Error | null } = { error: null }
  private recoveryTimer: ReturnType<typeof setTimeout> | null = null
  private recoveryRetries = 0

  static getDerivedStateFromError(error: Error) {
    return { error }
  }

  componentDidCatch(error: Error) {
    // If a transient out-of-bounds lookup threw on the SAME commit where
    // `resetKey` already settled to the target session, `componentDidUpdate`
    // will never observe `prev.resetKey !== this.props.resetKey`. Schedule a
    // bounded one-shot retry so the turn recovers instead of staying blank.
    if (isTransientLookupError(error) && this.recoveryRetries < 2) {
      this.recoveryRetries += 1
      if (this.recoveryTimer !== null) {
        clearTimeout(this.recoveryTimer)
      }
      this.recoveryTimer = setTimeout(() => {
        this.recoveryTimer = null
        this.setState({ error: null })
      }, 0)
    }
  }

  componentDidUpdate(prev: Props) {
    if (prev.resetKey !== this.props.resetKey) {
      this.recoveryRetries = 0
      if (this.state.error) {
        this.setState({ error: null })
      }
    }
  }

  componentWillUnmount() {
    if (this.recoveryTimer !== null) {
      clearTimeout(this.recoveryTimer)
      this.recoveryTimer = null
    }
  }

  render() {
    if (this.state.error) {
      // Only swallow the transient store race; re-throw anything else so real
      // bugs still reach the root error boundary.
      if (!isTransientLookupError(this.state.error)) {
        throw this.state.error
      }

      return null
    }

    return this.props.children
  }
}
