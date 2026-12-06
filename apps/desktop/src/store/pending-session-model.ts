import type { SessionRuntimeInfo } from '@/types/hermes'

export interface PendingSessionModelOverride {
  model: string
  provider: string
}

export interface SyncResumedSessionModelResult {
  applied: boolean
  confirmMessage?: string
  confirmRequired?: boolean
}

const MAX_PENDING_SESSION_MODELS = 32
const pendingSessionModels = new Map<string, PendingSessionModelOverride>()

/** Record a model/provider pick made while a stored session had no live runtime
 *  (e.g. REST transcript fallback, mid-resume, or after `session.reclaimed`).
 *  The next `session.resume` ships it as explicit params and replays
 *  `config.set --session` if an older backend ignores those params. */
export function setPendingSessionModel(
  storedSessionId: null | string | undefined,
  override: PendingSessionModelOverride
): void {
  const id = storedSessionId?.trim()
  const model = override.model.trim()
  const provider = override.provider.trim()

  if (!id || !model) {
    return
  }

  pendingSessionModels.delete(id)
  pendingSessionModels.set(id, { model, provider })

  while (pendingSessionModels.size > MAX_PENDING_SESSION_MODELS) {
    const oldest = pendingSessionModels.keys().next().value

    if (oldest === undefined) {
      break
    }

    pendingSessionModels.delete(oldest)
  }
}

export function getPendingSessionModel(
  storedSessionId: null | string | undefined
): PendingSessionModelOverride | undefined {
  const id = storedSessionId?.trim()

  return id ? pendingSessionModels.get(id) : undefined
}

export function clearPendingSessionModel(...storedSessionIds: Array<null | string | undefined>): void {
  for (const rawId of storedSessionIds) {
    const id = rawId?.trim()

    if (id) {
      pendingSessionModels.delete(id)
    }
  }
}

/** Clear a pending override only if it still matches `expected`, so a newer
 *  pick made while `session.resume` / `config.set` was in flight is preserved. */
export function clearPendingSessionModelIfMatches(
  expected: PendingSessionModelOverride,
  ...storedSessionIds: Array<null | string | undefined>
): void {
  const expectedModel = expected.model.trim()
  const expectedProvider = expected.provider.trim()

  for (const rawId of storedSessionIds) {
    const id = rawId?.trim()

    if (!id) {
      continue
    }

    const current = pendingSessionModels.get(id)

    if (current && current.model === expectedModel && current.provider === expectedProvider) {
      pendingSessionModels.delete(id)
    }
  }
}

export function clearAllPendingSessionModels(): void {
  pendingSessionModels.clear()
}

export function resumeModelOverrideParams(desired: null | PendingSessionModelOverride | undefined): {
  model?: string
  provider?: string
} {
  const model = desired?.model.trim()

  if (!model) {
    return {}
  }

  const provider = desired?.provider.trim()

  return provider ? { model, provider } : { model }
}

export function resumedInfoMatchesModel(
  info: Pick<SessionRuntimeInfo, 'model' | 'provider'> | undefined,
  desired: PendingSessionModelOverride
): boolean {
  const desiredModel = desired.model.trim()

  if (!desiredModel) {
    return true
  }

  const actualModel = typeof info?.model === 'string' ? info.model.trim() : ''

  if (actualModel !== desiredModel) {
    return false
  }

  const desiredProvider = desired.provider.trim()

  if (!desiredProvider) {
    return true
  }

  const actualProvider = typeof info?.provider === 'string' ? info.provider.trim() : ''

  return actualProvider === desiredProvider
}

export function formatSessionModelConfigValue(desired: PendingSessionModelOverride): string {
  const model = desired.model.trim()
  const provider = desired.provider.trim()

  return provider ? `${model} --provider ${provider} --session` : `${model} --session`
}

/** Verify that a resumed runtime is on `desired` model/provider; if the
 *  backend did not honor `session.resume`'s `model`/`provider` params (e.g. an
 *  older gateway or a pick made mid-resume), replay `config.set --session`. */
export async function syncResumedSessionModel(options: {
  desired: null | PendingSessionModelOverride | undefined
  requestGateway: <T = unknown>(method: string, params?: Record<string, unknown>) => Promise<T>
  resumedInfo?: Pick<SessionRuntimeInfo, 'model' | 'provider'>
  runtimeSessionId: string
  storedSessionIds?: Array<null | string | undefined>
}): Promise<SyncResumedSessionModelResult> {
  const { desired, requestGateway, resumedInfo, runtimeSessionId, storedSessionIds = [] } = options

  if (!desired || !desired.model.trim()) {
    return { applied: false }
  }

  if (resumedInfoMatchesModel(resumedInfo, desired)) {
    clearPendingSessionModelIfMatches(desired, ...storedSessionIds)

    return { applied: true }
  }

  const result = await requestGateway<{
    confirm_message?: string
    confirm_required?: boolean
    deferred?: boolean
    warning?: string
  }>('config.set', {
    session_id: runtimeSessionId,
    key: 'model',
    value: formatSessionModelConfigValue(desired)
  })

  if (result?.confirm_required) {
    clearPendingSessionModelIfMatches(desired, ...storedSessionIds)

    return {
      applied: false,
      confirmMessage: result.confirm_message?.trim() || result.warning?.trim() || undefined,
      confirmRequired: true
    }
  }

  clearPendingSessionModelIfMatches(desired, ...storedSessionIds)

  return { applied: true }
}
