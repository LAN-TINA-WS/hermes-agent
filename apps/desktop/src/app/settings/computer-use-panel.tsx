import { useCallback, useEffect, useRef, useState } from 'react'

import { Button } from '@/components/ui/button'
import { getActionStatus, getComputerUseStatus, grantComputerUsePermissions, type ProfileScope } from '@/hermes'
import { useI18n } from '@/i18n'
import { AlertTriangle, Check, ExternalLink, Loader2, RefreshCw, X } from '@/lib/icons'
import { upsertDesktopActionTask } from '@/store/activity'
import { notify, notifyError } from '@/store/notifications'
import type { ComputerUseStatus } from '@/types/hermes'

import { Pill } from './primitives'

interface ComputerUsePanelProps {
  /** Re-read the parent toolset list after a permission/install change so the
   *  "Configured / Needs keys" pill stays in sync. */
  onConfiguredChange?: () => void
  profile?: ProfileScope
}

// Per-OS one-liner shown when there's no TCC grant flow (Windows/Linux). macOS
// drives the permission rows instead, so it has no entry here.
function platformNote(platform: string, locale: string): string {
  if (platform === 'linux') {
    return locale === 'zh'
      ? '通过 X11/XWayland 辅助功能栈驱动桌面 — 无需权限弹窗。'
      : locale === 'zh-hant'
        ? '透過 X11/XWayland 輔助使用堆疊驅動桌面 — 無需權限彈窗。'
        : 'Drives your desktop via the X11/XWayland accessibility stack — no permission prompt.'
  }

  if (platform === 'win32') {
    return locale === 'zh'
      ? '首次运行可能会触发 cua-driver UIAccess 工作进程的 Windows SmartScreen 提示 — 请允许运行。'
      : locale === 'zh-hant'
        ? '首次執行可能會觸發 cua-driver UIAccess 工作處理程序的 Windows SmartScreen 提示 — 請允許執行。'
        : 'First run may trigger a Windows SmartScreen prompt for the cua-driver UIAccess worker — allow it.'
  }

  return ''
}

function tone(granted: boolean | null) {
  return granted === true ? 'primary' : 'muted'
}

function GrantIcon({ granted }: { granted: boolean | null }) {
  const Icon = granted === true ? Check : granted === false ? X : AlertTriangle

  return <Icon className="size-3" />
}

function PermissionRow({
  granted,
  label,
  hint,
  locale
}: {
  granted: boolean | null
  label: string
  hint: string
  locale: string
}) {
  const statusLabel =
    granted === true
      ? locale === 'zh'
        ? '已授权'
        : locale === 'zh-hant'
          ? '已授權'
          : 'Granted'
      : granted === false
        ? locale === 'zh'
          ? '未授权'
          : locale === 'zh-hant'
            ? '未授權'
            : 'Not granted'
        : locale === 'zh' || locale === 'zh-hant'
          ? '未知'
          : 'Unknown'

  return (
    <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-background/55 p-2.5">
      <div className="min-w-0">
        <span className="text-sm font-medium">{label}</span>
        <p className="mt-0.5 text-[0.7rem] text-muted-foreground">{hint}</p>
      </div>
      <Pill tone={tone(granted)}>
        <GrantIcon granted={granted} />
        {statusLabel}
      </Pill>
    </div>
  )
}

/**
 * Cross-platform Computer Use preflight card.
 *
 * cua-driver runs on macOS, Windows, and Linux, but readiness differs: macOS
 * needs two TCC grants (Accessibility + Screen Recording) that attach to
 * cua-driver's own `com.trycua.driver` identity — not Hermes — and are
 * requested via `cua-driver permissions grant` (dialog attributed to
 * CuaDriver). Windows/Linux have no TCC toggles, so readiness is driver health
 * from `cua-driver doctor`. The backend folds both into one `ready` signal.
 *
 * Binary install/upgrade stays in the cua-driver provider's post-setup runner
 * below this card (the generic ToolsetConfigPanel).
 */
export function ComputerUsePanel({ onConfiguredChange, profile }: ComputerUsePanelProps) {
  const { locale, t } = useI18n()
  const isZh = locale === 'zh'
  const isZhHant = locale === 'zh-hant'
  const [status, setStatus] = useState<ComputerUseStatus | null>(null)
  const [loading, setLoading] = useState(true)
  const [granting, setGranting] = useState(false)
  const activeRef = useRef(false)

  const refresh = useCallback(async () => {
    try {
      setStatus(await getComputerUseStatus(profile))
    } catch (err) {
      notifyError(
        err,
        isZh
          ? '无法读取 Computer Use 状态'
          : isZhHant
            ? '無法讀取 Computer Use 狀態'
            : 'Could not read Computer Use status'
      )
    } finally {
      setLoading(false)
    }
  }, [isZh, isZhHant, profile])

  // eslint-disable-next-line hermes-desktop/no-atom-mirrored-ref -- legitimate non-atom ref write (see eslint rule comment)
  useEffect(() => {
    activeRef.current = true
    void refresh()

    return () => void (activeRef.current = false)
  }, [refresh])

  const grant = useCallback(async () => {
    setGranting(true)

    try {
      const started = await grantComputerUsePermissions(profile)

      if (!started.ok) {
        notifyError(
          new Error('spawn failed'),
          isZh ? '无法请求权限' : isZhHant ? '無法請求權限' : 'Could not request permissions'
        )

        return
      }

      notify({
        kind: 'info',
        title: isZh ? '请在系统设置中批准' : isZhHant ? '請在系統設定中核准' : 'Approve in System Settings',
        message: isZh
          ? 'macOS 将弹出归属于 CuaDriver 的权限对话框。批准后返回此处即可。'
          : isZhHant
            ? 'macOS 將彈出歸屬於 CuaDriver 的權限對話框。核准後返回此處即可。'
            : 'macOS will show a permission dialog attributed to CuaDriver. Approve it, then return here.'
      })

      // The driver waits for the user to flip the switch — poll until it exits.
      for (let attempt = 0; attempt < 150 && activeRef.current; attempt += 1) {
        await new Promise(resolve => window.setTimeout(resolve, 1500))

        if (!activeRef.current) {
          break
        }

        const polled = await getActionStatus(started.name, 200, profile)
        upsertDesktopActionTask(polled)

        if (!polled.running) {
          break
        }
      }

      if (activeRef.current) {
        await refresh()
        onConfiguredChange?.()
      }
    } catch (err) {
      if (activeRef.current) {
        notifyError(err, isZh ? '无法请求权限' : isZhHant ? '無法請求權限' : 'Could not request permissions')
      }
    } finally {
      if (activeRef.current) {
        setGranting(false)
      }
    }
  }, [isZh, isZhHant, onConfiguredChange, profile, refresh])

  if (loading) {
    return (
      <div className="flex items-center gap-2 px-1 text-xs text-muted-foreground">
        <Loader2 className="size-3.5 animate-spin" />
        {isZh
          ? '正在检查 Computer Use 状态…'
          : isZhHant
            ? '正在檢查 Computer Use 狀態…'
            : 'Checking Computer Use status…'}
      </div>
    )
  }

  if (!status) {
    return null
  }

  if (!status.platform_supported) {
    return (
      <p className="px-1 text-xs text-muted-foreground">
        {isZh
          ? `当前平台（${status.platform}）不支持 Computer Use。`
          : isZhHant
            ? `目前平台（${status.platform}）不支援 Computer Use。`
            : `Computer Use isn't supported on this platform (${status.platform}).`}
      </p>
    )
  }

  if (!status.installed) {
    return (
      <p className="px-1 text-xs text-muted-foreground">
        {isZh
          ? '请在下方安装 cua-driver 后端以控制此设备。'
          : isZhHant
            ? '請在下方安裝 cua-driver 後端以控制此裝置。'
            : 'Install the cua-driver backend below to drive this machine.'}
        {status.can_grant &&
          (isZh
            ? ' 然后在此处授予辅助功能和屏幕录制权限。'
            : isZhHant
              ? ' 然後在此處授予輔助使用與螢幕錄製權限。'
              : ' Then grant Accessibility and Screen Recording here.')}
      </p>
    )
  }

  const failingChecks = status.checks.filter(c => c.status !== 'ok')

  return (
    <div className="grid gap-2">
      <div className="flex flex-wrap items-center justify-between gap-2 px-1">
        <div className="min-w-0">
          {status.can_grant ? (
            <p className="text-[0.72rem] text-muted-foreground">
              {isZh
                ? '权限绑定到 CuaDriver 自身身份（com.trycua.driver），而非 Hermes — 因此弹窗会显示为实际控制你 Mac 的进程。'
                : isZhHant
                  ? '權限綁定至 CuaDriver 自身身分（com.trycua.driver），而非 Hermes — 因此彈窗會顯示為實際控制你 Mac 的處理程序。'
                  : "Grants attach to CuaDriver's own identity (com.trycua.driver), not Hermes — so the dialog is attributed to the process that drives your Mac."}
            </p>
          ) : (
            <p className="text-[0.72rem] text-muted-foreground">{platformNote(status.platform, locale)}</p>
          )}
          {status.version && <p className="text-[0.68rem] text-muted-foreground/80">{status.version}</p>}
        </div>
        <Button onClick={() => void refresh()} size="sm" variant="text">
          <RefreshCw className="size-3.5" />
          {isZh ? '重新检查' : isZhHant ? '重新檢查' : 'Recheck'}
        </Button>
      </div>

      {status.can_grant ? (
        <>
          <PermissionRow
            granted={status.accessibility}
            hint={
              isZh
                ? '允许 cua-driver 发送点击、按键并读取辅助功能树。'
                : isZhHant
                  ? '允許 cua-driver 發送點擊、按鍵並讀取輔助使用樹。'
                  : 'Lets cua-driver post clicks, keystrokes, and read the accessibility tree.'
            }
            label={t.settings.computerUse.accessibility}
            locale={locale}
          />
          <PermissionRow
            granted={status.screen_recording}
            hint={
              isZh
                ? '允许 cua-driver 截取应用窗口屏幕截图。'
                : isZhHant
                  ? '允許 cua-driver 擷取應用程式視窗螢幕截圖。'
                  : 'Lets cua-driver capture screenshots of app windows.'
            }
            label={t.settings.computerUse.screenRecording}
            locale={locale}
          />
        </>
      ) : (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-background/55 p-2.5">
          <span className="text-sm font-medium">{t.settings.computerUse.driverHealth}</span>
          <Pill tone={tone(status.ready)}>
            <GrantIcon granted={status.ready} />
            {status.ready === true
              ? isZh
                ? '就绪'
                : isZhHant
                  ? '就緒'
                  : 'Ready'
              : status.ready === false
                ? isZh
                  ? '未就绪'
                  : isZhHant
                    ? '未就緒'
                    : 'Not ready'
                : isZh || isZhHant
                  ? '未知'
                  : 'Unknown'}
          </Pill>
        </div>
      )}

      {failingChecks.map(c => (
        <p className="px-1 text-[0.7rem] text-muted-foreground" key={c.label}>
          <AlertTriangle className="mr-1 inline size-3" />
          {c.label}: {c.message}
        </p>
      ))}

      {status.error && (
        <p className="px-1 text-[0.7rem] text-muted-foreground">
          <AlertTriangle className="mr-1 inline size-3" />
          {status.error}
        </p>
      )}

      {status.ready ? (
        <div className="flex items-center gap-1.5 px-1 text-xs text-muted-foreground">
          <Check className="size-3.5" />
          {isZh
            ? 'Computer Use 已就绪。你可以让智能体截取应用画面并执行点击操作。'
            : isZhHant
              ? 'Computer Use 已就緒。你可以讓智慧體擷取應用程式畫面並執行點擊操作。'
              : 'Computer Use is ready. Ask the agent to capture an app and click around.'}
        </div>
      ) : (
        status.can_grant && (
          <Button disabled={granting} onClick={() => void grant()} size="sm">
            {granting ? <Loader2 className="size-3.5 animate-spin" /> : <ExternalLink className="size-3.5" />}
            {granting
              ? isZh
                ? '等待批准…'
                : isZhHant
                  ? '等待核准…'
                  : 'Waiting for approval…'
              : isZh
                ? '授予权限'
                : isZhHant
                  ? '授予權限'
                  : 'Grant permissions'}
          </Button>
        )
      )}
    </div>
  )
}
