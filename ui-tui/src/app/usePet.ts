import { useStdout } from '@hermes/ink'
import { useStore } from '@nanostores/react'
import { useCallback, useEffect, useRef, useState } from 'react'

import type { PetGrid } from '../components/petSprite.js'
import { asRpcResult } from '../lib/rpc.js'

import { useGateway } from './gatewayContext.js'
import { $overlayState, getOverlayState } from './overlayStore.js'
import { $petFlash } from './petFlashStore.js'
import { $turnState } from './turnStore.js'
import { $uiSessionId, $uiState, getUiState } from './uiStore.js'
import { $configMtime } from './useConfigSync.js'

export type PetState = 'idle' | 'wave' | 'run' | 'failed' | 'review' | 'jump' | 'waiting'

interface PetActivity {
  busy: boolean
  toolRunning: boolean
  reasoning: boolean
  awaitingInput: boolean
}

/**
 * Resolve the animation state — mirrors `agent.pet.state.derive_pet_state`
 * (and the desktop's `derivePetState`) so all surfaces agree. `awaitingInput`
 * (a clarify/approval blocking on the user) outranks the in-flight signals
 * because the turn is paused on you, not working.
 */
export function derivePetState({ busy, toolRunning, reasoning, awaitingInput }: PetActivity): PetState {
  if (awaitingInput) {
    return 'waiting'
  }

  if (toolRunning) {
    return 'run'
  }

  if (reasoning) {
    return 'review'
  }

  if (busy) {
    return 'run'
  }

  return 'idle'
}

// The overlays that mean "the agent is blocked on the user" (vs. user-toggled
// pickers like model/sessions, which aren't the agent waiting).
function isAwaitingInput(): boolean {
  const o = getOverlayState()

  return Boolean(o.clarify || o.approval || o.sudo || o.secret || o.confirm)
}

// A kitty Unicode-placeholder frame set: a static placeholder grid (painted by
// Ink in the image-id color) plus per-frame transmit escapes written straight
// to the terminal out-of-band.
interface KittyView {
  color: string
  placeholder: string[]
}

interface PetCellsResult {
  color?: string
  enabled?: boolean
  frameMs?: number
  // unicode mode: cell grids; kitty mode: transmit-escape strings.
  frames?: PetGrid[] | string[]
  graphics?: string
  imageId?: number
  placeholder?: string[]
  scale?: number
  slug?: string
  state?: string
}

type CacheEntry =
  | { kind: 'cells'; frameMs: number; frames: PetGrid[] }
  | { kind: 'kitty'; frameMs: number; frames: string[]; placeholder: string[]; color: string }

const FRAME_MS = 160
const MIN_FRAME_MS = 16
const POLL_MS = 2500

const sanitizeFrameMs = (raw?: number): number =>
  typeof raw === 'number' && Number.isFinite(raw) && raw >= MIN_FRAME_MS ? raw : FRAME_MS

// Only the standalone TUI owns a real terminal it can splat image escapes into;
// when piped (or running under the dashboard PTY the gateway resolves to
// half-blocks anyway) we never ask for graphics.
const IS_TTY = Boolean(process.stdout?.isTTY)

export interface PetRender {
  enabled: boolean
  grid: PetGrid | null
  kitty: KittyView | null
}

/**
 * Drives the TUI pet. Fetches each (slug, state)'s frames via the `pet.cells`
 * RPC (cached) and animates the frame index. Two render paths:
 *
 * - **kitty** (Ghostty/kitty): the engine returns a static placeholder grid +
 *   per-frame transmit escapes. We paint the placeholder with Ink and write the
 *   current frame's escape to the terminal out-of-band, so the image animates
 *   underneath without Ink ever repainting.
 * - **cells** (everywhere else): truecolor half-block grids painted by Ink.
 *
 * A steady poll keeps it reactive to config changes made elsewhere (`/pet`, the
 * picker, `hermes pets select`) so adopting/switching/disabling takes effect
 * live. The frame cache is keyed by `slug:state` so a switch re-pulls cleanly.
 */
export function usePet(): PetRender {
  const { gw } = useGateway()
  const { write } = useStdout()
  const sid = useStore($uiSessionId)
  const configMtime = useStore($configMtime)
  const [enabled, setEnabled] = useState(false)
  const [pollPaused, setPollPaused] = useState(false)
  const [grid, setGrid] = useState<PetGrid | null>(null)
  const [kitty, setKitty] = useState<KittyView | null>(null)

  const cache = useRef<Map<string, CacheEntry>>(new Map())
  const slugRef = useRef('')
  const scaleRef = useRef(0)
  const imageIdRef = useRef(0)
  const stateRef = useRef<PetState>('idle')
  const frameRef = useRef(0)
  const mountedRef = useRef(true)
  const inFlightRef = useRef(false)
  const pendingStateRef = useRef<PetState | null>(null)
  const prevPetPickerRef = useRef(getOverlayState().petPicker)

  const [petState, setPetState] = useState<PetState>('idle')

  useEffect(() => {
    mountedRef.current = true

    return () => {
      mountedRef.current = false
    }
  }, [])

  // Recompute the desired state on every turn/ui/flash change. A transient
  // flash (wave/jump/failed) wins until it expires; a timer re-runs at expiry.
  useEffect(() => {
    let expiry: ReturnType<typeof setTimeout> | undefined

    const apply = (next: PetState) => {
      if (next !== stateRef.current) {
        stateRef.current = next
        frameRef.current = 0
        setPetState(next)
      }
    }

    const recompute = () => {
      clearTimeout(expiry)

      const flash = $petFlash.get()
      const now = Date.now()

      if (flash && now < flash.until) {
        apply(flash.state)
        expiry = setTimeout(recompute, flash.until - now)

        return
      }

      const turn = $turnState.get()
      const ui = $uiState.get()

      apply(
        derivePetState({
          awaitingInput: isAwaitingInput(),
          busy: ui.busy,
          reasoning: turn.reasoningActive,
          toolRunning: turn.tools.length > 0
        })
      )
    }

    recompute()
    const unsubTurn = $turnState.listen(recompute)
    const unsubUi = $uiState.listen(recompute)
    const unsubFlash = $petFlash.listen(recompute)
    const unsubOverlay = $overlayState.listen(recompute)

    return () => {
      clearTimeout(expiry)
      unsubTurn()
      unsubUi()
      unsubFlash()
      unsubOverlay()
    }
  }, [])

  // Free the terminal-side image when the pet goes away or the hook unmounts.
  const releaseKitty = useCallback(() => {
    if (imageIdRef.current) {
      try {
        write(`\x1b_Ga=d,d=i,i=${imageIdRef.current},q=2\x1b\\`)
      } catch {
        // best-effort cleanup
      }

      imageIdRef.current = 0
    }
  }, [write])

  // Fetch + cache one (slug, state). `pet.cells` resolves the active pet from
  // config, so its `slug`/`enabled` are the source of truth. Calls `gw.request`
  // quietly (never `rpc()`) and only while a live session (`ui.sid`) exists so
  // a crashed/down gateway never spams transcript errors or bypasses the
  // crash-recovery budget.
  const sync = useCallback(
    async (state: PetState) => {
      if (!mountedRef.current || !getUiState().sid) {
        return
      }

      if (inFlightRef.current) {
        pendingStateRef.current = state

        return
      }

      inFlightRef.current = true

      try {
        const res = asRpcResult<PetCellsResult>(
          await gw.request<PetCellsResult>('pet.cells', { graphics: IS_TTY, state })
        )

        if (!mountedRef.current || !getUiState().sid || !res) {
          return
        }

        if (!res.enabled) {
          releaseKitty()
          slugRef.current = ''
          scaleRef.current = 0
          cache.current.clear()
          pendingStateRef.current = null
          setGrid(null)
          setKitty(null)
          setEnabled(false)
          setPollPaused(true)

          return
        }

        const slug = res.slug ?? ''
        const scale = res.scale ?? 0
        const frameMs = sanitizeFrameMs(res.frameMs)

        // A switch OR a live `/pet scale` change invalidates the cached frames
        // (they're rendered at the old size), so the steady poll repaints at the
        // new scale without a restart.
        if (slug !== slugRef.current || (scale > 0 && scale !== scaleRef.current)) {
          releaseKitty()
          slugRef.current = slug
          scaleRef.current = scale
          cache.current.clear()
          frameRef.current = 0
        }

        if (res.graphics === 'kitty' && res.frames?.length && res.placeholder?.length) {
          imageIdRef.current = res.imageId ?? 0
          cache.current.set(`${slug}:${state}`, {
            color: res.color ?? '#000001',
            frameMs,
            frames: res.frames as string[],
            kind: 'kitty',
            placeholder: res.placeholder
          })
        } else if (res.frames?.length) {
          cache.current.set(`${slug}:${state}`, {
            frameMs,
            frames: res.frames as PetGrid[],
            kind: 'cells'
          })
        }

        setPollPaused(false)
        setEnabled(true)
      } catch {
        // cosmetic — ignore RPC failures silently
      } finally {
        inFlightRef.current = false

        const pending = pendingStateRef.current
        pendingStateRef.current = null

        if (
          pending &&
          pending !== state &&
          mountedRef.current &&
          getUiState().sid &&
          !cache.current.has(`${slugRef.current}:${pending}`)
        ) {
          void sync(pending)
        }
      }
    },
    [gw, releaseKitty]
  )

  // Re-probe once whenever a live session connects or config.yaml mtime bumps
  // (e.g. user adopted/switched/enabled a pet externally or via `/pet`).
  useEffect(() => {
    if (!sid) {
      return
    }

    void sync(stateRef.current)
  }, [configMtime, sid, sync])

  // Also re-probe immediately when the PetPicker overlay closes so a freshly
  // adopted/disabled pet reflects without waiting for the 5s mtime poll.
  useEffect(
    () =>
      $overlayState.listen(overlay => {
        const wasOpen = prevPetPickerRef.current
        prevPetPickerRef.current = overlay.petPicker

        if (wasOpen && !overlay.petPicker && getUiState().sid) {
          void sync(stateRef.current)
        }
      }),
    [sync]
  )

  // Pull frames whenever the state changes (if not already cached for the
  // active pet), plus a steady poll ONLY while a session is live and pet is
  // not known-disabled.
  useEffect(() => {
    if (!sid || pollPaused) {
      return
    }

    if (!cache.current.has(`${slugRef.current}:${petState}`)) {
      void sync(petState)
    }

    const timer = setInterval(() => void sync(stateRef.current), POLL_MS)

    return () => clearInterval(timer)
  }, [petState, pollPaused, sid, sync])

  useEffect(() => releaseKitty, [releaseKitty])

  // Animation timer — self-scheduled timeout so each state honors its own
  // `entry.frameMs` dynamically even as new frame sets load into the cache.
  useEffect(() => {
    if (!enabled) {
      return
    }

    let timer: ReturnType<typeof setTimeout> | undefined
    let stopped = false

    const schedule = (delayMs: number) => {
      if (stopped) {
        return
      }

      timer = setTimeout(tick, sanitizeFrameMs(delayMs))
    }

    const tick = () => {
      if (stopped) {
        return
      }

      const entry = cache.current.get(`${slugRef.current}:${stateRef.current}`)

      if (!entry?.frames.length) {
        schedule(FRAME_MS)

        return // keep the last frame painted while the new state loads
      }

      const idx = frameRef.current % entry.frames.length
      frameRef.current = idx + 1

      if (entry.kind === 'kitty') {
        // Transmit this frame's image under the shared id; the static
        // placeholder cells (set below) render it. No Ink repaint needed.
        try {
          write(entry.frames[idx] ?? '')
        } catch {
          // ignore transmit failures
        }

        setGrid(null)
        setKitty(prev =>
          prev && prev.color === entry.color && prev.placeholder === entry.placeholder
            ? prev
            : { color: entry.color, placeholder: entry.placeholder }
        )
        schedule(entry.frameMs)

        return
      }

      setKitty(null)
      setGrid(entry.frames[idx] ?? null)
      schedule(entry.frameMs)
    }

    tick()

    return () => {
      stopped = true
      clearTimeout(timer)
    }
  }, [enabled, petState, write])

  return { enabled, grid, kitty }
}
