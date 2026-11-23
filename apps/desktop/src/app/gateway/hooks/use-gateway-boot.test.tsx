import { act, cleanup, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { HermesConnection } from '@/global'
import { createClientSessionState } from '@/lib/chat-runtime'
import { $desktopBoot } from '@/store/boot'
import { closeSecondaryGateways, ensureGatewayForProfile } from '@/store/gateway'
import { $activeGatewayProfile } from '@/store/profile'
import { $connection, $gatewayState, $sessions, setConnection } from '@/store/session'
import { $sessionTiles, clearAllSessionStates, publishSessionState } from '@/store/session-states'
import type { RpcEvent } from '@/types/hermes'

import { takeGatewaySurvivor } from './gateway-hmr-survivor'
import { useGatewayBoot } from './use-gateway-boot'

// End-to-end-ish repro of the "remote VPS → stuck on CONNECTING, no Settings"
// bug that drives the REAL useGatewayBoot hook + REAL HermesGateway through a
// fake WebSocket we fully control. No Docker / no real port: from the desktop's
// point of view a "remote VPS" is just a WebSocket that opens once and later
// refuses to reopen, so that is exactly (and only) what we fake.
//
// The previous test (gateway-connecting-overlay.test.tsx) hand-set the stores
// and asserted the overlays; this one proves the HOOK actually PRODUCES that
// stuck store combo — closing the "inferred by reading code" gap on the
// post-boot reconnect loop.

type Listener = (ev: unknown) => void
let connectionApplied: null | (() => void) = null

// Minimal WebSocket stand-in implementing only what json-rpc-gateway.connect()
// touches: readyState, add/removeEventListener('open'|'error'|'close'), close().
class FakeWebSocket {
  static OPEN = 1
  static CLOSED = 3
  // Flipped by the test: 'open' = next socket connects; 'fail' = next socket
  // errors (a dead remote). Mirrors a VPS going away after the first connect.
  static mode: 'open' | 'fail' = 'open'
  static instances: FakeWebSocket[] = []

  readyState = 0
  private listeners: Record<string, Set<Listener>> = {}

  constructor(public url: string) {
    FakeWebSocket.instances.push(this)
    const willOpen = FakeWebSocket.mode === 'open'
    // Resolve on the next microtask/macrotask so connect()'s promise wiring is
    // in place before open/error fires (matches real async socket handshake).
    setTimeout(() => {
      if (willOpen) {
        this.readyState = FakeWebSocket.OPEN
        this.emit('open', {})
      } else {
        this.readyState = FakeWebSocket.CLOSED
        this.emit('error', {})
      }
    }, 0)
  }

  addEventListener(type: string, fn: Listener) {
    ;(this.listeners[type] ??= new Set()).add(fn)
  }

  removeEventListener(type: string, fn: Listener) {
    this.listeners[type]?.delete(fn)
  }

  close() {
    this.readyState = FakeWebSocket.CLOSED
    this.emit('close', {})
  }

  // Force-drop an open socket, as a sleeping laptop / restarted remote would.
  drop() {
    this.readyState = FakeWebSocket.CLOSED
    this.emit('close', {})
  }

  emitRpcEvent(params: Record<string, unknown>) {
    this.emit('message', {
      data: JSON.stringify({ jsonrpc: '2.0', method: 'event', params })
    })
  }

  private emit(type: string, ev: unknown) {
    for (const fn of this.listeners[type] ?? []) {
      fn(ev)
    }
  }
}

function fakeDesktop() {
  const conn = {
    authMode: 'token' as const,
    baseUrl: 'https://vps.example.com',
    profile: 'default',
    token: 't',
    wsUrl: 'wss://vps.example.com/api/ws?token=t'
  }

  return {
    getConnection: vi.fn(async () => conn),
    getGatewayWsUrl: vi.fn(async () => conn.wsUrl),
    getBootProgress: vi.fn(async () => ({
      error: null,
      fakeMode: false,
      message: '',
      phase: 'init',
      progress: 0,
      running: true,
      timestamp: Date.now()
    })),
    onBootProgress: vi.fn(() => () => undefined),
    onBackendExit: vi.fn(() => () => undefined),
    onConnectionApplied: vi.fn(callback => {
      connectionApplied = callback

      return () => {
        connectionApplied = null
      }
    }),
    onPowerResume: vi.fn(() => () => undefined),
    onWindowStateChanged: vi.fn(() => () => undefined),
    touchBackend: vi.fn(async () => undefined),
    profile: { get: vi.fn(async () => ({ profile: 'default' })) }
  }
}

function Harness({
  beforeConnectionSwitch = () => undefined,
  handleGatewayEvent = () => undefined,
  onReconnect,
  refreshSessions
}: {
  beforeConnectionSwitch?: () => void
  handleGatewayEvent?: (event: RpcEvent) => void
  onReconnect?: () => void
  refreshSessions?: () => Promise<void>
} = {}) {
  useGatewayBoot({
    beforeConnectionSwitch,
    handleGatewayEvent,
    onConnectionReady: () => undefined,
    onGatewayReady: () => undefined,
    onReconnect,
    refreshHermesConfig: async () => undefined,
    refreshSessions: refreshSessions ?? (async () => undefined)
  })

  return null
}

const originalWebSocket = globalThis.WebSocket

beforeEach(() => {
  // Drop any parked gateway left by a prior file/case (globalThis slot).
  const leftover = takeGatewaySurvivor()

  if (leftover) {
    try {
      leftover.gateway.close()
    } catch {
      // ignore
    }
  }

  vi.useFakeTimers()
  FakeWebSocket.mode = 'open'
  FakeWebSocket.instances = []
  connectionApplied = null
  ;(globalThis as { WebSocket: unknown }).WebSocket = FakeWebSocket
  ;(window as { hermesDesktop?: unknown }).hermesDesktop = fakeDesktop()
  closeSecondaryGateways()
  clearAllSessionStates()
  $sessionTiles.set([])
  $sessions.set([])
  $activeGatewayProfile.set('default')
  setConnection(null)
  $gatewayState.set('idle')
  $desktopBoot.set({
    error: null,
    fakeMode: false,
    message: '',
    phase: 'init',
    progress: 0,
    running: true,
    timestamp: Date.now(),
    visible: true
  })
})

afterEach(() => {
  cleanup()
  // Vitest keeps import.meta.hot truthy, so the boot effect's cleanup parks an
  // open gateway instead of tearing it down (the real HMR path). Drain + close
  // that survivor so the next test boots a fresh socket instead of adoptBoot().
  const survivor = takeGatewaySurvivor()

  if (survivor) {
    try {
      survivor.gateway.close()
    } catch {
      // ignore
    }
  }

  closeSecondaryGateways()
  clearAllSessionStates()
  $sessionTiles.set([])
  $sessions.set([])
  $activeGatewayProfile.set('default')
  setConnection(null)
  vi.useRealTimers()
  ;(globalThis as { WebSocket: unknown }).WebSocket = originalWebSocket
  delete (window as { hermesDesktop?: unknown }).hermesDesktop
})

// Let pending microtasks (awaits) AND the queued 0ms socket open/error fire.
async function flushAsync() {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0)
  })
}

// Drive the exponential backoff forward by its full cap so the next scheduled
// reconnect attempt actually runs (1s,2s,4s,8s,15s,15s…). Returns after the
// attempt's async work settles.
async function advanceBackoff() {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(15_000)
  })
}

describe('useGatewayBoot remote reconnect loop (real hook, fake socket)', () => {
  it('INITIAL boot against a dead VPS: getConnection hangs (waitForHermes) → app sits in the connecting combo, then fails', async () => {
    // The report's actual path: a fresh launch pointed at an unreachable VPS.
    // startHermes()'s remote branch awaits waitForHermes() for 45s before it
    // throws, so the renderer's `await desktop.getConnection()` stays pending
    // that whole window. During it: gatewayState is still 'idle' (connect was
    // never reached) and boot.error is null → connecting=true → the fullscreen
    // CONNECTING overlay, latched, blocking Settings.
    let rejectConn: (e: Error) => void = () => undefined
    const desktop = fakeDesktop()
    desktop.getConnection = vi.fn(
      () =>
        new Promise((_resolve, reject) => {
          rejectConn = reject
        })
    )
    ;(window as { hermesDesktop?: unknown }).hermesDesktop = desktop

    render(<Harness />)
    await flushAsync()

    // getConnection is still pending — the dead-VPS wait. No socket was ever
    // created, gatewayState never left idle, boot.error is null.
    expect(FakeWebSocket.instances).toHaveLength(0)
    expect($gatewayState.get()).not.toBe('open')
    expect($desktopBoot.get().error).toBeNull()
    // ^ connecting === true here → fullscreen CONNECTING, no Settings.

    // After ~45s waitForHermes gives up and getConnection rejects → boot()
    // catch → failDesktopBoot → the BootFailureOverlay recovery surface.
    await act(async () => {
      rejectConn(new Error('Hermes backend did not become ready: timeout'))
      await vi.advanceTimersByTimeAsync(0)
    })

    expect($desktopBoot.get().error).toBeTruthy()
  })

  it('resets the old machine context before connecting an applied gateway', async () => {
    const beforeConnectionSwitch = vi.fn()
    render(<Harness beforeConnectionSwitch={beforeConnectionSwitch} />)
    await flushAsync()
    expect(connectionApplied).not.toBeNull()

    act(() => connectionApplied?.())
    expect(beforeConnectionSwitch).toHaveBeenCalledTimes(1)
    await flushAsync()
    expect($gatewayState.get()).toBe('open')
  })

  it('a remote that drops post-boot keeps looping with NO boot.error (the dead-end CONNECTING combo)', async () => {
    render(<Harness />)
    await flushAsync()

    // Initial boot connected.
    expect($gatewayState.get()).toBe('open')
    expect($desktopBoot.get().error).toBeNull()
    expect(FakeWebSocket.instances).toHaveLength(1)

    // The remote VPS goes away: drop the live socket, and make every reopen
    // fail from here on.
    FakeWebSocket.mode = 'fail'
    act(() => FakeWebSocket.instances[0].drop())
    await flushAsync()

    // Burn a couple backoff cycles BEFORE the escalation threshold (<6 attempts,
    // ~the first ~15s). This is the window where stock and fixed behave the
    // same: socket down, hook retrying, gatewayState non-open, boot.error still
    // null → CONNECTING covers the screen with no recovery surface. (Past ~45s
    // the fix raises boot.error; that's asserted in the next test.)
    await advanceBackoff()

    expect($gatewayState.get()).not.toBe('open')
    expect($desktopBoot.get().error).toBeNull()
    // It is actively retrying, not idle — more sockets were minted.
    expect(FakeWebSocket.instances.length).toBeGreaterThan(1)
  })

  it('FIX: after the prolonged drop the hook raises a recoverable boot error (the escape hatch)', async () => {
    render(<Harness />)
    await flushAsync()
    expect($desktopBoot.get().error).toBeNull()

    FakeWebSocket.mode = 'fail'
    act(() => FakeWebSocket.instances[0].drop())
    await flushAsync()

    // Walk the backoff past the >=6 attempt threshold (~45s of failures).
    for (let i = 0; i < 8; i += 1) {
      await advanceBackoff()
    }

    // The hook surfaced the recoverable error → BootFailureOverlay (Use local
    // gateway / Sign in / Retry) becomes reachable instead of CONNECTING.
    expect($desktopBoot.get().error).toBeTruthy()
  })

  it('FIX: a successful reconnect clears the recoverable error', async () => {
    render(<Harness />)
    await flushAsync()

    FakeWebSocket.mode = 'fail'
    act(() => FakeWebSocket.instances[0].drop())
    await flushAsync()

    for (let i = 0; i < 8; i += 1) {
      await advanceBackoff()
    }

    expect($desktopBoot.get().error).toBeTruthy()

    // The remote comes back: next reconnect attempt opens.
    FakeWebSocket.mode = 'open'
    await advanceBackoff()

    expect($gatewayState.get()).toBe('open')
    expect($desktopBoot.get().error).toBeNull()
  })

  it('FIX: a failed session-list fetch during boot is non-fatal — the app still boots', async () => {
    // The version-skew report: gateway WS connects fine, but refreshSessions()
    // rejects (e.g. older backend 404s an endpoint the fallback didn't cover,
    // or a transient read error). That must NOT reject boot() into
    // failDesktopBoot's "Hermes couldn't start" overlay — the socket is open
    // and the app is fully usable with an empty sidebar.
    const refreshSessions = vi.fn(async () => {
      throw new Error('404: {"detail":"No such API endpoint: /api/profiles/sessions/sidebar"}')
    })

    render(<Harness refreshSessions={refreshSessions} />)
    await flushAsync()

    expect(refreshSessions).toHaveBeenCalled()
    expect($gatewayState.get()).toBe('open')
    // Boot completed: no error, overlay dismissed.
    expect($desktopBoot.get().error).toBeNull()
    expect($desktopBoot.get().visible).toBe(false)
    expect($desktopBoot.get().phase).toBe('renderer.ready')
  })
})

describe('useGatewayBoot M6.1 regressions (T5-P0-5, T5-P0-6, T5-P1-6)', () => {
  it('T5-P0-5a: non-default primary profile stamps event.profile dynamically instead of freezing default', async () => {
    const desktop = fakeDesktop()
    desktop.profile.get = vi.fn(async () => ({ profile: 'work' }))
    desktop.getConnection = vi.fn(async (profile?: string) => ({
      authMode: 'token' as const,
      baseUrl: 'https://vps.example.com',
      profile: profile ?? 'work',
      token: 't',
      wsUrl: 'wss://vps.example.com/api/ws?token=t'
    }))
    ;(window as { hermesDesktop?: unknown }).hermesDesktop = desktop

    const handleGatewayEvent = vi.fn()
    render(<Harness handleGatewayEvent={handleGatewayEvent} />)
    await flushAsync()

    expect($activeGatewayProfile.get()).toBe('work')
    expect(FakeWebSocket.instances).toHaveLength(1)

    act(() => {
      FakeWebSocket.instances[0].emitRpcEvent({ type: 'sessions.changed', session_id: '', payload: {} })
    })

    expect(handleGatewayEvent).toHaveBeenCalledWith(expect.objectContaining({ type: 'sessions.changed', profile: 'work' }))
  })

  it('T5-P0-5b: attemptReconnect targets primaryProfile (not $activeGatewayProfile) and spares secondary $connection', async () => {
    const desktop = fakeDesktop()
    desktop.profile.get = vi.fn(async () => ({ profile: 'work' }))
    desktop.getConnection = vi.fn(async (profile?: string) => ({
      authMode: 'token' as const,
      baseUrl: `https://${profile ?? 'work'}.example.com`,
      profile: profile ?? 'work',
      token: 't',
      wsUrl: `wss://${profile ?? 'work'}.example.com/api/ws?token=t`
    }))
    ;(window as { hermesDesktop?: unknown }).hermesDesktop = desktop

    render(<Harness />)
    await flushAsync()
    expect($activeGatewayProfile.get()).toBe('work')

    // Rail-switch to secondary profile 'personal'.
    await act(async () => {
      const switchPromise = ensureGatewayForProfile('personal')
      await vi.advanceTimersByTimeAsync(0)
      await switchPromise
    })

    const personalConn = {
      authMode: 'token' as const,
      baseUrl: 'https://personal.example.com',
      profile: 'personal',
      token: 't',
      wsUrl: 'wss://personal.example.com/api/ws?token=t'
    } as HermesConnection

    $activeGatewayProfile.set('personal')
    setConnection(personalConn)
    desktop.getConnection.mockClear()

    // Drop the primary socket while viewing 'personal'.
    act(() => FakeWebSocket.instances[0].drop())
    await flushAsync()
    await advanceBackoff()

    expect(desktop.getConnection).toHaveBeenCalledWith('work')
    expect(desktop.getConnection).not.toHaveBeenCalledWith('personal')
    expect($connection.get()?.profile).toBe('personal')
  })

  it('T5-P0-5c: softSwitch and HMR survivor preserve primaryProfile while rail-switched to a secondary', async () => {
    const desktop = fakeDesktop()
    desktop.profile.get = vi.fn(async () => ({ profile: 'work' }))
    ;(window as { hermesDesktop?: unknown }).hermesDesktop = desktop

    const handleGatewayEvent = vi.fn()
    const { unmount } = render(<Harness handleGatewayEvent={handleGatewayEvent} />)
    await flushAsync()

    await act(async () => {
      const switchPromise = ensureGatewayForProfile('personal')
      await vi.advanceTimersByTimeAsync(0)
      await switchPromise
    })

    $activeGatewayProfile.set('personal')

    // Soft switch restores primary 'work' and subsequent socket events carry 'work'.
    act(() => connectionApplied?.())
    await flushAsync()

    expect($activeGatewayProfile.get()).toBe('work')
    const reopenedSocket = FakeWebSocket.instances.at(-1)!
    act(() => {
      reopenedSocket.emitRpcEvent({ type: 'skin.changed', session_id: '', payload: {} })
    })
    expect(handleGatewayEvent).toHaveBeenCalledWith(expect.objectContaining({ type: 'skin.changed', profile: 'work' }))

    // Even if rail-switched to 'personal' again before HMR unmount, survivor preserves 'work'.
    await act(async () => {
      const switchPromise = ensureGatewayForProfile('personal')
      await vi.advanceTimersByTimeAsync(0)
      await switchPromise
    })
    $activeGatewayProfile.set('personal')

    unmount()
    const survivor = takeGatewaySurvivor()
    expect(survivor?.profile).toBe('work')
    survivor?.gateway.close()
  })

  it('T5-P0-6a: keeps secondary socket open for unlisted busy or needsInput session states absent from $sessions', async () => {
    render(<Harness />)
    await flushAsync()

    // Open secondary socket for 'work', then return active focus to 'default'.
    await act(async () => {
      const switchPromise = ensureGatewayForProfile('work')
      await vi.advanceTimersByTimeAsync(0)
      await switchPromise
    })

    const workSocket = FakeWebSocket.instances[1]
    expect(workSocket).toBeDefined()
    expect(workSocket.readyState).toBe(FakeWebSocket.OPEN)

    // Unlisted ⌘T / unpaginated / compression-rotated session (NOT in $sessions).
    act(() => {
      publishSessionState('rt-unlisted', {
        ...createClientSessionState('unlisted-tab', [], 'work'),
        busy: true
      })
    })

    await act(async () => {
      await ensureGatewayForProfile('default')
      $activeGatewayProfile.set('default')
    })

    // 'work' must stay open because $liveSessionProfiles includes 'work'.
    expect(workSocket.readyState).toBe(FakeWebSocket.OPEN)

    // Transition to idle but needsInput: true -> still kept open.
    act(() => {
      publishSessionState('rt-unlisted', {
        ...createClientSessionState('unlisted-tab', [], 'work'),
        busy: false,
        needsInput: true
      })
    })
    expect(workSocket.readyState).toBe(FakeWebSocket.OPEN)

    // Once both busy and needsInput clear, secondary socket is pruned/closed.
    act(() => {
      publishSessionState('rt-unlisted', {
        ...createClientSessionState('unlisted-tab', [], 'work'),
        busy: false,
        needsInput: false
      })
    })
    expect(workSocket.readyState).toBe(FakeWebSocket.CLOSED)
  })

  it('T5-P0-6b: primary "work" is never pruned while secondary "default" is pruned once idle', async () => {
    const desktop = fakeDesktop()
    desktop.profile.get = vi.fn(async () => ({ profile: 'work' }))
    ;(window as { hermesDesktop?: unknown }).hermesDesktop = desktop

    render(<Harness />)
    await flushAsync()

    const primaryWorkSocket = FakeWebSocket.instances[0]

    await act(async () => {
      const switchPromise = ensureGatewayForProfile('default')
      await vi.advanceTimersByTimeAsync(0)
      await switchPromise
    })
    const secondaryDefaultSocket = FakeWebSocket.instances[1]

    act(() => {
      publishSessionState('rt-def', {
        ...createClientSessionState('def-1', [], 'default'),
        busy: true
      })
    })

    await act(async () => {
      const switchPromise = ensureGatewayForProfile('personal')
      await vi.advanceTimersByTimeAsync(0)
      await switchPromise
      $activeGatewayProfile.set('personal')
    })

    expect(primaryWorkSocket.readyState).toBe(FakeWebSocket.OPEN)
    expect(secondaryDefaultSocket.readyState).toBe(FakeWebSocket.OPEN)

    act(() => {
      publishSessionState('rt-def', {
        ...createClientSessionState('def-1', [], 'default'),
        busy: false
      })
    })

    expect(secondaryDefaultSocket.readyState).toBe(FakeWebSocket.CLOSED)
    expect(primaryWorkSocket.readyState).toBe(FakeWebSocket.OPEN)
  })

  it('T5-P1-6: softSwitch clears tile runtime bindings and attemptReconnect invokes onReconnect', async () => {
    const beforeConnectionSwitch = vi.fn()
    const onReconnect = vi.fn()
    render(<Harness beforeConnectionSwitch={beforeConnectionSwitch} onReconnect={onReconnect} />)
    await flushAsync()

    $sessionTiles.set([{ storedSessionId: 'tile-1', runtimeId: 'old-rt' }])

    act(() => connectionApplied?.())
    expect(beforeConnectionSwitch).toHaveBeenCalledTimes(1)
    expect($sessionTiles.get()).toEqual([{ storedSessionId: 'tile-1' }])
    await flushAsync()
    expect($gatewayState.get()).toBe('open')

    $sessionTiles.set([{ storedSessionId: 'tile-1', runtimeId: 'rt-before-drop' }])
    act(() => FakeWebSocket.instances.at(-1)!.drop())
    await flushAsync()
    await advanceBackoff()

    expect(onReconnect).toHaveBeenCalledTimes(1)
    expect($sessionTiles.get()).toEqual([{ storedSessionId: 'tile-1' }])
  })
})
