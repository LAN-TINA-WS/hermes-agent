import { atom } from 'nanostores'

import { translateNow } from '@/i18n'
import { type ClientWakeCaptureHandle, startClientWakeCapture } from '@/lib/wake-client-capture'
import { $gateway } from '@/store/gateway'

// "Hey Hermes" wake-word listener state for the composer toggle. The gateway is
// the single source of truth (the listener lives in the backend and is shared
// with the TUI under a single-owner mic lease); this atom is the renderer's
// cache of that truth, refreshed from every wake.* RPC response we see.

export type WakeNoticeCode =
  | 'arming'
  | 'client_mic_failed'
  | 'disabled'
  | 'disabled_for_surface'
  | 'not_owner'
  | 'owned'
  | 'unavailable'

export interface WakeWordState {
  /** Wake word can run at all (deps + mic + key). With `enabled` false too, hides the toggle. */
  available: boolean
  /** Config truth (wake_word.enabled) — keeps the ear mounted through transient refusals. */
  enabled: boolean
  /** The listener is armed and owned by this surface. */
  listening: boolean
  /** Last failure reason/hint (start refused, unavailable, …) for the tooltip. */
  notice: string
  /** Structured code for localizable built-in notices (null when raw backend hint/error). */
  noticeCode: WakeNoticeCode | null
  /** A toggle RPC is in flight — guards double-clicks. */
  pending: boolean
  /** Human-facing wake phrase, e.g. "hey hermes". */
  phrase: string
}

const INITIAL_WAKE_WORD_STATE: WakeWordState = {
  available: false,
  enabled: false,
  listening: false,
  notice: '',
  noticeCode: null,
  pending: false,
  phrase: ''
}

export const $wakeWord = atom<WakeWordState>(INITIAL_WAKE_WORD_STATE)

/** Active client mic stream for remote wake (capture: client). */
let clientCapture: ClientWakeCaptureHandle | null = null
/** Monotonic generation token guarding async `startClientWakeCapture` against
 *  interleaved stop/restart calls so stale mic streams are stopped immediately. */
let captureGen = 0
let lastClientCaptureParams: { frameLength?: number } | null = null

/** Stop client-side PCM capture (also called on wake.detected before voice). */
export function stopClientCapture(): void {
  captureGen += 1
  clientCapture?.stop()
  clientCapture = null
  lastClientCaptureParams = null
}

/** Restart active client capture (e.g. after switching the browser microphone). */
export async function restartClientCaptureIfActive(): Promise<void> {
  if (!clientCapture || !lastClientCaptureParams) {
    return
  }

  const params = lastClientCaptureParams
  await maybeStartClientCapture({
    capture: 'client',
    frame_length: params.frameLength,
    started: true
  })
}

async function maybeStartClientCapture(result: WakeStartResponse | null | undefined): Promise<void> {
  stopClientCapture()

  if (!result?.started) {
    return
  }

  const mode = (result.capture || '').toLowerCase()

  if (mode !== 'client' && mode !== 'remote' && mode !== 'external') {
    return
  }

  const gen = ++captureGen

  try {
    const handle = await startClientWakeCapture({
      frameLength: result.frame_length,
      request: gatewayRequester
    })

    if (gen !== captureGen) {
      handle.stop()

      return
    }

    clientCapture = handle
    lastClientCaptureParams = { frameLength: result.frame_length }
  } catch (error) {
    if (gen !== captureGen) {
      return
    }

    const current = $wakeWord.get()
    const hasMessage = error instanceof Error && Boolean(error.message)
    $wakeWord.set({
      ...current,
      listening: false,
      notice: hasMessage ? error.message : translateNow('storeNotices.wakeWord.openMicFailed'),
      noticeCode: hasMessage ? null : 'client_mic_failed',
      pending: false
    })

    // Best-effort: release server lease if client mic failed.
    try {
      await gatewayRequester('wake.stop', {})
    } catch {
      // ignore
    }
  }
}

export interface WakeStatusResponse {
  /** Armed but the selected backend input delivers only silence. */
  audio_silent?: boolean
  available?: boolean
  /** local | client | auto — where PCM is captured. */
  capture?: string
  configured_surface?: string
  /** Config truth (wake_word.enabled) — drives post-voice re-arm. */
  enabled?: boolean
  frame_length?: number
  hint?: string
  input_device?: WakeInputDeviceStatus
  listening?: boolean
  local_input_available?: boolean
  owned_by_caller?: boolean
  owner_surface?: string | null
  phrase?: string
  provider?: string
  sample_rate?: number
}

export interface WakeStartResponse {
  capture?: string
  enabled_persisted?: boolean
  frame_length?: number
  hint?: string
  owner_surface?: string | null
  phrase?: string
  provider?: string
  reason?: string
  sample_rate?: number
  started?: boolean
}

export interface WakeStopResponse {
  disabled_persisted?: boolean
  reason?: string | null
  stopped?: boolean
}

export interface WakeInputDeviceStatus {
  default_samplerate?: number
  error?: string
  hostapi?: string
  hostapi_index?: number
  max_input_channels?: number
  name?: string
  selector?: number | string | null
}

export interface WakeInputDeviceInfo {
  channels: number
  default_samplerate: number
  hostapi: string
  index: number
  is_default: boolean
  name: string
  recommended_16k: boolean
  selector: string
}

export interface WakeDevicesResponse {
  configured?: number | string | null
  current?: WakeInputDeviceStatus
  devices?: WakeInputDeviceInfo[]
}

/** Minimal requester shape — satisfied by both `useGatewayRequest`'s
 *  `requestGateway` and the `$gateway` instance wrapper below. */
export type WakeRequester = <T>(method: string, params?: Record<string, unknown>) => Promise<T>

// First-use wake.start lazy-installs the detection engine (onnxruntime is a
// large wheel) — that legitimately takes minutes. The default 30s WS timeout
// fired mid-install, leaving a dead button that went blue on its own later.
const WAKE_START_TIMEOUT_MS = 180_000

const gatewayRequester: WakeRequester = async <T>(method: string, params: Record<string, unknown> = {}) => {
  const gateway = $gateway.get()

  if (!gateway) {
    throw new Error(translateNow('storeNotices.wakeWord.gatewayUnavailable'))
  }

  return method === 'wake.start'
    ? gateway.request<T>(method, params, WAKE_START_TIMEOUT_MS)
    : gateway.request<T>(method, params)
}

// Friendly text for the gateway's wake refusal codes (mirrors the TUI's
// START_REASON_TEXT). Unknown codes fall through raw so new server-side
// codes stay visible instead of silently disappearing.
const REASON_I18N_KEY: Record<string, string> = {
  disabled: 'storeNotices.wakeWord.clickToEnable',
  disabled_for_surface: 'storeNotices.wakeWord.scopedOtherSurface',
  not_owner: 'storeNotices.wakeWord.ownedByOtherSurface',
  owned: 'storeNotices.wakeWord.ownedByOtherSurface',
  unavailable: 'storeNotices.wakeWord.unavailable'
}

const noticeFrom = (
  result: { hint?: string; reason?: string | null } | null | undefined
): { notice: string; noticeCode: WakeNoticeCode | null } => {
  const hint = result?.hint?.trim()

  if (hint) {
    return { notice: hint, noticeCode: null }
  }

  const reason = result?.reason?.trim()

  if (!reason) {
    return { notice: '', noticeCode: null }
  }

  if (reason in REASON_I18N_KEY) {
    return {
      notice: translateNow(REASON_I18N_KEY[reason]!),
      noticeCode: reason as WakeNoticeCode
    }
  }

  return { notice: reason, noticeCode: null }
}

/** Sync the atom from a `wake.status` payload (mount / gateway-ready). */
export function applyWakeStatus(status: WakeStatusResponse | null | undefined): void {
  const current = $wakeWord.get()
  const listening = Boolean(status?.listening)

  // If the backend stopped listening (e.g. another surface claimed ownership,
  // config disabled, or engine failed), tear down any local client mic stream.
  if (!listening) {
    stopClientCapture()
  }

  // "Armed but deaf" keeps its input-device hint visible in the tooltip even
  // though the toggle shows listening.
  const silent = Boolean(status?.audio_silent)
  const resolved = listening && !silent ? { notice: '', noticeCode: null } : noticeFrom(status)

  // Preserve an explicit error notice (e.g. from a just-failed restart/toggle)
  // when a subsequent status refresh returns no hint while still not listening.
  const preserveError =
    !listening &&
    !resolved.notice &&
    Boolean(current.notice) &&
    current.noticeCode !== 'arming' &&
    current.noticeCode !== 'disabled'

  $wakeWord.set({
    ...current,
    available: Boolean(status?.available),
    enabled: Boolean(status?.enabled),
    listening,
    notice: preserveError ? current.notice : resolved.notice,
    noticeCode: preserveError ? current.noticeCode : resolved.noticeCode,
    phrase: status?.phrase?.trim() || current.phrase
  })
}

/** Sync the atom from a `wake.start` response. A `{started:false, reason}`
 *  refusal keeps the toggle off and surfaces the reason as the tooltip. */
export function applyWakeStartResult(result: WakeStartResponse | null | undefined): void {
  const current = $wakeWord.get()

  if (result?.started) {
    $wakeWord.set({
      ...current,
      available: true,
      enabled: true,
      listening: true,
      notice: '',
      noticeCode: null,
      pending: false,
      phrase: result.phrase?.trim() || current.phrase
    })
    void maybeStartClientCapture(result)

    return
  }

  stopClientCapture()
  const resolved = noticeFrom(result)

  $wakeWord.set({
    ...current,
    // The backend probes requirements on start; an explicit "unavailable"
    // refusal means the feature can't run here right now. Keep `enabled`
    // (config truth) as-is so the button stays mounted through transient
    // refusals instead of vanishing mid-session.
    available: result?.reason === 'unavailable' ? false : current.available,
    listening: false,
    notice: resolved.notice,
    noticeCode: resolved.noticeCode,
    pending: false
  })
}

/** Sync the atom from a `wake.stop` response. `{stopped:false, reason:'not_owner'}`
 *  still means WE are not listening, so the toggle lands on off either way. */
export function applyWakeStopResult(result: WakeStopResponse | null | undefined): void {
  const current = $wakeWord.get()
  const resolved = result?.stopped ? { notice: '', noticeCode: null } : noticeFrom(result)

  stopClientCapture()
  $wakeWord.set({
    ...current,
    enabled: result?.disabled_persisted ? false : current.enabled,
    listening: false,
    notice: resolved.notice,
    noticeCode: resolved.noticeCode,
    pending: false
  })
}

/**
 * Gateway-ready sync + auto-arm (wiring.tsx). Queries `wake.status` first so
 * the button knows availability/phrase even when arming is refused, then arms
 * the listener for this surface exactly like the historical auto-arm did.
 * Best-effort: a gateway without the wake.* methods leaves the atom at its
 * hidden default.
 */
export async function armWakeWord(request: WakeRequester = gatewayRequester): Promise<void> {
  try {
    const status = await request<WakeStatusResponse>('wake.status', {
      client_capture: true,
      surface: 'gui'
    })

    applyWakeStatus(status)

    if (!status?.available || status.listening) {
      // Armed already (e.g. another surface/restart) — reattach feeder if client.
      if (status?.listening) {
        const mode = (status.capture || '').toLowerCase()

        if (mode === 'client' || mode === 'remote' || mode === 'external') {
          void maybeStartClientCapture({
            started: true,
            capture: 'client',
            frame_length: status.frame_length ?? 1280
          })
        }
      }

      return
    }

    const result = await request<WakeStartResponse>('wake.start', {
      surface: 'gui',
      client_capture: true
    })

    applyWakeStartResult(result)
  } catch {
    // Older backends / transient failures — keep whatever we last knew.
  }
}

/** The composer button's click handler: stop when listening, start otherwise. */
export async function toggleWakeWord(request: WakeRequester = gatewayRequester): Promise<void> {
  const state = $wakeWord.get()

  if (state.pending) {
    return
  }

  $wakeWord.set({
    ...state,
    // First arm may lazy-install the detection engine — say so instead of
    // freezing a silent disabled button for the duration.
    notice: state.listening ? '' : translateNow('storeNotices.wakeWord.armingInstall'),
    noticeCode: state.listening ? null : 'arming',
    pending: true
  })

  try {
    if (state.listening) {
      applyWakeStopResult(await request<WakeStopResponse>('wake.stop', { persist: true }))
    } else {
      // persist: true — a deliberate click is consent, so the backend flips
      // wake_word.enabled in config.yaml (on/off) and the choice sticks for
      // future sessions. Auto-arm (armWakeWord) never passes it.
      applyWakeStartResult(
        await request<WakeStartResponse>('wake.start', {
          persist: true,
          surface: 'gui',
          client_capture: true
        })
      )
    }
  } catch (error) {
    const current = $wakeWord.get()

    $wakeWord.set({
      ...current,
      notice: error instanceof Error ? error.message : String(error),
      noticeCode: null,
      pending: false
    })
  }
}

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))

/**
 * Post-voice-turn reconcile: the wake word is a persistent setting, so ending a
 * voice conversation must land the listener back where config says it belongs.
 * `wake.resume` alone isn't enough — the mic can still be held by the just-torn
 * -down WebRTC capture, and a fire-and-forget resume that loses that race left
 * the ear silently off until the user re-toggled. Resume, then verify against
 * `wake.status` (config `enabled` is the authority) and re-arm, with a couple
 * of spaced retries to ride out mic-release latency. Never passes `persist` —
 * this is a passive path and must not flip config.
 */
export async function resumeWakeAfterVoice(request: WakeRequester = gatewayRequester): Promise<void> {
  try {
    await request('wake.resume', {})
  } catch {
    // Older backend without wake.* — nothing to reconcile.
    return
  }

  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const status = await request<WakeStatusResponse>('wake.status', {
        client_capture: true,
        surface: 'gui'
      })

      applyWakeStatus(status)

      // Config says off (or the feature can't run) — off is the correct rest
      // state. A user /wake off during the voice turn stays respected.
      if (!status?.enabled || !status.available) {
        return
      }

      if (status.listening) {
        // Server lease is still armed (e.g. wake.resume after voice).
        // Client PCM was stopped on wake.detected — reattach if needed.
        const mode = (status.capture || '').toLowerCase()

        if (mode === 'client' || mode === 'remote' || mode === 'external') {
          void maybeStartClientCapture({
            started: true,
            capture: 'client',
            frame_length: status.frame_length ?? 1280
          })
        }

        return
      }

      const started = await request<WakeStartResponse>('wake.start', {
        surface: 'gui',
        client_capture: true
      })

      applyWakeStartResult(started)

      if (started?.started) {
        return
      }

      // Another surface holds the mic lease — theirs to keep.
      if (started?.reason === 'owned') {
        return
      }
    } catch {
      // Transient (mic still releasing) — fall through to the next attempt.
    }

    await sleep(1500)
  }
}

/** Query available backend PortAudio input devices for wake-word selection. */
export async function fetchWakeInputDevices(
  request: WakeRequester = gatewayRequester
): Promise<WakeDevicesResponse | null> {
  try {
    return await request<WakeDevicesResponse>('wake.devices', {})
  } catch {
    return null
  }
}

/** Refresh the live wake-word status from the gateway. */
export async function refreshWakeStatus(
  request: WakeRequester = gatewayRequester
): Promise<WakeStatusResponse | null> {
  try {
    const status = await request<WakeStatusResponse>('wake.status', {
      client_capture: true,
      surface: 'gui'
    })

    applyWakeStatus(status)

    return status
  } catch {
    return null
  }
}

/** Restart the active wake-word listener after config edits (mic/phrase/provider). */
export async function restartWakeWord(request: WakeRequester = gatewayRequester): Promise<void> {
  const state = $wakeWord.get()

  if (state.pending) {
    return
  }

  $wakeWord.set({
    ...state,
    notice: translateNow('storeNotices.wakeWord.armingInstall'),
    noticeCode: 'arming',
    pending: true
  })

  try {
    stopClientCapture()

    const result = await request<WakeStartResponse>('wake.start', {
      client_capture: true,
      persist: true,
      restart: true,
      surface: 'gui'
    })

    applyWakeStartResult(result)
  } catch (error) {
    const current = $wakeWord.get()

    $wakeWord.set({
      ...current,
      listening: false,
      notice: error instanceof Error ? error.message : String(error),
      noticeCode: null,
      pending: false
    })
  }
}

/** Test-only reset. */
export function resetWakeWordState(): void {
  stopClientCapture()
  $wakeWord.set(INITIAL_WAKE_WORD_STATE)
}
