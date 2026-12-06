import { atom } from 'nanostores'

import { persistString, storedString } from '@/lib/storage'

import { notifyError } from './notifications'
import { $currentFastMode, $currentReasoningEffort, setCurrentFastMode, setCurrentReasoningEffort } from './session'
import { $sessionStates, sessionTileDelegate } from './session-states'

const STORAGE_KEY = 'hermes.desktop.model-presets'

/** Per-model reasoning/fast preset, remembered globally across sessions and
 *  re-applied to the session whenever that model is selected. Unset dimensions
 *  fall back to the Hermes default (medium effort, no fast). */
export interface ModelPreset {
  effort?: string
  fast?: boolean
}

type RequestGateway = <T>(method: string, params?: Record<string, unknown>) => Promise<T>

/** Stable `provider::model` key (matches the visibility-store format). */
export const modelPresetKey = (provider: string, model: string): string => `${provider}::${model}`

function load(): Record<string, ModelPreset> {
  const raw = storedString(STORAGE_KEY)

  if (!raw) {
    return {}
  }

  try {
    const parsed = JSON.parse(raw)

    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, ModelPreset>) : {}
  } catch {
    return {}
  }
}

export const $modelPresets = atom<Record<string, ModelPreset>>(load())

export function getModelPreset(provider: string, model: string): ModelPreset {
  return $modelPresets.get()[modelPresetKey(provider, model)] ?? {}
}

/** Merge a partial preset for one model and persist. */
export function setModelPreset(provider: string, model: string, patch: ModelPreset): void {
  const key = modelPresetKey(provider, model)
  const next = { ...$modelPresets.get(), [key]: { ...$modelPresets.get()[key], ...patch } }

  $modelPresets.set(next)
  persistString(STORAGE_KEY, JSON.stringify(next))
}

/** Apply a model's preset to the composer, then push it to a live session.
 *  `undefined` skips that dimension; values are capability-gated upstream.
 *  Without a session the local draft still needs the preset, but must not call
 *  `config.set`: that falls back to persistent profile config when no session
 *  matches and would rewrite the user's defaults.
 *
 *  `primary: false` scopes the optimistic write to the tile's session slice —
 *  a tile's picker must not clobber the primary composer's effort/fast. */
export async function applyModelPreset(
  { effort, fast }: ModelPreset,
  ctx: { failMessage: string; primary?: boolean; request: RequestGateway; sessionId: null | string }
): Promise<void> {
  const isPrimary = ctx.primary ?? true
  const prevPrimaryEffort = isPrimary ? $currentReasoningEffort.get() : undefined
  const prevPrimaryFast = isPrimary ? $currentFastMode.get() : undefined
  const prevRuntimeState = ctx.sessionId ? $sessionStates.get()[ctx.sessionId] : undefined
  const prevRuntimeEffort = prevRuntimeState?.reasoningEffort ?? prevPrimaryEffort ?? ''
  const prevRuntimeFast = prevRuntimeState?.fast ?? prevPrimaryFast ?? false

  if (isPrimary) {
    if (effort !== undefined) {
      setCurrentReasoningEffort(effort)
    }

    if (fast !== undefined) {
      setCurrentFastMode(fast)
    }
  }

  // Patch `$sessionStates[sessionId]` for primary sessions too (not only tiles):
  // `PRIMARY_SESSION_VIEW.$reasoningEffort` / `.$fast` read the runtime slice
  // when one exists, and when `agent is None` the gateway does not emit
  // `session.info` to reflect the change back.
  if (ctx.sessionId && (effort !== undefined || fast !== undefined)) {
    sessionTileDelegate()?.updateSession(ctx.sessionId, state => ({
      ...state,
      ...(effort !== undefined ? { reasoningEffort: effort } : {}),
      ...(fast !== undefined ? { fast } : {})
    }))
  }

  if (!ctx.sessionId) {
    return
  }

  let effortApplied = false

  try {
    if (effort !== undefined) {
      await ctx.request('config.set', { key: 'reasoning', session_id: ctx.sessionId, value: effort })
      effortApplied = true
    }

    if (fast !== undefined) {
      await ctx.request('config.set', { key: 'fast', session_id: ctx.sessionId, value: fast ? 'fast' : 'normal' })
    }
  } catch (err) {
    const rollbackEffort = effort !== undefined && !effortApplied
    const rollbackFast = fast !== undefined

    if (isPrimary) {
      if (rollbackEffort && prevPrimaryEffort !== undefined) {
        setCurrentReasoningEffort(prevPrimaryEffort)
      }

      if (rollbackFast && prevPrimaryFast !== undefined) {
        setCurrentFastMode(prevPrimaryFast)
      }
    }

    if (rollbackEffort || rollbackFast) {
      sessionTileDelegate()?.updateSession(ctx.sessionId, state => ({
        ...state,
        ...(rollbackEffort ? { reasoningEffort: prevRuntimeEffort } : {}),
        ...(rollbackFast ? { fast: prevRuntimeFast } : {})
      }))
    }

    notifyError(err, ctx.failMessage)
  }
}
