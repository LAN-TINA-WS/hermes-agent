// windows-user-env.ts
//
// Read a User-scoped environment variable straight from the Windows registry
// (HKCU\Environment).
//
// A GUI app launched from Explorer inherits the environment block captured at
// login, so a variable set via `setx` AFTER login is invisible in process.env
// even though a fresh shell — and the Hermes CLI — sees it immediately. The
// desktop's HERMES_HOME resolution relies on process.env, so that stale-snapshot
// gap silently sends the backend to the default %LOCALAPPDATA%\hermes. Reading
// the live registry value closes the gap. See #45471.

import { execFile, execFileSync } from 'node:child_process'

// Parse the output of `reg query HKCU\Environment /v <name>`, which looks like:
//
//   HKEY_CURRENT_USER\Environment
//       HERMES_HOME    REG_SZ    F:\Hermes\data
//
// Returns the raw value string (spaces inside the value preserved), or null when
// the requested value line isn't present.
function parseRegQueryValue(stdout, name) {
  if (!stdout || !name) {
    return null
  }

  const typePattern = /^(\S+)\s+(?:REG_SZ|REG_EXPAND_SZ|REG_MULTI_SZ|REG_DWORD|REG_QWORD|REG_BINARY|REG_NONE)\s+(.*)$/

  for (const rawLine of String(stdout).split(/\r?\n/)) {
    const line = rawLine.trim()
    const match = line.match(typePattern)

    if (match && match[1].toLowerCase() === name.toLowerCase()) {
      return match[2]
    }
  }

  return null
}

// Expand %VAR% references against an env map. REG_EXPAND_SZ values store
// unexpanded references; plain REG_SZ paths have none, so this is a no-op for
// the common F:\... case. Unknown references are left verbatim.
function expandWindowsEnvRefs(value, env = process.env) {
  if (!value) {
    return value
  }

  return value.replace(/%([^%]+)%/g, (whole, name) => {
    const key = Object.keys(env).find(k => k.toUpperCase() === String(name).toUpperCase())

    return key != null && env[key] != null ? env[key] : whole
  })
}

const SAFE_REG_VALUE_NAME_RE = /^[A-Za-z0-9_.-]+$/
const REG_QUERY_TIMEOUT_MS = 1500

function hasNonAsciiBytes(buf: Buffer): boolean {
  for (let i = 0; i < buf.length; i += 1) {
    if (buf[i] >= 0x80) {
      return true
    }
  }

  return false
}

function decodeRegOutputNeedsUtf8Fallback(output: Buffer | string): { text: string; needsFallback: boolean } {
  if (Buffer.isBuffer(output)) {
    if (hasNonAsciiBytes(output)) {
      return { needsFallback: true, text: output.toString('utf8') }
    }

    return { needsFallback: false, text: output.toString('utf8') }
  }

  const text = String(output ?? '')

  return { needsFallback: text.includes('\uFFFD'), text }
}

// Read a User-scoped env var from HKCU\Environment. Windows-only: returns null
// off-Windows (without spawning), on any spawn error, when `reg` exits non-zero
// (the value doesn't exist), or when the value is empty.
//
// Fast path: invoke `reg.exe` directly (1 process instead of spawning
// `cmd.exe` + `chcp.com` + `reg.exe` on every Explorer launch when HERMES_HOME
// is unset or ASCII). Only if `reg.exe` returns non-ASCII OEM bytes (e.g. a
// Chinese path on a CP936 Windows system) do we re-query with `chcp 65001` so
// non-ASCII paths are decoded losslessly without slowing down every startup.
function readWindowsUserEnvVar(
  name,
  {
    platform = process.platform,
    env = process.env,
    exec = execFileSync
  }: {
    platform?: NodeJS.Platform
    env?: NodeJS.ProcessEnv
    exec?: typeof execFileSync | ((file?: string, args?: any, options?: any) => Buffer | string)
  } = {}
) {
  if (platform !== 'win32' || !name) {
    return null
  }

  let rawOutput: Buffer | string

  try {
    rawOutput = exec('reg.exe', ['query', 'HKCU\\Environment', '/v', name], {
      windowsHide: true,
      timeout: REG_QUERY_TIMEOUT_MS
    })
  } catch {
    // `reg` missing, or value absent (reg exits 1) — caller falls back.
    return null
  }

  let { needsFallback, text } = decodeRegOutputNeedsUtf8Fallback(rawOutput)

  if (needsFallback && SAFE_REG_VALUE_NAME_RE.test(String(name))) {
    try {
      const comSpec = env.ComSpec || process.env.ComSpec || 'cmd.exe'
      const utf8Out = exec(comSpec, ['/d', '/s', '/c', `chcp 65001 >nul && reg query HKCU\\Environment /v ${name}`], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: REG_QUERY_TIMEOUT_MS
      })

      text = Buffer.isBuffer(utf8Out) ? utf8Out.toString('utf8') : String(utf8Out ?? '')
    } catch {
      // Keep the direct reg.exe decoded output if UTF-8 re-query fails.
    }
  }

  const raw = parseRegQueryValue(text, name)

  if (raw == null) {
    return null
  }

  const expanded = expandWindowsEnvRefs(raw, env).trim()

  return expanded || null
}

function execFilePromise(file: string, args: string[], options: any): Promise<Buffer | string> {
  return new Promise((resolve, reject) => {
    execFile(file, args, options, (err, stdout) => {
      if (err) {
        reject(err)

        return
      }

      resolve(stdout as Buffer | string)
    })
  })
}

async function readWindowsUserEnvVarAsync(
  name: string,
  {
    platform = process.platform,
    env = process.env,
    execAsync = execFilePromise
  }: {
    platform?: NodeJS.Platform
    env?: NodeJS.ProcessEnv
    execAsync?: (file: string, args: string[], options?: any) => Promise<Buffer | string>
  } = {}
): Promise<string | null> {
  if (platform !== 'win32' || !name) {
    return null
  }

  let rawOutput: Buffer | string

  try {
    rawOutput = await execAsync('reg.exe', ['query', 'HKCU\\Environment', '/v', name], {
      encoding: 'buffer',
      windowsHide: true,
      timeout: REG_QUERY_TIMEOUT_MS
    })
  } catch {
    return null
  }

  let { needsFallback, text } = decodeRegOutputNeedsUtf8Fallback(rawOutput)

  if (needsFallback && SAFE_REG_VALUE_NAME_RE.test(String(name))) {
    try {
      const comSpec = env.ComSpec || process.env.ComSpec || 'cmd.exe'
      const utf8Out = await execAsync(
        comSpec,
        ['/d', '/s', '/c', `chcp 65001 >nul && reg query HKCU\\Environment /v ${name}`],
        {
          encoding: 'utf8',
          windowsHide: true,
          timeout: REG_QUERY_TIMEOUT_MS
        }
      )

      text = Buffer.isBuffer(utf8Out) ? utf8Out.toString('utf8') : String(utf8Out ?? '')
    } catch {
      // Keep direct output if UTF-8 re-query fails.
    }
  }

  const raw = parseRegQueryValue(text, name)

  if (raw == null) {
    return null
  }

  const expanded = expandWindowsEnvRefs(raw, env).trim()

  return expanded || null
}

export { expandWindowsEnvRefs, parseRegQueryValue, readWindowsUserEnvVar, readWindowsUserEnvVarAsync }
