import { translateNow } from '@/i18n/runtime'

export interface SetupStatusSnapshot {
  provider_configured?: boolean
}

export interface RuntimeCheckSnapshot {
  error?: string
  ok?: boolean
  provider_configured?: boolean
}

export interface RuntimeReadinessSignals {
  setup: null | SetupStatusSnapshot
  setupError: null | string
  runtime: null | RuntimeCheckSnapshot
  runtimeError: null | string
}

export interface RuntimeReadinessOptions {
  defaultReason?: string
  force?: boolean
  requestedProvider?: string
  unknownReady?: boolean
}

export interface RuntimeReadinessResult {
  checksDisagree: boolean
  ready: boolean
  reason: null | string
  source: 'fallback' | 'runtime_check' | 'setup_status'
}

export type RuntimeReadinessRequester = <T = unknown>(method: string, params?: Record<string, unknown>) => Promise<T>

function defaultNotReadyReason(): string {
  return translateNow('onboardingExtras.runtimeReadiness.addProviderFirst')
}

function toErrorMessage(error: unknown): null | string {
  if (error instanceof Error) {
    return error.message
  }

  if (typeof error === 'string') {
    return error
  }

  if (error === null || error === undefined) {
    return null
  }

  return String(error)
}

function normalizeMessage(value: null | string | undefined): null | string {
  const next = value?.trim()

  return next ? next : null
}

async function requestWithFallback<T>(
  requestGateway: RuntimeReadinessRequester,
  method: string,
  params?: Record<string, unknown>
): Promise<{ error: null | string; value: null | T }> {
  try {
    return { error: null, value: await requestGateway<T>(method, params) }
  } catch (error) {
    return { error: toErrorMessage(error), value: null }
  }
}

export async function fetchRuntimeReadinessSignals(
  requestGateway: RuntimeReadinessRequester,
  requestedProvider?: string
): Promise<RuntimeReadinessSignals> {
  const runtimeParams = requestedProvider?.trim() ? { provider: requestedProvider.trim() } : undefined

  const [setup, runtime] = await Promise.all([
    requestWithFallback<SetupStatusSnapshot>(requestGateway, 'setup.status'),
    requestWithFallback<RuntimeCheckSnapshot>(requestGateway, 'setup.runtime_check', runtimeParams)
  ])

  return {
    setup: setup.value,
    setupError: setup.error,
    runtime: runtime.value,
    runtimeError: runtime.error
  }
}

export function interpretRuntimeReadiness(
  signals: RuntimeReadinessSignals,
  options: RuntimeReadinessOptions = {}
): RuntimeReadinessResult {
  const defaultReason = options.defaultReason ?? defaultNotReadyReason()
  const unknownReady = options.unknownReady ?? false

  const setupConfigured =
    typeof signals.setup?.provider_configured === 'boolean' ? Boolean(signals.setup.provider_configured) : undefined

  const runtimeOk = typeof signals.runtime?.ok === 'boolean' ? Boolean(signals.runtime.ok) : undefined
  const runtimeFailure = normalizeMessage(signals.runtime?.error) ?? normalizeMessage(signals.runtimeError)
  const setupFailure = normalizeMessage(signals.setupError)

  const checksDisagree =
    typeof setupConfigured === 'boolean' && typeof runtimeOk === 'boolean' && setupConfigured !== runtimeOk

  if (typeof runtimeOk === 'boolean') {
    if (runtimeOk) {
      return {
        checksDisagree,
        ready: true,
        reason: null,
        source: 'runtime_check'
      }
    }

    let reason = runtimeFailure ?? defaultReason

    if (checksDisagree && setupConfigured) {
      reason = translateNow('onboardingExtras.runtimeReadiness.credentialsStillFailed', reason)
    }

    return {
      checksDisagree,
      ready: false,
      reason,
      source: 'runtime_check'
    }
  }

  if (typeof setupConfigured === 'boolean') {
    return {
      checksDisagree: false,
      ready: setupConfigured,
      reason: setupConfigured ? null : (runtimeFailure ?? setupFailure ?? defaultReason),
      source: 'setup_status'
    }
  }

  return {
    checksDisagree: false,
    ready: unknownReady,
    reason: unknownReady ? null : (runtimeFailure ?? setupFailure ?? defaultReason),
    source: 'fallback'
  }
}

const RUNTIME_READINESS_CACHE_TTL_MS = 10_000

interface ReadinessCacheEntry {
  expiresAt: number
  inFlight?: Promise<RuntimeReadinessSignals>
  signals?: RuntimeReadinessSignals
}

// Per-requester 10s single-flight cache so simultaneous callers on cold boot
// (useStatusSnapshot, refreshOnboarding, gateway-pill) share one RPC burst
// while distinct test mocks remain naturally isolated.
const readinessCacheByRequester = new WeakMap<RuntimeReadinessRequester, Map<string, ReadinessCacheEntry>>()

async function fetchSignalsPreferringCombinedRuntimeCheck(
  requestGateway: RuntimeReadinessRequester,
  requestedProvider?: string
): Promise<RuntimeReadinessSignals> {
  const runtimeParams = requestedProvider?.trim() ? { provider: requestedProvider.trim() } : undefined

  const runtime = await requestWithFallback<RuntimeCheckSnapshot>(
    requestGateway,
    'setup.runtime_check',
    runtimeParams
  )

  // Modern gateways return `provider_configured` directly on `setup.runtime_check`,
  // avoiding a redundant `setup.status` round-trip. Fall back to `setup.status`
  // only when the field is absent (older backends or runtime_check failure).
  if (typeof runtime.value?.provider_configured === 'boolean') {
    return {
      setup: { provider_configured: runtime.value.provider_configured },
      setupError: null,
      runtime: runtime.value,
      runtimeError: runtime.error
    }
  }

  const setup = await requestWithFallback<SetupStatusSnapshot>(requestGateway, 'setup.status')

  return {
    setup: setup.value,
    setupError: setup.error,
    runtime: runtime.value,
    runtimeError: runtime.error
  }
}

export async function evaluateRuntimeReadiness(
  requestGateway: RuntimeReadinessRequester,
  options: RuntimeReadinessOptions = {}
): Promise<RuntimeReadinessResult> {
  const key = options.requestedProvider?.trim() || ''
  let byProvider = readinessCacheByRequester.get(requestGateway)

  if (!byProvider) {
    byProvider = new Map<string, ReadinessCacheEntry>()
    readinessCacheByRequester.set(requestGateway, byProvider)
  }

  const now = Date.now()
  const existing = byProvider.get(key)

  if (!options.force && existing) {
    if (existing.inFlight) {
      return interpretRuntimeReadiness(await existing.inFlight, options)
    }

    if (existing.signals && now < existing.expiresAt) {
      return interpretRuntimeReadiness(existing.signals, options)
    }
  }

  const entry: ReadinessCacheEntry = { expiresAt: 0 }

  const requestPromise = fetchSignalsPreferringCombinedRuntimeCheck(requestGateway, options.requestedProvider).then(
    signals => {
      entry.inFlight = undefined

      // Cache only authoritative responses; transient transport fallbacks must
      // stay uncached so the next probe recovers immediately.
      const authoritative =
        typeof signals.runtime?.ok === 'boolean' || typeof signals.setup?.provider_configured === 'boolean'

      if (authoritative) {
        entry.signals = signals
        entry.expiresAt = Date.now() + RUNTIME_READINESS_CACHE_TTL_MS
      } else if (byProvider?.get(key) === entry) {
        byProvider.delete(key)
      }

      return signals
    }
  )

  entry.inFlight = requestPromise
  byProvider.set(key, entry)

  return interpretRuntimeReadiness(await requestPromise, options)
}
