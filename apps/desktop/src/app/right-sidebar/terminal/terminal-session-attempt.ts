import type { Terminal } from '@xterm/xterm'
import type { RefObject } from 'react'

import type { HermesTerminalSession } from '@/global'
import { translateNow } from '@/i18n'
import { getRuntimeI18nLocale } from '@/i18n/runtime'
import { hostHas } from '@/lib/host-capabilities'

import { defaultTerminalGateway, runsOverSsh, terminalGatewayOf } from './terminal-gateway'
import { $terminals, adoptTerminalGateway, markTerminalPersistent, removeExitedTerminal } from './terminals'

type TerminalApi = Window['hermesDesktop']['terminal']

export type TerminalStatus = 'closed' | 'open' | 'starting' | 'reconnecting'

// Status line written when a persistent PTY stream ends, keyed by exit signal.
const TERMINAL_EXIT_MESSAGES: Record<string, string> = {
  disconnected: 'Terminal disconnected. Press Enter to reconnect to the same shell.',
  expired: 'Terminal expired or exited. Press Enter to create a new shell.',
  superseded: 'Terminal is attached in another window. Press Enter to take it back.',
  denied: 'Terminal access denied. Check your sign-in and profile, then press Enter to retry.',
  capacity: 'Terminal capacity reached. Close another terminal, then press Enter to retry.',
  'signed-out': 'Signed out of Hermes. Sign this browser in again, then press Enter to reconnect.'
}

const TERMINAL_EXIT_MESSAGES_ZH: Record<string, string> = {
  disconnected: '终端已断开连接。按 Enter 重新连接到同一个 shell。',
  expired: '终端已过期或退出。按 Enter 创建新的 shell。',
  superseded: '终端已在另一个窗口中连接。按 Enter 接回此终端。',
  denied: '终端访问被拒绝。请检查你的登录状态和配置，然后按 Enter 重试。',
  capacity: '终端数量已达上限。请关闭其他终端，然后按 Enter 重试。',
  'signed-out': '已退出登录 Hermes。请在此浏览器中重新登录，然后按 Enter 重新连接。'
}

const TERMINAL_EXIT_MESSAGES_ZH_HANT: Record<string, string> = {
  disconnected: '終端機已中斷連線。按 Enter 重新連線至同一個 shell。',
  expired: '終端機已過期或結束。按 Enter 建立新的 shell。',
  superseded: '終端機已在另一個視窗中連線。按 Enter 接回此終端機。',
  denied: '終端機存取遭拒。請檢查你的登入狀態與設定檔，然後按 Enter 重試。',
  capacity: '終端機數量已達上限。請關閉其他終端機，然後按 Enter 重試。',
  'signed-out': '已登出 Hermes。請在此瀏覽器中重新登入，然後按 Enter 重新連線。'
}

function terminalExitMessage(signal: string): string {
  const locale = getRuntimeI18nLocale()

  if (locale === 'zh') {
    return TERMINAL_EXIT_MESSAGES_ZH[signal] || '终端已断开连接。按 Enter 重新连接。'
  }

  if (locale === 'zh-hant') {
    return TERMINAL_EXIT_MESSAGES_ZH_HANT[signal] || '終端機已中斷連線。按 Enter 重新連線。'
  }

  return TERMINAL_EXIT_MESSAGES[signal] || 'Terminal disconnected. Press Enter to reconnect.'
}

function terminalStatusText(en: string, zh: string, zhHant: string): string {
  const locale = getRuntimeI18nLocale()

  return locale === 'zh' ? zh : locale === 'zh-hant' ? zhHant : en
}

const TERMINAL_UNAVAILABLE_KEYS = {
  missing: 'rightSidebar.terminalGatewayRemovedBody',
  'no-shell': 'rightSidebar.terminalGatewayNoShellBody'
} as const

// True once the page/app is tearing down (Cmd+Q, Alt+F4, window close, reload).
// App quit kills the PTYs from the main process, which fires onExit in the
// renderer — but React skips effect cleanups on teardown, so the per-instance
// `disposed` flag never flips. Without this guard those teardown exits would call
// closeTerminal() and wipe the persisted terminal list right before relaunch
// reads it. A real `exit`/Ctrl-D still closes the tab (flag stays false).
let appTearingDown = false

if (typeof window !== 'undefined') {
  const markTearingDown = () => {
    appTearingDown = true
  }

  window.addEventListener('pagehide', markTearingDown)
  window.addEventListener('beforeunload', markTearingDown)
  window.addEventListener('pageshow', () => {
    appTearingDown = false
  })
}

interface SessionAttemptOptions {
  isDisposed: () => boolean
  /** True while restored local history is parsing; its query replies must not reach the shell. */
  isReplayingHistory: () => boolean
  /** The attempt adopted a live session: seed size, shell name and selection. */
  onStarted: (session: HermesTerminalSession) => void
  /** Cwd for the next shell; read at each start so a retry follows a `cd`. */
  resolveCwd: () => string
  /** Runs once start metadata says whether the server replays history itself. */
  restoreHistory: () => void
  sessionIdRef: RefObject<string | null>
  setStatus: (status: TerminalStatus) => void
  term: Terminal
  terminalApi: TerminalApi
  /** Live output of a renderer-owned (non-persistent) shell. */
  writeOutput: (data: string) => void
}

export interface SessionAttemptController {
  /** Keystrokes and xterm replies from `term.onData`. */
  input: (data: string) => void
  /** Whether the current shell is server-owned (replayed and resumed by the server). */
  isPersistent: () => boolean
  /** Release the current attempt: unsubscribe, then detach or dispose its shell. */
  release: () => void
  start: () => void
}

// One shell attachment per terminal tab at a time. Each start supersedes the
// previous attempt; an attempt that disconnects or loses its persistent stream,
// or a browser-host start that fails, arms Enter to start (or resume) the next
// one in the same scrollback.
export function createSessionAttemptController(
  id: string,
  {
    isDisposed,
    isReplayingHistory,
    onStarted,
    resolveCwd,
    restoreHistory,
    sessionIdRef,
    setStatus,
    term,
    terminalApi,
    writeOutput
  }: SessionAttemptOptions
): SessionAttemptController {
  let persistent = Boolean($terminals.get().find(tab => tab.id === id)?.persistent)
  let resumeOnly = persistent
  let replayWrites = 0
  let retrySession: (() => void) | null = null
  let cleanupAttempt: (() => void) | null = null

  const startSession = () => {
    cleanupAttempt?.()
    let current = true
    let attemptSessionId: string | null = null

    const releaseSession = (sid: string) =>
      persistent && terminalApi.detach ? terminalApi.detach(sid) : terminalApi.dispose(sid)

    const subscriptions: Array<() => void> = []

    const release = () => {
      current = false
      subscriptions.splice(0).forEach(unsubscribe => unsubscribe())

      if (attemptSessionId) {
        const sid = attemptSessionId
        attemptSessionId = null

        if (sessionIdRef.current === sid) {
          sessionIdRef.current = null
        }

        void releaseSession(sid)
      }
    }

    cleanupAttempt = release

    // Arm Enter to start (or resume) the next attempt in the same scrollback.
    const armRetry = (message: string) => {
      setStatus('closed')
      retrySession = startSession
      term.write(`${message}\r\n`)
    }

    const showUnavailable = (reason: keyof typeof TERMINAL_UNAVAILABLE_KEYS) => {
      restoreHistory()
      setStatus('closed')
      term.write(`\r\n${translateNow(TERMINAL_UNAVAILABLE_KEYS[reason])}\r\n`)
    }

    // The tab's own gateway; a tab from an older Desktop takes the one picked
    // in Sessions (never the window-backend route, which a pick doesn't move)
    // and records it BEFORE the start, so a failed start retries on it too.
    const tab = $terminals.get().find(entry => entry.id === id)

    if (tab?.gatewayRemoved) {
      showUnavailable('missing')

      return
    }

    const gateway = terminalGatewayOf(tab) ?? defaultTerminalGateway()

    if (gateway) {
      adoptTerminalGateway(id, gateway)
    }

    void terminalApi
      // Prefer the last observed cwd so retry/relaunch stays in the same directory.
      .start({ cols: term.cols, cwd: resolveCwd(), restoreKey: id, resumeOnly, rows: term.rows, ...gateway })
      .then(async session => {
        // No registry to pick from (Webapp, early boot): main routed it.
        if (!gateway && session.connectionId) {
          adoptTerminalGateway(id, { connectionId: session.connectionId })
        }

        if (session.unavailable) {
          // The gateway is gone or has no shell: an exited tab, never a
          // local shell under the remote's name.
          if (!isDisposed() && current) {
            showUnavailable(session.unavailable)
          }

          return
        }

        persistent = Boolean(session.persistent)
        resumeOnly = persistent

        if (persistent) {
          markTerminalPersistent(id)
        }

        if (isDisposed() || !current) {
          void releaseSession(session.id)

          return
        }

        restoreHistory()
        attemptSessionId = session.id
        sessionIdRef.current = session.id
        onStarted(session)

        subscriptions.push(
          terminalApi.onData(session.id, (data, options) => {
            if (!current || isDisposed()) {
              return
            }

            if (options?.replay) {
              ++replayWrites
              term.write(data, () => {
                --replayWrites
              })
            } else if (persistent) {
              term.write(data)
            } else {
              writeOutput(data)
            }
          }),
          terminalApi.onExit(session.id, exit => {
            if (!current || isDisposed() || appTearingDown) {
              return
            }

            release()

            if (persistent && exit.signal) {
              resumeOnly = exit.signal !== 'expired'
              armRetry(`\r\n${terminalExitMessage(exit.signal)}`)

              return
            }

            if (exit.signal === 'disconnected') {
              armRetry(`\r\n${translateNow('rightSidebar.terminalDisconnectedBody')}`)

              return
            }

            // Only a current process exit removes the persisted tab.
            removeExitedTerminal(id)
          })
        )

        if (persistent && terminalApi.onState) {
          subscriptions.push(
            terminalApi.onState(session.id, state => {
              if (!current || isDisposed() || appTearingDown) {
                return
              }

              setStatus(state === 'disconnected' ? 'closed' : state)

              if (state === 'reconnecting') {
                term.write(
                  terminalStatusText(
                    '\r\nTerminal disconnected. Reconnecting to the same shell…\r\n',
                    '\r\n终端已断开连接。正在重新连接到同一个 shell…\r\n',
                    '\r\n終端機已中斷連線。正在重新連線至同一個 shell…\r\n'
                  )
                )
              }
            })
          )
        }

        // onExit may replay a buffered exit before returning its unsubscribe.
        if (!current) {
          release()

          return
        }

        const attached = await terminalApi.attach(session.id)

        if (!attached) {
          throw new Error(
            terminalStatusText(
              'Terminal session disappeared before its output stream attached',
              '终端会话在输出流连接前已消失',
              '終端機工作階段在輸出串流連線前已消失'
            )
          )
        }

        if (isDisposed() || !current) {
          return
        }

        if (!persistent) {
          setStatus('open')
        }

        window.requestAnimationFrame(() => {
          if (current && !isDisposed()) {
            term.clearSelection()
          }
        })
      })
      .catch(error => {
        if (isDisposed() || !current) {
          return
        }

        release()
        const signal = error && typeof error === 'object' && 'signal' in error ? error.signal : null
        const message = error instanceof Error ? error.message : String(error)

        if (signal === 'exited') {
          // The shell exited while no tab was attached: close the tab, as an attached exit does.
          removeExitedTerminal(id)
        } else if (signal === 'expired') {
          resumeOnly = false
          armRetry(terminalExitMessage('expired'))
        } else if (hostHas('retryTerminalSpawn') || runsOverSsh(gateway)) {
          // A browser host or an SSH gateway can come back (host offline,
          // tunnel still connecting): Enter tries again.
          armRetry(
            terminalStatusText(
              `Terminal failed to start: ${message}. Press Enter to retry.`,
              `终端启动失败：${message}。按 Enter 重试。`,
              `終端機啟動失敗：${message}。按 Enter 重試。`
            )
          )
        } else {
          // A local shell on native Desktop: a failed spawn shows its error
          // and the tab stays closed, as on main. Retrying it fails the same way.
          setStatus('closed')
          term.write(
            terminalStatusText(
              `Terminal failed to start: ${message}\r\n`,
              `终端启动失败：${message}\r\n`,
              `終端機啟動失敗：${message}\r\n`
            )
          )
        }
      })
  }

  const input = (data: string) => {
    if (replayWrites || isReplayingHistory()) {
      return
    }

    const sessionId = sessionIdRef.current

    if (!sessionId && retrySession && data === '\r') {
      const retry = retrySession
      retrySession = null
      setStatus('starting')
      retry()

      return
    }

    if (sessionId) {
      void terminalApi.write(sessionId, data)
    }
  }

  return {
    input,
    isPersistent: () => persistent,
    release: () => cleanupAttempt?.(),
    start: startSession
  }
}
