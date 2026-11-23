export function isWindowsDrivePath(value: string): boolean {
  return /^[a-z]:(?:[\\/]|$)/i.test(value)
}

export function isUncPath(value: string): boolean {
  return value.startsWith('\\\\') || /^\/\/[^/]/.test(value)
}

export function isAbsoluteFilePath(value: string): boolean {
  return /^(?:\/|[a-z]:(?:[\\/]|$)|\\\\|~(?:[\\/]|$))/i.test(value)
}

export function hasUrlScheme(value: string): boolean {
  return /^[a-z][a-z0-9+.-]+:/i.test(value)
}

/**
 * Normalize a filesystem path for cross-platform equality / map lookups:
 * converts `\` to `/`, strips trailing slashes (preserving `/` and `C:/`),
 * and lowercases Windows drive / UNC paths (case-insensitive filesystems).
 */
export function normalizePathKey(path: string): string {
  let normalized = path.replace(/\\/g, '/')

  if (/^[a-z]:\/$/i.test(normalized)) {
    return normalized.toLowerCase()
  }

  if (normalized.length > 1) {
    normalized = normalized.replace(/\/+$/, '') || '/'
  }

  if (/^[a-z]:(?:\/|$)/i.test(normalized) || normalized.startsWith('//')) {
    return normalized.toLowerCase()
  }

  return normalized
}

export function fileUrlToPath(raw: string): string {
  if (!/^file:/i.test(raw)) {
    return raw
  }

  try {
    const parsed = new URL(raw)
    const pathname = decodeURIComponent(parsed.pathname)

    if (parsed.hostname && parsed.hostname.toLowerCase() !== 'localhost') {
      return `\\\\${parsed.hostname}${pathname.replace(/\//g, '\\')}`
    }

    if (/^\/[a-z]:(?:\/|$)/i.test(pathname)) {
      return pathname.slice(1)
    }

    return pathname
  } catch {
    return raw.replace(/^file:\/\/\/([a-z]:)/i, '$1').replace(/^file:\/\//i, '')
  }
}

export function pathToFileUrl(path: string): string {
  if (/^file:/i.test(path)) {
    return path
  }

  if (path.startsWith('\\\\')) {
    const normalized = path.replace(/\\/g, '/').replace(/^\/+/, '')
    const encoded = normalized.split('/').map(part => encodeURIComponent(part)).join('/')

    return `file://${encoded}`
  }

  const normalized = isWindowsDrivePath(path) ? path.replace(/\\/g, '/') : path
  const encoded = normalized
    .split('/')
    .map((part, index) => (index === 0 && /^[a-z]:$/i.test(part) ? part : encodeURIComponent(part)))
    .join('/')

  return `file://${encoded.startsWith('/') ? encoded : `/${encoded}`}`
}
