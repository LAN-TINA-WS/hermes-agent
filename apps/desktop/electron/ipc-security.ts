import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

import { isUncPath } from './external-url-guard'
import { resolveRequestedPathForIpc, sensitiveFileBlockReason } from './hardening'

const WINDOWS_RESERVED_BASENAME_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i
const WINDOWS_INVALID_FILENAME_CHARS_RE = /[<>:"|?*]/

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)

    if (code <= 0x1f || code === 0x7f) {
      return true
    }
  }

  return false
}

function isPrivateIpv4Octets(a: number, b: number): boolean {
  if (a === 0 || a === 10 || a === 127) {
    return true
  }

  if (a === 100 && b >= 64 && b <= 127) {
    return true
  }

  if (a === 169 && b === 254) {
    return true
  }

  if (a === 172 && b >= 16 && b <= 31) {
    return true
  }

  if (a === 192 && b === 168) {
    return true
  }

  if (a >= 224) {
    return true
  }

  return false
}

function isBlockedLinkTitleHost(rawHostname: string): boolean {
  const host = String(rawHostname || '')
    .trim()
    .toLowerCase()
    .replace(/\.+$/, '')

  if (!host) {
    return true
  }

  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host === 'ip6-localhost' ||
    host === 'ip6-loopback'
  ) {
    return true
  }

  // IPv4 literal (Node's WHATWG URL normalizes octal/hex/integer IPv4 forms to dotted quad)
  const ipv4Match = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/)

  if (ipv4Match) {
    const octets = ipv4Match.slice(1).map(n => Number.parseInt(n, 10))

    if (octets.some(n => n > 255)) {
      return true
    }

    return isPrivateIpv4Octets(octets[0], octets[1])
  }

  // IPv6 literal (`new URL` wraps IPv6 hostnames in brackets `[...]`)
  if (host.startsWith('[') && host.endsWith(']')) {
    const v6 = host.slice(1, -1)

    if (
      v6 === '::' ||
      v6 === '::1' ||
      /^0*:0*:0*:0*:0*:0*:0*:[01]$/.test(v6) ||
      /^f[cd][0-9a-f]{2}:/i.test(v6) ||
      /^fe[89ab][0-9a-f]:/i.test(v6) ||
      /^ff[0-9a-f]{2}:/i.test(v6)
    ) {
      return true
    }

    // IPv4-mapped IPv6 in dotted form: ::ffff:127.0.0.1
    const mappedDotted = v6.match(/^::ffff:(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/i)

    if (mappedDotted) {
      const octets = mappedDotted.slice(1).map(n => Number.parseInt(n, 10))

      return octets.some(n => n > 255) || isPrivateIpv4Octets(octets[0], octets[1])
    }

    // IPv4-mapped IPv6 in hex form (WHATWG URL normalizes ::ffff:127.0.0.1 -> ::ffff:7f00:1)
    const mappedHex = v6.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i)

    if (mappedHex) {
      const hi = Number.parseInt(mappedHex[1], 16)
      const a = (hi >> 8) & 0xff
      const b = hi & 0xff

      return isPrivateIpv4Octets(a, b)
    }
  }

  return false
}

/**
 * Validate a URL before passing it to `curl` or the hidden link-title BrowserWindow.
 * Allows only `http:` / `https:` on non-private, non-loopback hosts, and blocks
 * embedded credentials or control characters.
 */
export function validateLinkTitleUrl(rawUrl: unknown): string | null {
  const raw = typeof rawUrl === 'string' ? rawUrl.trim() : ''

  if (!raw || raw.startsWith('-') || hasControlChar(raw)) {
    return null
  }

  let parsed: URL

  try {
    parsed = new URL(raw)
  } catch {
    return null
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return null
  }

  if (parsed.username || parsed.password) {
    return null
  }

  if (isBlockedLinkTitleHost(parsed.hostname)) {
    return null
  }

  return parsed.toString()
}

/**
 * Validate `hermes:api` `requestPath` and construct the full URL while guaranteeing
 * that the final URL cannot escape `connection.baseUrl`'s origin (e.g. via
 * `@attacker.com/exfil` or `//attacker.com/exfil`).
 */
export function buildSafeBackendApiUrl(baseUrl: string, requestPath: unknown): string {
  if (typeof requestPath !== 'string') {
    throw new Error('Invalid API request path: must be a string.')
  }

  if (!/^\/(?!\/)/.test(requestPath) || requestPath.includes('\\') || hasControlChar(requestPath)) {
    throw new Error('Invalid API request path: must start with a single "/".')
  }

  let parsedBase: URL

  try {
    parsedBase = new URL(String(baseUrl || '').trim())
  } catch {
    throw new Error('Invalid Hermes backend base URL.')
  }

  if (parsedBase.protocol !== 'http:' && parsedBase.protocol !== 'https:') {
    throw new Error(`Unsupported Hermes backend URL protocol: ${parsedBase.protocol}`)
  }

  const normalizedBase = parsedBase.toString().replace(/\/+$/, '')
  const combined = `${normalizedBase}${requestPath}`
  let parsedTarget: URL

  try {
    parsedTarget = new URL(combined)
  } catch {
    throw new Error('Invalid API request URL.')
  }

  if (parsedTarget.origin !== parsedBase.origin) {
    throw new Error('API request path escapes the configured Hermes backend origin.')
  }

  return parsedTarget.toString()
}

function normalizeForContainment(targetPath: string, platform: NodeJS.Platform): string {
  const resolved = platform === 'win32' ? path.win32.resolve(targetPath) : path.posix.resolve(targetPath)

  return platform === 'win32' || platform === 'darwin' ? resolved.toLowerCase() : resolved
}

export function isPathInsideRoot(
  targetPath: string,
  rootPath: string,
  platform: NodeJS.Platform = process.platform
): boolean {
  const normTarget = normalizeForContainment(targetPath, platform)
  const normRoot = normalizeForContainment(rootPath, platform)
  const sep = platform === 'win32' ? '\\' : '/'
  const cleanRoot = normRoot.endsWith(sep) ? normRoot : `${normRoot}${sep}`

  return normTarget === normRoot || normTarget.startsWith(cleanRoot)
}

export function isFilesystemRoot(targetPath: string, platform: NodeJS.Platform = process.platform): boolean {
  const raw = String(targetPath || '').trim()

  if (!raw) {
    return false
  }

  const p = platform === 'win32' ? path.win32 : path.posix
  const resolved = p.resolve(raw)

  return p.dirname(resolved) === resolved
}

export function dangerousWriteTargetBlockReason(
  filePath: string,
  options: { hermesHome?: string | null; userData?: string | null; platform?: NodeJS.Platform } = {}
): string | null {
  const platform = options.platform ?? process.platform
  const sensitive = sensitiveFileBlockReason(filePath)

  if (sensitive) {
    return sensitive
  }

  const replaced = String(filePath || '')
    .replace(/\\/g, '/')
    .toLowerCase()
  const lastSlash = replaced.lastIndexOf('/')
  const dirPart = lastSlash >= 0 ? replaced.slice(0, lastSlash + 1) : ''
  const rawBase = lastSlash >= 0 ? replaced.slice(lastSlash + 1) : replaced.replace(/^[a-z]:/, '')
  // Strip Windows NTFS ADS suffix (`::$DATA`) and trailing dots/spaces on final segment.
  const basename = rawBase.replace(/:.*$/, '').replace(/[. ]+$/, '')
  const normalized = `${dirPart}${basename}`

  if (normalized.includes('/.git/hooks/') || normalized.endsWith('/.git/config')) {
    return 'Git hooks and config files cannot be overwritten.'
  }

  if (normalized.includes('/start menu/programs/startup/')) {
    return 'Windows Startup folder targets are blocked.'
  }

  if (
    normalized.includes('/library/launchagents/') ||
    normalized.includes('/library/launchdaemons/') ||
    normalized.includes('/.config/autostart/')
  ) {
    return 'OS startup/autostart targets are blocked.'
  }

  if (
    basename === '.bashrc' ||
    basename === '.bash_profile' ||
    basename === '.zshrc' ||
    basename === '.zprofile' ||
    basename === '.profile' ||
    basename === 'microsoft.powershell_profile.ps1'
  ) {
    return 'Shell startup profiles cannot be overwritten.'
  }

  if (options.hermesHome && isPathInsideRoot(filePath, options.hermesHome, platform)) {
    return 'Writing directly inside HERMES_HOME is blocked.'
  }

  if (options.userData && isPathInsideRoot(filePath, options.userData, platform)) {
    return 'Writing directly inside Electron userData is blocked.'
  }

  if (normalized.includes('/.hermes/') || normalized.endsWith('/.hermes')) {
    return 'Writing directly inside .hermes is blocked.'
  }

  return null
}

export interface ResolveWritableTextOptions {
  allowedRoots: Iterable<string>
  hermesHome?: string | null
  userData?: string | null
  fsImpl?: typeof fs
  platform?: NodeJS.Platform
  expandUserPath?: (p: string) => string
}

export async function resolveWritableTextPathForIpc(
  filePath: unknown,
  options: ResolveWritableTextOptions
): Promise<string> {
  const raw = typeof filePath === 'string' ? filePath.trim() : ''

  if (!raw) {
    throw new Error('Invalid path')
  }

  const fsImpl = options.fsImpl ?? fs
  const platform = options.platform ?? process.platform
  const expanded = options.expandUserPath ? options.expandUserPath(raw) : raw
  const resolved = resolveRequestedPathForIpc(expanded, { purpose: 'Write text file' })

  if (isUncPath(resolved)) {
    throw new Error('Write text file blocked: UNC paths are not allowed.')
  }

  const preBlock = dangerousWriteTargetBlockReason(resolved, {
    hermesHome: options.hermesHome,
    platform,
    userData: options.userData
  })

  if (preBlock) {
    throw new Error(`Write text file blocked: ${preBlock}`)
  }

  const parentDir = path.dirname(resolved)
  let parentStat: fs.Stats

  try {
    parentStat = await fsImpl.promises.stat(parentDir)
  } catch {
    throw new Error('Parent directory does not exist')
  }

  if (!parentStat.isDirectory()) {
    throw new Error('Parent directory does not exist')
  }

  const realParent = await fsImpl.promises.realpath(parentDir)

  if (isUncPath(realParent)) {
    throw new Error('Write text file blocked: UNC paths are not allowed.')
  }

  const realTarget = path.join(realParent, path.basename(resolved))
  const postBlock = dangerousWriteTargetBlockReason(realTarget, {
    hermesHome: options.hermesHome,
    platform,
    userData: options.userData
  })

  if (postBlock) {
    throw new Error(`Write text file blocked: ${postBlock}`)
  }

  // Reject symlinks or directories at the destination itself.
  try {
    const existingLstat = await fsImpl.promises.lstat(realTarget)

    if (existingLstat.isSymbolicLink()) {
      throw new Error('Write text file blocked: refusing to write through a symbolic link.')
    }

    if (existingLstat.isDirectory()) {
      throw new Error('Write text file failed: destination is a directory.')
    }
  } catch (error: any) {
    if (error && error.code !== 'ENOENT') {
      throw error
    }
  }

  const canonicalRoots: string[] = []

  for (const root of options.allowedRoots) {
    const trimmed = String(root || '').trim()

    if (!trimmed) {
      continue
    }

    try {
      const realRoot = await fsImpl.promises.realpath(trimmed)
      canonicalRoots.push(realRoot)
    } catch {
      // Ignore missing or unreadable root candidates.
    }
  }

  const allowed = canonicalRoots.some(root => isPathInsideRoot(realTarget, root, platform))

  if (!allowed) {
    throw new Error('Write text file blocked: target path is outside allowed workspace roots.')
  }

  return realTarget
}

export interface RenamePathOptions {
  allowedRoots?: Iterable<string>
  hermesHome?: string | null
  userData?: string | null
  fsImpl?: typeof fs
  platform?: NodeJS.Platform
  expandUserPath?: (p: string) => string
}

async function resolveCanonicalRoots(allowedRoots: Iterable<string>, fsImpl: typeof fs): Promise<string[]> {
  const canonicalRoots: string[] = []

  for (const root of allowedRoots) {
    const trimmed = String(root || '').trim()

    if (!trimmed) {
      continue
    }

    try {
      const realRoot = await fsImpl.promises.realpath(trimmed)
      canonicalRoots.push(realRoot)
    } catch {
      // Ignore missing or unreadable root candidates.
    }
  }

  return canonicalRoots
}

export function validateRenameBasename(rawName: unknown, platform: NodeJS.Platform = process.platform): string {
  const name = typeof rawName === 'string' ? rawName.trim() : ''

  if (
    !name ||
    name === '.' ||
    name === '..' ||
    name.includes('/') ||
    name.includes('\\') ||
    name.includes(':') ||
    hasControlChar(name)
  ) {
    throw new Error('Invalid rename')
  }

  if (platform === 'win32') {
    if (
      WINDOWS_INVALID_FILENAME_CHARS_RE.test(name) ||
      name.endsWith('.') ||
      name.endsWith(' ') ||
      WINDOWS_RESERVED_BASENAME_RE.test(name)
    ) {
      throw new Error('Invalid rename')
    }
  }

  return name
}

export async function renamePathForIpc(
  targetPath: unknown,
  newName: unknown,
  options: RenamePathOptions = {}
): Promise<{ path: string }> {
  const rawSrc = typeof targetPath === 'string' ? targetPath.trim() : ''

  if (!rawSrc) {
    throw new Error('Invalid rename')
  }

  const fsImpl = options.fsImpl ?? fs
  const platform = options.platform ?? process.platform
  const expanded = options.expandUserPath ? options.expandUserPath(rawSrc) : rawSrc
  const src = resolveRequestedPathForIpc(expanded, { purpose: 'Rename' })

  if (isUncPath(src)) {
    throw new Error('Rename blocked: UNC paths are not allowed.')
  }

  if (isFilesystemRoot(src, platform)) {
    throw new Error('Rename blocked: cannot rename a filesystem root.')
  }

  const name = validateRenameBasename(newName, platform)
  const parentDir = path.dirname(src)
  const realParent = await fsImpl.promises.realpath(parentDir)

  if (isUncPath(realParent)) {
    throw new Error('Rename blocked: UNC paths are not allowed.')
  }

  const realSrc = path.join(realParent, path.basename(src))
  const realDst = path.join(realParent, name)
  const dst = path.join(parentDir, name)

  const blockOpts = {
    hermesHome: options.hermesHome,
    platform,
    userData: options.userData
  }

  for (const candidate of [src, realSrc, dst, realDst]) {
    const reason = dangerousWriteTargetBlockReason(candidate, blockOpts)

    if (reason) {
      throw new Error(`Rename blocked: ${reason}`)
    }
  }

  if (options.allowedRoots) {
    const canonicalRoots = await resolveCanonicalRoots(options.allowedRoots, fsImpl)

    if (
      !canonicalRoots.some(root => isPathInsideRoot(realSrc, root, platform)) ||
      !canonicalRoots.some(root => isPathInsideRoot(realDst, root, platform))
    ) {
      throw new Error('Rename blocked: target path is outside allowed workspace roots.')
    }
  }

  if (dst === src) {
    return { path: dst }
  }

  const isCaseInsensitivePlatform = platform === 'win32' || platform === 'darwin'
  const isCaseOnlyRename = isCaseInsensitivePlatform && realDst.toLowerCase() === realSrc.toLowerCase()

  if (!isCaseOnlyRename && fsImpl.existsSync(realDst)) {
    throw new Error(`"${name}" already exists`)
  }

  if (isCaseOnlyRename) {
    // Two-step rename through a unique sibling temp name ensures Windows NTFS
    // and macOS APFS reliably update the directory entry's letter casing.
    const tmpName = `.hermes-rename-${process.pid}-${crypto.randomBytes(4).toString('hex')}`
    const tmpPath = path.join(realParent, tmpName)

    await fsImpl.promises.rename(realSrc, tmpPath)

    try {
      await fsImpl.promises.rename(tmpPath, realDst)
    } catch (error) {
      try {
        await fsImpl.promises.rename(tmpPath, realSrc)
      } catch {
        // Best-effort rollback
      }

      throw error
    }

    return { path: dst }
  }

  await fsImpl.promises.rename(realSrc, realDst)

  return { path: dst }
}

export interface ResolveTrashPathOptions {
  allowedRoots?: Iterable<string>
  hermesHome?: string | null
  userData?: string | null
  homeDir?: string | null
  fsImpl?: typeof fs
  platform?: NodeJS.Platform
  expandUserPath?: (p: string) => string
}

/**
 * Validate and normalize a path before handing it to `shell.trashItem()`.
 * Blocks UNC/device/ADS paths, filesystem roots, home directory itself,
 * `HERMES_HOME`, `userData`, `.ssh`/`.gnupg`/`.aws`/`.hermes`, and (when
 * `allowedRoots` is provided) targets outside allowed workspace roots.
 */
export async function resolveTrashPathForIpc(
  targetPath: unknown,
  options: ResolveTrashPathOptions = {}
): Promise<string> {
  const raw = typeof targetPath === 'string' ? targetPath.trim() : ''

  if (!raw) {
    throw new Error('Invalid delete')
  }

  const fsImpl = options.fsImpl ?? fs
  const platform = options.platform ?? process.platform
  const expanded = options.expandUserPath ? options.expandUserPath(raw) : raw
  const resolved = resolveRequestedPathForIpc(expanded, { purpose: 'Trash' })

  if (isUncPath(resolved)) {
    throw new Error('Trash blocked: UNC paths are not allowed.')
  }

  if (isFilesystemRoot(resolved, platform)) {
    throw new Error('Trash blocked: cannot trash a filesystem root.')
  }

  const parentDir = path.dirname(resolved)
  let realParent: string

  try {
    realParent = await fsImpl.promises.realpath(parentDir)
  } catch {
    throw new Error('Trash failed: target directory does not exist.')
  }

  if (isUncPath(realParent)) {
    throw new Error('Trash blocked: UNC paths are not allowed.')
  }

  const realTarget = path.join(realParent, path.basename(resolved))
  const candidates = [resolved, realTarget]

  try {
    const st = await fsImpl.promises.lstat(realTarget)

    if (!st.isSymbolicLink()) {
      const canonicalSelf = await fsImpl.promises.realpath(realTarget)

      if (isUncPath(canonicalSelf)) {
        throw new Error('Trash blocked: UNC paths are not allowed.')
      }

      candidates.push(canonicalSelf)
    }
  } catch (error: any) {
    if (error && error.code === 'ENOENT') {
      throw new Error('Trash failed: path does not exist.')
    }

    throw error
  }

  const sensitiveRoots: string[] = []

  if (options.hermesHome) {
    sensitiveRoots.push(options.hermesHome)
  }

  if (options.userData) {
    sensitiveRoots.push(options.userData)
  }

  if (options.homeDir) {
    sensitiveRoots.push(
      path.join(options.homeDir, '.ssh'),
      path.join(options.homeDir, '.gnupg'),
      path.join(options.homeDir, '.aws'),
      path.join(options.homeDir, '.hermes')
    )
  }

  for (const candidate of candidates) {
    if (isFilesystemRoot(candidate, platform)) {
      throw new Error('Trash blocked: cannot trash a filesystem root.')
    }

    if (options.homeDir) {
      const normCand = normalizeForContainment(candidate, platform)
      const normHome = normalizeForContainment(options.homeDir, platform)

      if (normCand === normHome) {
        throw new Error('Trash blocked: cannot trash the user home directory.')
      }
    }

    const normalized = candidate.replace(/\\/g, '/').toLowerCase()

    if (
      normalized.includes('/.ssh/') ||
      normalized.endsWith('/.ssh') ||
      normalized.includes('/.gnupg/') ||
      normalized.endsWith('/.gnupg') ||
      normalized.includes('/.aws/') ||
      normalized.endsWith('/.aws') ||
      normalized.includes('/.hermes/') ||
      normalized.endsWith('/.hermes')
    ) {
      throw new Error('Trash blocked: sensitive directory or file cannot be trashed.')
    }

    for (const root of sensitiveRoots) {
      if (isPathInsideRoot(candidate, root, platform) || isPathInsideRoot(root, candidate, platform)) {
        throw new Error('Trash blocked: protected Hermes or credential root cannot be trashed.')
      }
    }
  }

  if (options.allowedRoots) {
    const canonicalRoots = await resolveCanonicalRoots(options.allowedRoots, fsImpl)

    if (!canonicalRoots.some(root => isPathInsideRoot(realTarget, root, platform))) {
      throw new Error('Trash blocked: target path is outside allowed workspace roots.')
    }
  }

  return path.normalize(realTarget)
}

export interface ResolveDefaultProjectDirOptions {
  hermesHome?: string | null
  userData?: string | null
  platform?: NodeJS.Platform
  expandUserPath?: (p: string) => string
}

/**
 * Validate a user-supplied default project directory before creating it and
 * persisting it (and before trusting it as an `allowedRoot` for `fs:writeText`).
 * Blocks UNC/device/ADS paths, filesystem roots (`C:\`, `/`), and protected
 * Hermes/credential roots.
 */
export function resolveSafeDefaultProjectDir(
  rawDir: unknown,
  options: ResolveDefaultProjectDirOptions = {}
): string | null {
  const raw = typeof rawDir === 'string' ? rawDir.trim() : ''

  if (!raw) {
    return null
  }

  const platform = options.platform ?? process.platform
  const expanded = options.expandUserPath ? options.expandUserPath(raw) : raw
  const resolved = resolveRequestedPathForIpc(expanded, { purpose: 'Default project directory' })

  if (isUncPath(resolved)) {
    throw new Error('Default project directory blocked: UNC paths are not allowed.')
  }

  if (isFilesystemRoot(resolved, platform)) {
    throw new Error('Default project directory cannot be a filesystem root.')
  }

  const blockReason = dangerousWriteTargetBlockReason(resolved, {
    hermesHome: options.hermesHome,
    platform,
    userData: options.userData
  })

  if (blockReason) {
    throw new Error(`Default project directory blocked: ${blockReason}`)
  }

  return path.normalize(resolved)
}

export interface GitMutationGuardOptions {
  allowedRoots?: Iterable<string>
  hermesHome?: string | null
  userData?: string | null
  fsImpl?: typeof fs
  platform?: NodeJS.Platform
  purpose?: string
}

/**
 * Validate a repository/worktree directory before running mutating git IPC
 * operations (`review:stage/unstage/revert/commit/push/createPr`,
 * `worktreeAdd/Remove`, `branchSwitch`). Mirrors the workspace containment and
 * protected-root rules enforced by `fs:writeText`, `fs:rename`, and `fs:trash`.
 */
export async function assertSafeMutatingGitRepoPath(
  targetPath: string,
  options: GitMutationGuardOptions = {}
): Promise<string> {
  const purpose = String(options.purpose || 'Git operation')
  const fsImpl = options.fsImpl ?? fs
  const platform = options.platform ?? process.platform
  const resolved = resolveRequestedPathForIpc(targetPath, { purpose })

  if (isUncPath(resolved)) {
    throw new Error(`${purpose} blocked: UNC paths are not allowed.`)
  }

  if (isFilesystemRoot(resolved, platform)) {
    throw new Error(`${purpose} blocked: cannot operate on a filesystem root.`)
  }

  let realTarget: string

  try {
    realTarget = await fsImpl.promises.realpath(resolved)
  } catch (error: any) {
    if (error && error.code === 'ENOENT') {
      const parentDir = path.dirname(resolved)
      const realParent = await fsImpl.promises.realpath(parentDir)
      realTarget = path.join(realParent, path.basename(resolved))
    } else {
      throw error
    }
  }

  if (isUncPath(realTarget)) {
    throw new Error(`${purpose} blocked: UNC paths are not allowed.`)
  }

  if (isFilesystemRoot(realTarget, platform)) {
    throw new Error(`${purpose} blocked: cannot operate on a filesystem root.`)
  }

  const blockOpts = {
    hermesHome: options.hermesHome,
    platform,
    userData: options.userData
  }

  for (const candidate of [resolved, realTarget]) {
    const normalized = candidate.replace(/\\/g, '/').toLowerCase()

    if (normalized.endsWith('/.ssh') || normalized.endsWith('/.gnupg') || normalized.endsWith('/.aws')) {
      throw new Error(`${purpose} blocked: protected credential directory cannot be modified.`)
    }

    const reason = dangerousWriteTargetBlockReason(candidate, blockOpts)

    if (reason) {
      throw new Error(`${purpose} blocked: ${reason}`)
    }
  }

  if (options.allowedRoots) {
    const canonicalRoots = await resolveCanonicalRoots(options.allowedRoots, fsImpl)

    if (!canonicalRoots.some(root => isPathInsideRoot(realTarget, root, platform))) {
      throw new Error(`${purpose} blocked: target path is outside allowed workspace roots.`)
    }
  }

  return realTarget
}

/**
 * Single-flight async coalescer keyed by string (used to serialize concurrent
 * RFC 8252 native OAuth refresh-token rotations per gateway `baseUrl`).
 */
export function createSingleFlightMap<T>() {
  const inflight = new Map<string, Promise<T>>()

  return {
    has(key: string): boolean {
      return inflight.has(key)
    },

    run(key: string, fn: () => Promise<T>): Promise<T> {
      const existing = inflight.get(key)

      if (existing) {
        return existing
      }

      const promise = Promise.resolve()
        .then(fn)
        .finally(() => {
          if (inflight.get(key) === promise) {
            inflight.delete(key)
          }
        })

      inflight.set(key, promise)

      return promise
    }
  }
}
