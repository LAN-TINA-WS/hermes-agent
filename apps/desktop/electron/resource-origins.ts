export interface ResourceOriginPoolEntry {
  port?: number | null
  remoteBaseUrl?: string | null
  [key: string]: unknown
}

export interface ResourceOriginProfileConfig {
  mode?: string | null
  url?: string | null
  remoteUrl?: string | null
  [key: string]: unknown
}

export interface ResourceOriginConnectionConfig {
  mode?: string | null
  remoteUrl?: string | null
  remote?: {
    url?: string | null
    cloudUrl?: string | null
    [key: string]: unknown
  } | null
  profiles?: Record<string, ResourceOriginProfileConfig | null | undefined> | null
  [key: string]: unknown
}

export interface CollectAllowedResourceOriginsInput {
  poolEntries?: Iterable<ResourceOriginPoolEntry | null | undefined> | null
  connectionConfig?: ResourceOriginConnectionConfig | null
}

function addValidHttpOrigin(origins: Set<string>, raw: unknown): void {
  if (typeof raw !== 'string') {
    return
  }

  const trimmed = raw.trim()

  if (!trimmed) {
    return
  }

  try {
    const parsed = new URL(trimmed)

    if ((parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.origin !== 'null') {
      origins.add(parsed.origin)
    }
  } catch {
    // Ignore malformed origin candidates.
  }
}

export function collectAllowedResourceOriginsFromSources({
  poolEntries,
  connectionConfig
}: CollectAllowedResourceOriginsInput = {}): string[] {
  const origins = new Set<string>()

  if (poolEntries) {
    for (const entry of poolEntries) {
      if (entry?.port) {
        addValidHttpOrigin(origins, `http://127.0.0.1:${entry.port}`)
      }

      if (typeof entry?.remoteBaseUrl === 'string' && entry.remoteBaseUrl.trim()) {
        addValidHttpOrigin(origins, entry.remoteBaseUrl)
      }
    }
  }

  if (connectionConfig) {
    addValidHttpOrigin(origins, connectionConfig.remote?.url)
    addValidHttpOrigin(origins, connectionConfig.remote?.cloudUrl)
    addValidHttpOrigin(origins, connectionConfig.remoteUrl)

    if (connectionConfig.profiles && typeof connectionConfig.profiles === 'object') {
      for (const profile of Object.values(connectionConfig.profiles)) {
        addValidHttpOrigin(origins, profile?.url)
        addValidHttpOrigin(origins, profile?.remoteUrl)
      }
    }
  }

  return Array.from(origins)
}
