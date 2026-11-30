import path from 'node:path'

/** True when `dir` lives inside a packaged app bundle / install tree. */
function isPackagedInstallPath(
  dir,
  {
    installRoots,
    isPackaged,
    platform = process.platform
  }: { installRoots: string[]; isPackaged: boolean; platform?: NodeJS.Platform }
) {
  if (!isPackaged || !dir) {
    return false
  }

  const p = platform === 'win32' ? path.win32 : path
  const fold = (value: string) => (platform === 'win32' ? value.toLowerCase() : value)
  let resolved: string

  try {
    resolved = fold(p.resolve(String(dir)))
  } catch {
    return false
  }

  const roots = new Set((installRoots ?? []).filter(Boolean).map(candidate => fold(p.resolve(String(candidate)))))

  for (const root of roots) {
    if (resolved === root) {
      return true
    }

    const rel = p.relative(root, resolved)

    if (rel && !rel.startsWith('..') && !p.isAbsolute(rel)) {
      return true
    }
  }

  return false
}

export { isPackagedInstallPath }
