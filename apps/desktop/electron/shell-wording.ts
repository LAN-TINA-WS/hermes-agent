// Main-process copy the redesigned shell rewords (Gateway → Machines). Classic keeps
// `main`'s text verbatim; the redesign gets its own. The renderer's catalog does this for its
// strings (src/i18n/redesign); these messages are built in main, so they follow the same
// shell choice from the machine's shared UI preferences (window-chrome.ts), adopted where
// main reads and re-applies it. Messages resolve at use time, so a toggle needs no restart.

import { getElectronLocale } from './i18n'
import { portalShellPreferred } from './window-chrome'

let portalShell = portalShellPreferred(null)

/** Adopt the shell choice from the shared UI preferences; returns whether it is the redesign. */
export function adoptShellPreference(values: Readonly<Record<string, string>> | null | undefined): boolean {
  portalShell = portalShellPreferred(values)

  return portalShell
}

const pick = (classic: string, redesign: string, zhClassic: string, zhRedesign: string) => {
  const locale = getElectronLocale()

  if (locale === 'zh' || locale === 'zh-hant') {
    return portalShell ? zhRedesign : zhClassic
  }

  return portalShell ? redesign : classic
}

export const shellMessages = {
  remoteSessionExpired: () =>
    pick(
      'Your remote gateway session has expired. Open Settings → Gateway and click "Sign in" again.',
      'Your remote gateway session has expired. Open Settings → Machines and click "Sign in" again.',
      '远程网关登录会话已过期。请打开 设置 → 网关 并重新点击「登录」。',
      '远程主机登录会话已过期。请打开 设置 → 主机 并重新点击「登录」。'
    ),
  remoteUnsignedOauth: () =>
    pick(
      'Remote Hermes gateway uses OAuth, but you are not signed in. ' +
        'Open Settings → Gateway and click "Sign in", or switch back to Local.',
      'The remote Hermes machine uses OAuth, but you are not signed in. ' +
        'Open Settings → Machines and click "Sign in", or switch back to Local.',
      '远程 Hermes 网关使用 OAuth 认证，但您尚未登录。请打开 设置 → 网关 并点击「登录」，或切回本地模式。',
      '远程 Hermes 主机使用 OAuth 认证，但您尚未登录。请打开 设置 → 主机 并点击「登录」，或切回本地模式。'
    ),
  switchToLocalMode: () =>
    pick(
      'or switch to Local mode in Settings → Gateway. ',
      'or switch to Local mode in Settings → Machines. ',
      '或在 设置 → 网关 中切回本地模式。',
      '或在 设置 → 主机 中切回本地模式。'
    ),
  ticketSessionRejected: () =>
    pick(
      'Reached the gateway over HTTP, but the OAuth session was rejected while minting a WebSocket ticket. ' +
        'Open Settings → Gateway and sign in again.',
      'Reached the machine over HTTP, but the OAuth session was rejected while minting a WebSocket ticket. ' +
        'Open Settings → Machines and sign in again.',
      '已通过 HTTP 连接到网关，但在签发 WebSocket 票据时 OAuth 会话被拒绝。请打开 设置 → 网关 重新登录。',
      '已通过 HTTP 连接到主机，但在签发 WebSocket 票据时 OAuth 会话被拒绝。请打开 设置 → 主机 重新登录。'
    ),
  plainTextStoragePrompt: () =>
    pick(
      'confirm the plain-text storage option when prompted in Settings → Gateway, ',
      'confirm the plain-text storage option when prompted in Settings → Machines, ',
      '在 设置 → 网关 提示时确认明文存储选项，',
      '在 设置 → 主机 提示时确认明文存储选项，'
    ),
  cloudNotSignedIn: () =>
    pick(
      'You are not signed in to Hermes Cloud. Open Settings → Gateway, choose Hermes Cloud, and sign in.',
      'You are not signed in to Hermes Cloud. Open Settings → Machines, choose Hermes Cloud, and sign in.',
      '您尚未登录 Hermes Cloud。请打开 设置 → 网关，选择 Hermes Cloud 并登录。',
      '您尚未登录 Hermes Cloud。请打开 设置 → 主机，选择 Hermes Cloud 并登录。'
    ),
  cloudSessionExpired: () =>
    pick(
      'Your Hermes Cloud session has expired. Open Settings → Gateway and sign in again.',
      'Your Hermes Cloud session has expired. Open Settings → Machines and sign in again.',
      '您的 Hermes Cloud 登录会话已过期。请打开 设置 → 网关 重新登录。',
      '您的 Hermes Cloud 登录会话已过期。请打开 设置 → 主机 重新登录。'
    ),
  remoteTokenMissing: () =>
    pick(
      'Remote Hermes gateway is selected, but no session token is saved. ' +
        'Open Settings → Gateway and save a token, or switch back to Local.',
      'A remote Hermes machine is selected, but no session token is saved. ' +
        'Open Settings → Machines and save a token, or switch back to Local.',
      '当前已选择远程 Hermes 网关，但尚未保存会话令牌。请打开 设置 → 网关 保存令牌，或切回本地模式。',
      '当前已选择远程 Hermes 主机，但尚未保存会话令牌。请打开 设置 → 主机 保存令牌，或切回本地模式。'
    ),
  nativeSignInTimedOut: () =>
    pick(
      'Native sign-in timed out. The browser window may not have completed sign-in; open Settings → Gateway and try again.',
      'Native sign-in timed out. The browser window may not have completed sign-in; open Settings → Machines and try again.',
      '原生登录已超时。浏览器窗口可能尚未完成登录；请打开 设置 → 网关 后重试。',
      '原生登录已超时。浏览器窗口可能尚未完成登录；请打开 设置 → 主机 后重试。'
    ),
  oauthWindowTitle: () => pick('Sign in to Hermes gateway', 'Sign in to Hermes', '登录到 Hermes 网关', '登录到 Hermes')
}
