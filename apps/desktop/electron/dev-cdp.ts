/**
 * Dev Chrome DevTools Protocol exposure for the desktop renderer.
 *
 * The renderer is a Chromium page, so `--remote-debugging-port` turns it into
 * something CDP tooling can attach to and inspect the live DOM from.
 *
 * Binding port 9222 by default collides with — and hijacks — the user's own
 * Chrome / Playwright / browser MCP session. Remote debugging is therefore
 * strictly opt-in:
 *
 *  - packaged build              -> always closed, whatever the env says.
 *  - no HERMES_DESKTOP_DEV_SERVER -> closed (unpackaged `electron .` against
 *    dist/ behaves like the packaged app).
 *  - HERMES_DESKTOP_CDP_PORT unset -> closed (never steals port 9222).
 *  - HERMES_DESKTOP_CDP_PORT=off/0/false/no -> closed (`opted-out`).
 *  - HERMES_DESKTOP_CDP_PORT=<1024..65535> -> open on that loopback port.
 *
 * The port binds to loopback (Chromium's default) and the address is
 * deliberately not configurable.
 */

/** Why the port is closed, for a one-line log the developer can act on. */
type ClosedReason = 'packaged' | 'no-dev-server' | 'not-requested' | 'opted-out' | 'invalid-port'

type DevCdpDecision = { port: number; reason: null } | { port: null; reason: ClosedReason }

type DevCdpInput = {
  env: Record<string, string | undefined>
  isPackaged: boolean
  devServer: string | undefined
}

/** Suggested non-9222 port for explicit dev opt-in (`HERMES_DESKTOP_CDP_PORT`). */
const DEFAULT_PORT = 9333

// Below 1024 needs privileges on most platforms; 65535 is the ceiling.
const MIN_PORT = 1024
const MAX_PORT = 65535

const OPT_OUT = new Set(['0', 'off', 'false', 'no'])

/**
 * Decide whether this run may expose a renderer debugging port, and on which
 * port. Pure: every input is passed in, so the gate is testable without an
 * Electron app or a real environment.
 */
function resolveDevCdpPort({ env, isPackaged, devServer }: DevCdpInput): DevCdpDecision {
  // Packaged wins over everything. Checked first so no combination of
  // environment variables can talk a shipped build into opening the port.
  if (isPackaged) {
    return { port: null, reason: 'packaged' }
  }

  // A dev server means a source-tree run (`npm run dev` / `hgui`).
  if (!devServer) {
    return { port: null, reason: 'no-dev-server' }
  }

  const requested = (env.HERMES_DESKTOP_CDP_PORT ?? '').trim()

  if (!requested) {
    return { port: null, reason: 'not-requested' }
  }

  if (OPT_OUT.has(requested.toLowerCase())) {
    return { port: null, reason: 'opted-out' }
  }

  const port = Number(requested)

  if (!Number.isInteger(port) || port < MIN_PORT || port > MAX_PORT) {
    return { port: null, reason: 'invalid-port' }
  }

  return { port, reason: null }
}

/** One-line explanation for a closed port, or null when it opened. */
function describeDevCdpDecision(decision: DevCdpDecision): string | null {
  switch (decision.reason) {
    case null:
      return null

    case 'invalid-port':
      return `HERMES_DESKTOP_CDP_PORT is not a valid port (expected an integer ${MIN_PORT}-${MAX_PORT}, or "off"); renderer debugging is disabled.`

    case 'opted-out':
      return 'renderer debugging disabled by HERMES_DESKTOP_CDP_PORT.'

    // Packaged, dist-run, and default dev runs without explicit opt-in are
    // closed by design — not worth a line of startup noise.
    case 'packaged':

    case 'no-dev-server':

    case 'not-requested':
      return null
  }
}

export { DEFAULT_PORT, describeDevCdpDecision, resolveDevCdpPort }
export type { DevCdpDecision }
