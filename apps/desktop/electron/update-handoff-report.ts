// Report a detached update's result once, where boot passes the update gate.

import path from 'node:path'

import type { Dialog, Shell } from 'electron'

import { type HandoffResult, readAndConsumeHandoffResult, type ReleaseHolder } from './handoff-result'
import { getElectronLocale } from './i18n'
import { closableReleaseHolders } from './release-holder-consent'
import { explainUpdateStop, readStoppedRun } from './update-stop-remedy'

function loc(en: string, zh: string, zhHant: string): string {
  const locale = getElectronLocale()
  if (locale === 'zh') return zh
  if (locale === 'zh-hant') return zhHant
  return en
}

export interface HandoffReportHost {
  hermesHome: string
  /** Marker line 2 of the run this boot parked on (C2 started_at match), else null. */
  expectedStartedAt: number | null
  /** Stable run id of that marker (survives heartbeat refreshes), else null. */
  expectedRunId: string | null
  log: (line: string) => void
  dialog: Pick<Dialog, 'showMessageBox'>
  shell: Pick<Shell, 'showItemInFolder'>
  /** The menu's open-updates path (queued until the renderer is ready). */
  openUpdates: () => void
  /** The user consented to closing these programs: record it and run the update again. */
  closeHoldersAndRetry?: (holders: ReleaseHolder[]) => void
}

/** The run identity a live marker carried when the boot gate saw it. */
export interface ParkedRun {
  startedAt: number | null
  runId: string | null
}

/**
 * The run a boot wait parked on: the result reported when the wait ends is
 * that run's, never an older one's. The run id is stable across the scripts'
 * line-2 heartbeat, including when the wait first saw the marker mid-update;
 * line 2 is kept only for older result producers that write no run id.
 */
export function parkedRunReport() {
  let parked: ParkedRun = { startedAt: null, runId: null }

  return {
    park: (marker: ParkedRun) => {
      parked = marker
    },
    report: (host: Omit<HandoffReportHost, 'expectedStartedAt' | 'expectedRunId'>) =>
      reportHandoffResult({ ...host, expectedStartedAt: parked.startedAt, expectedRunId: parked.runId })
  }
}

/**
 * The detached hand-off script (scripts/desktop-update/windows.ps1) runs hidden;
 * its result file is the ONLY way the user learns a detached update
 * failed. Consume it exactly once, here, right where boot passes the
 * update gate — success gets a log line, failure gets a real dialog
 * (previously a failed detached update was indistinguishable from
 * "nothing happened").
 */
export function reportHandoffResult(host: HandoffReportHost): void {
  try {
    const result = readAndConsumeHandoffResult(host.hermesHome, {
      expectedStartedAt: host.expectedStartedAt,
      expectedRunId: host.expectedRunId,
      log: host.log
    })

    if (result && result.ok && result.warnings.length && !result.manual) {
      // Committed, but follow-up work failed (C2/C3): the user IS on the new
      // version, so this is a non-blocking notice, never "previous version".
      host.log(`[updates] detached update finished with warnings: ${result.warnings.join(' | ')}`)
      void host.dialog.showMessageBox({
        type: 'info',
        title: loc('Hermes update', 'Hermes 更新', 'Hermes 更新'),
        message: loc(
          'Hermes updated, but some follow-up steps need another try',
          'Hermes 已更新，但部分后续步骤需要重试',
          'Hermes 已更新，但部分後續步驟需要重試'
        ),
        detail: `${result.warnings.join('\n')}\n\n${loc(
          'Hermes retries them on the next launch or the next update.',
          'Hermes 会在下次启动或下次更新时重试这些步骤。',
          'Hermes 會在下次啟動或下次更新時重試這些步驟。'
        )}`
      })
    } else if (result && result.ok && result.manual && result.releaseHolders.length && host.closeHoldersAndRetry) {
      reportReleaseHolders(host, result.releaseHolders, result.message)
    } else if (result && result.ok && result.manual) {
      // Update landed but the user must act (reopen/reinstall/sandbox). On
      // machines with no shim browser and no notifier this dialog is the
      // FIRST time the message is visible — it must not be a log line.
      host.log(`[updates] detached update finished with manual action (branch ${result.branch}): ${result.message}`)
      host.dialog.showMessageBox({
        type: 'warning',
        title: loc('Hermes update', 'Hermes 更新', 'Hermes 更新'),
        message: loc(
          'The update finished, but needs one more step',
          '更新已完成，但还需要一步操作',
          '更新已完成，但還需要一步操作'
        ),
        detail: result.message
      })
    } else if (result && result.ok) {
      host.log(`[updates] detached update finished OK (branch ${result.branch})`)
    } else if (result) {
      reportFailedHandoff(host, result)
    }
  } catch (err) {
    host.log(`[updates] could not read hand-off result: ${(err as Error).message}`)
  }
}

/** A failed run: name the stop its own receipt recorded, and offer the way out that stop has. */
function reportFailedHandoff(host: HandoffReportHost, result: HandoffResult): void {
  // The run's own receipt names the stop the updater took (it is written
  // before this dialog renders). Matched by correlation id, so an older
  // run's stop can never explain this one.
  const stop: ReturnType<typeof readStoppedRun> = readStoppedRun(host.hermesHome, result.runId)
  const explained: ReturnType<typeof explainUpdateStop> = explainUpdateStop(stop?.stopClass ?? null)
  const handoffLogPath = path.join(host.hermesHome, 'logs', 'desktop-update-handoff.log')

  host.log(
    `[updates] detached update FAILED (exit ${result.exitCode}): ${result.message}` +
      (stop === null ? '' : ` (stop_class ${stop.stopClass})`)
  )

  // Async so boot is not blocked behind the dialog; the response handlers
  // reuse the menu's open-updates path (queued until the renderer is ready)
  // and the same reveal primitive as 'hermes:logs:reveal'.
  void host.dialog
    .showMessageBox({
      type: 'error',
      title: loc('Hermes update', 'Hermes 更新', 'Hermes 更新'),
      message: explained?.message ?? loc("Hermes couldn't finish updating", 'Hermes 无法完成更新', 'Hermes 無法完成更新'),
      detail:
        explained === null
          ? loc(
              "You're still on the previous version and can keep using it. Try the update again, or open the update log to report the problem.\n\n",
              '你当前仍在使用旧版本，可以继续正常使用。请重试更新，或打开更新日志以报告此问题。\n\n',
              '你目前仍在使用舊版本，可以繼續正常使用。請重試更新，或開啟更新日誌以回報此問題。\n\n'
            ) + `${loc('Details: ', '详情：', '詳細資訊：')}${result.message}`
          : `${explained.detail}\n\n${loc('Details: ', '详情：', '詳細資訊：')}${result.message}`,
      // A refusal is not retried: the same offer fails the same way. Its way
      // out is the channel the update settings own, so lead with that.
      buttons:
        explained === null
          ? [
              loc('Try again', '重试', '重試'),
              loc('Open log', '打开日志', '開啟日誌'),
              loc('Close', '关闭', '關閉')
            ]
          : [
              loc('Update settings', '更新设置', '更新設定'),
              loc('Open log', '打开日志', '開啟日誌'),
              loc('Close', '关闭', '關閉')
            ],
      defaultId: 0,
      cancelId: 2,
      noLink: true
    })
    .then(({ response }) => {
      if (response === 0) {
        host.openUpdates()
      } else if (response === 1) {
        host.shell.showItemInFolder(handoffLogPath)
      }
    })
}

/**
 * #101789: the update landed, but a program outside Hermes holds the Desktop app's folder. Name it
 * and offer to close it, only on an explicit click; dismissing leaves it running. A holder whose
 * program path Windows would not reveal cannot be closed from here: it is named for the user to
 * close, with no Close button that could never work.
 */
function reportReleaseHolders(host: HandoffReportHost, holders: ReleaseHolder[], message: string): void {
  const names = holders.map(holder => holder.name).join(', ')
  const closable = closableReleaseHolders(holders)
  const closableNames = closable.map(holder => holder.name).join(', ')

  const listed = holders
    .map(
      holder =>
        `• ${holder.name} (pid ${holder.pid})\n   ${
          holder.exe ||
          loc(
            'Close this one yourself (Task Manager).',
            '请自行关闭此程序（任务管理器）。',
            '請自行關閉此程式（工作管理員）。'
          )
        }`
    )
    .join('\n')

  const action = closable.length
    ? loc(
        'Hermes did not close it. Close it and retry the update now, or keep using the current app and update later.',
        'Hermes 未关闭该程序。你可以立即关闭并重试更新，或继续使用当前版本稍后再更新。',
        'Hermes 未關閉該程式。你可以立即關閉並重試更新，或繼續使用目前版本稍後再更新。'
      )
    : loc(
        'Hermes cannot close it. Close it yourself (Task Manager), then run the update again.',
        'Hermes 无法关闭该程序。请自行通过任务管理器关闭，然后重新运行更新。',
        'Hermes 無法關閉該程式。請自行透過工作管理員關閉，然後重新執行更新。'
      )

  host.log(`[updates] Desktop app swap blocked by programs outside Hermes: ${names}`)
  void host.dialog
    .showMessageBox({
      type: 'warning',
      title: loc('Hermes update', 'Hermes 更新', 'Hermes 更新'),
      message: loc(
        `${names} is blocking the Desktop app update`,
        `${names} 正在阻止桌面应用更新`,
        `${names} 正在阻擋桌面應用程式更新`
      ),
      detail:
        loc(
          `Hermes updated, but Windows would not replace the Desktop app because this program, which is not part of Hermes, is using its folder:\n\n${listed}\n\n`,
          `Hermes 已更新，但 Windows 无法替换桌面应用，因为以下非 Hermes 程序正在占用其文件夹：\n\n${listed}\n\n`,
          `Hermes 已更新，但 Windows 無法取代桌面應用程式，因為以下非 Hermes 程式正在佔用其資料夾：\n\n${listed}\n\n`
        ) + `${action}\n\n${loc('Details: ', '详情：', '詳細資訊：')}${message}`,
      buttons: closable.length
        ? [
            loc(
              `Close ${closableNames} and retry`,
              `关闭 ${closableNames} 并重试`,
              `關閉 ${closableNames} 並重試`
            ),
            loc('Not now', '暂不', '稍後再說')
          ]
        : [loc('OK', '确定', '確定')],
      defaultId: closable.length ? 1 : 0,
      cancelId: closable.length ? 1 : 0,
      noLink: true
    })
    .then(({ response }) => {
      if (closable.length && response === 0) {
        host.log(`[updates] user consented to closing ${closableNames}; retrying the update`)
        host.closeHoldersAndRetry?.(closable)
      }
    })
}
