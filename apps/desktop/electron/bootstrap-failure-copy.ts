/**
 * User-facing copy for a failed first-run install (bootstrap).
 *
 * The install runner reports the manifest stage name that failed (see
 * electron/bootstrap-runner.ts and the stage manifests in scripts/install.ps1 /
 * scripts/install.sh) plus the raw error text. This module turns that into an
 * Error.message the install overlay can show verbatim: a plain lead sentence
 * naming the step in everyday words and what to do next, with the raw error on
 * a trailing "Details:" line.
 *
 * Pure module: no Electron imports, unit-tested next to it.
 */

import { type ElectronLocale, getElectronLocale } from './i18n'

/** Manifest stage name -> everyday label. Unknown names fall back to humanizeStageName. */
export const BOOTSTRAP_STAGE_LABELS: ReadonlyMap<string, string> = new Map([
  // scripts/install.ps1 manifest
  ['uv', 'Package installer'],
  ['git', 'Git'],
  ['node', 'Node.js'],
  ['system-packages', 'System packages'],
  ['repository', 'Hermes source code'],
  ['python', 'Python runtime'],
  ['venv', 'Python environment'],
  ['dependencies', 'Python packages'],
  ['node-deps', 'Browser tool packages'],
  ['desktop', 'Desktop app build'],
  ['platform-sdks', 'Platform tools'],
  ['configure', 'Settings'],
  ['config-templates', 'Settings templates'],
  ['path', 'Hermes command'],
  ['gateway', 'Hermes service'],
  ['bootstrap-marker', 'Finishing touches'],
  // scripts/install.sh manifest (names that differ from the Windows one)
  ['prerequisites', 'System prerequisites'],
  ['python-deps', 'Python packages'],
  ['config', 'Settings'],
  ['setup', 'Settings'],
  ['complete', 'Finishing touches']
])

const BOOTSTRAP_STAGE_LABELS_ZH: ReadonlyMap<string, string> = new Map([
  ['uv', '包管理器'],
  ['git', 'Git'],
  ['node', 'Node.js'],
  ['system-packages', '系统依赖包'],
  ['repository', 'Hermes 源代码'],
  ['python', 'Python 运行时'],
  ['venv', 'Python 虚拟环境'],
  ['dependencies', 'Python 依赖包'],
  ['node-deps', '浏览器工具包'],
  ['desktop', '桌面端应用构建'],
  ['platform-sdks', '平台工具链'],
  ['configure', '基础配置'],
  ['config-templates', '配置模板'],
  ['path', 'Hermes 命令行'],
  ['gateway', 'Hermes 后台服务'],
  ['bootstrap-marker', '收尾配置'],
  ['prerequisites', '系统前置组件'],
  ['python-deps', 'Python 依赖包'],
  ['config', '基础配置'],
  ['setup', '基础配置'],
  ['complete', '收尾配置']
])

const BOOTSTRAP_STAGE_LABELS_ZH_HANT: ReadonlyMap<string, string> = new Map([
  ['uv', '套件管理工具'],
  ['git', 'Git'],
  ['node', 'Node.js'],
  ['system-packages', '系統相依套件'],
  ['repository', 'Hermes 原始碼'],
  ['python', 'Python 執行階段'],
  ['venv', 'Python 虛擬環境'],
  ['dependencies', 'Python 套件'],
  ['node-deps', '瀏覽器工具套件'],
  ['desktop', '桌面端應用程式建置'],
  ['platform-sdks', '平台工具'],
  ['configure', '設定'],
  ['config-templates', '設定範本'],
  ['path', 'Hermes 命令'],
  ['gateway', 'Hermes 服務'],
  ['bootstrap-marker', '收尾步驟'],
  ['prerequisites', '系統前置需求'],
  ['python-deps', 'Python 套件'],
  ['config', '設定'],
  ['setup', '設定'],
  ['complete', '收尾步驟']
])

/** `system-packages` -> `System packages`. */
export function humanizeStageName(stage: string): string {
  const words = stage.replace(/[-_]+/g, ' ').trim()

  return words ? words.charAt(0).toUpperCase() + words.slice(1) : ''
}

export function bootstrapStageLabel(
  stage: string | null | undefined,
  locale: ElectronLocale = getElectronLocale()
): string | null {
  if (!stage) {
    return null
  }

  if (locale === 'zh') {
    return BOOTSTRAP_STAGE_LABELS_ZH.get(stage) ?? BOOTSTRAP_STAGE_LABELS.get(stage) ?? humanizeStageName(stage)
  }

  if (locale === 'zh-hant') {
    return BOOTSTRAP_STAGE_LABELS_ZH_HANT.get(stage) ?? BOOTSTRAP_STAGE_LABELS.get(stage) ?? humanizeStageName(stage)
  }

  return BOOTSTRAP_STAGE_LABELS.get(stage) ?? humanizeStageName(stage)
}

const BOOTSTRAP_FAILURE_REMEDY =
  'Common causes: no internet connection, antivirus blocking the installer, or another copy of Hermes running. ' +
  'Close other Hermes windows and choose Reload and retry; if it fails again, open the logs and send them to support.'

const BOOTSTRAP_FAILURE_REMEDY_ZH =
  '常见原因：网络连接中断、杀毒软件拦截了安装程序，或已有另一个 Hermes 正在运行。' +
  '请关闭其他 Hermes 窗口后选择“重新加载并重试”；若仍失败，请打开日志并联系支持。'

const BOOTSTRAP_FAILURE_REMEDY_ZH_HANT =
  '常見原因：網路連線中斷、防毒軟體攔截了安裝程式，或已有另一個 Hermes 正在執行。' +
  '請關閉其他 Hermes 視窗後選擇「重新載入並重試」；若仍失敗，請開啟日誌並聯絡支援。'

/**
 * Build the Error.message for a failed bootstrap. First line is the plain
 * explanation; the raw error follows on its own "Details:" line.
 */
export function describeBootstrapFailure(
  failedStage: string | null | undefined,
  rawError: unknown,
  locale: ElectronLocale = getElectronLocale()
): string {
  const label = bootstrapStageLabel(failedStage, locale)

  if (locale === 'zh') {
    const lead = label ? `安装 Hermes 时在「${label}」步骤中止。` : '安装 Hermes 未能完成即中止。'
    const details = typeof rawError === 'string' && rawError.trim() ? rawError.trim() : '未知错误'

    return `${lead} ${BOOTSTRAP_FAILURE_REMEDY_ZH}\n详细信息：${details}`
  }

  if (locale === 'zh-hant') {
    const lead = label ? `安裝 Hermes 時在「${label}」步驟中止。` : '安裝 Hermes 未能完成即中止。'
    const details = typeof rawError === 'string' && rawError.trim() ? rawError.trim() : '未知錯誤'

    return `${lead} ${BOOTSTRAP_FAILURE_REMEDY_ZH_HANT}\n詳細資訊：${details}`
  }

  const lead = label
    ? `Setting up Hermes stopped during the '${label}' step.`
    : 'Setting up Hermes stopped before it could finish.'

  const details = typeof rawError === 'string' && rawError.trim() ? rawError.trim() : 'unknown error'

  return `${lead} ${BOOTSTRAP_FAILURE_REMEDY}\nDetails: ${details}`
}

/**
 * Error.message for an installed Hermes with a piece missing (source tree,
 * Python environment). The renderer's install overlay offers the Repair install
 * button ('hermes:bootstrap:repair'), so the copy points there. `whatIsMissing`
 * names the missing part and its path, e.g. "Python environment missing at /x".
 */
export function missingInstallPartMessage(
  whatIsMissing: string,
  locale: ElectronLocale = getElectronLocale()
): string {
  if (locale === 'zh') {
    return (
      'Hermes 安装文件不完整（可能已被误删或被杀毒软件隔离）。' +
      '请选择下方的“修复安装”以恢复组件——您的聊天记录和设置不会受影响。' +
      `详细信息：${whatIsMissing}`
    )
  }

  if (locale === 'zh-hant') {
    return (
      'Hermes 安裝檔案不完整（可能已被誤刪或被防毒軟體隔離）。' +
      '請選擇下方的「修復安裝」以還原元件——您的對話與設定不會受影響。' +
      `詳細資訊：${whatIsMissing}`
    )
  }

  return (
    "Part of Hermes' installation is missing (it may have been deleted or quarantined by antivirus). " +
    'Choose Repair install below to put it back — your chats and settings are not affected. ' +
    `Details: ${whatIsMissing}`
  )
}
