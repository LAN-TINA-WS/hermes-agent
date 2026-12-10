/**
 * Locale-aware localization overlays for backend- and plugin-delivered UI catalogs.
 *
 * External plugins (such as the official `google` v1.0.2 plugin for Google AI Ultra /
 * "Connect with Gemini") return canonical English copy in `GET /api/providers/oauth`
 * (`ACCOUNT_CARD`) and runtime error messages (monthly allowance 429s, 7-day grant
 * expiry). This module translates those surfaces cleanly when the active locale is
 * Simplified or Traditional Chinese while leaving other locales untouched.
 */

import type { OAuthProvider, OAuthProviderLink, OAuthProviderStatus } from '@/types/hermes'

import { getRuntimeI18nLocale } from './runtime'
import type { Locale } from './types'

type ChineseLocale = 'zh' | 'zh-hant'

interface OAuthProviderCardOverlay {
  connections_label?: string
  disconnect_confirm?: string
  disconnect_hint?: string
  disconnect_label?: string
  links?: Readonly<Record<string, string>>
  name?: string
  plan_notice?: string
  sign_in_label?: string
  sign_out_confirm?: string
  sign_out_label?: string
  source_label?: string
  subtitle?: string
}

function resolveChineseLocale(locale?: Locale): ChineseLocale | null {
  const raw = (locale ?? getRuntimeI18nLocale()).trim().toLowerCase().replace(/_/g, '-')

  if (raw === 'zh-hant' || raw === 'zh-tw' || raw === 'zh-hk' || raw === 'zh-mo') {
    return 'zh-hant'
  }

  if (raw === 'zh' || raw.startsWith('zh-')) {
    return 'zh'
  }

  return null
}

const OAUTH_CARD_OVERLAYS: Readonly<Record<ChineseLocale, Readonly<Record<string, OAuthProviderCardOverlay>>>> = {
  zh: {
    'google-ai-ultra': {
      connections_label: 'Google 账号连接管理',
      disconnect_confirm: '此操作将撤销 Hermes 对您 Google 账号的访问权限，并移除本机凭证。',
      disconnect_label: '断开 Google 账号连接',
      links: {
        'Google Account Connections': 'Google 账号连接管理',
        'Google AI plans': 'Google AI 方案',
        'Learn more': '了解更多',
        'Unpaid Services Terms': '免费服务条款'
      },
      name: 'Google AI Ultra 方案',
      plan_notice: '请求遵循 Gemini API 免费服务条款。',
      sign_in_label: '使用 Google 登录（AI Ultra）',
      sign_out_confirm: '您在其他设备上的 Google 账号连接将继续保持有效。',
      sign_out_label: '仅在此设备退出登录',
      source_label: 'Google AI Ultra 方案',
      subtitle: '正在使用您的 Google AI Ultra 方案'
    },
    nous: {
      name: 'Nous Portal',
      subtitle: '使用您的 Nous Portal 账号'
    },
    'openai-codex': {
      name: 'ChatGPT / Codex',
      subtitle: '使用您的 OpenAI ChatGPT 订阅'
    }
  },
  'zh-hant': {
    'google-ai-ultra': {
      connections_label: 'Google 帳戶連線管理',
      disconnect_confirm: '此操作將撤銷 Hermes 對您 Google 帳戶的存取權限，並移除本機憑證。',
      disconnect_label: '中斷 Google 帳戶連線',
      links: {
        'Google Account Connections': 'Google 帳戶連線管理',
        'Google AI plans': 'Google AI 方案',
        'Learn more': '瞭解更多',
        'Unpaid Services Terms': '免費服務條款'
      },
      name: 'Google AI Ultra 方案',
      plan_notice: '請求遵循 Gemini API 免費服務條款。',
      sign_in_label: '使用 Google 登入（AI Ultra）',
      sign_out_confirm: '您在其他裝置上的 Google 帳戶連線將繼續保持有效。',
      sign_out_label: '僅在此裝置登出',
      source_label: 'Google AI Ultra 方案',
      subtitle: '正在使用您的 Google AI Ultra 方案'
    },
    nous: {
      name: 'Nous Portal',
      subtitle: '使用您的 Nous Portal 帳戶'
    },
    'openai-codex': {
      name: 'ChatGPT / Codex',
      subtitle: '使用您的 OpenAI ChatGPT 訂閱'
    }
  }
}

const OAUTH_CARD_ALIASES: Readonly<Record<string, string>> = {
  'google-account': 'google-ai-ultra',
  solstice: 'google-ai-ultra',
  'solstice-oauth': 'google-ai-ultra'
}

const GENERIC_LINK_LABELS: Readonly<Record<ChineseLocale, Readonly<Record<string, string>>>> = {
  zh: {
    'Google Account Connections': 'Google 账号连接管理',
    'Google AI plans': 'Google AI 方案',
    'Learn more': '了解更多',
    'Unpaid Services Terms': '免费服务条款'
  },
  'zh-hant': {
    'Google Account Connections': 'Google 帳戶連線管理',
    'Google AI plans': 'Google AI 方案',
    'Learn more': '瞭解更多',
    'Unpaid Services Terms': '免費服務條款'
  }
}

/** Localize a single `OAuthProviderLink` label for the active locale. */
export function localizeOAuthProviderLink(
  link: OAuthProviderLink,
  providerId?: string,
  locale?: Locale
): OAuthProviderLink {
  const zh = resolveChineseLocale(locale)

  if (!zh) {
    return link
  }

  const canonicalId = providerId ? (OAUTH_CARD_ALIASES[providerId] ?? providerId) : undefined
  const providerLinks = canonicalId ? OAUTH_CARD_OVERLAYS[zh][canonicalId]?.links : undefined
  const translated = providerLinks?.[link.label] ?? GENERIC_LINK_LABELS[zh][link.label]

  if (!translated || translated === link.label) {
    return link
  }

  return { ...link, label: translated }
}

/**
 * Localize Google AI Ultra ("Connect with Gemini") runtime status / error copy:
 * monthly allowance 429 notices, 7-day OAuth grant expiry notices, and plan eligibility errors.
 */
export function localizeOAuthProviderMessage(message: string, locale?: Locale): string {
  const zh = resolveChineseLocale(locale)

  if (!zh || !message) {
    return message
  }

  const isHant = zh === 'zh-hant'

  // Monthly allowance 429 with countdown
  const monthlyWithCountdown = message.match(
    /You've reached your monthly Google AI Ultra allowance in third-party apps\.\s*Your allowance refreshes in ([^.]+)\./i
  )

  if (monthlyWithCountdown) {
    const countdown = monthlyWithCountdown[1].trim()

    return isHant
      ? `您已達到第三方應用程式的 Google AI Ultra 每月額度上限，額度將於 ${countdown} 後重新整理。`
      : `您已达到第三方应用的 Google AI Ultra 每月额度上限，额度将于 ${countdown} 后刷新。`
  }

  if (/You've reached your monthly Google AI Ultra allowance in third-party apps/i.test(message)) {
    return isHant
      ? '您已達到第三方應用程式的 Google AI Ultra 每月額度上限，請稍後再試。'
      : '您已达到第三方应用的 Google AI Ultra 每月额度上限，请稍后再试。'
  }

  // Account-level cooldown pool message
  const poolCooldown = message.match(/Monthly allowance pool .*? is cooled down for (\d+)s/i)

  if (poolCooldown) {
    const seconds = poolCooldown[1]

    return isHant
      ? `Google AI Ultra 每月額度池冷卻中，請於 ${seconds} 秒後重試。`
      : `Google AI Ultra 每月额度池冷却中，请于 ${seconds} 秒后重试。`
  }

  // 7-day OAuth grant expiry
  if (/Google sign-in grants expire after 7 days/i.test(message)) {
    return isHant
      ? '您的 Google AI Ultra 登入工作階段已過期（Google 登入授權每 7 天過期一次），請重新登入 Google 帳戶。'
      : '您的 Google AI Ultra 登录会话已过期（Google 登录授权每 7 天过期一次），请重新登录 Google 账号。'
  }

  if (/Your Google (?:AI Ultra|Account) session (?:has )?expired or was (?:revoked|rejected)/i.test(message)) {
    return isHant
      ? '您的 Google 帳戶工作階段已過期或已被撤銷，請重新使用 Google 登入。'
      : '您的 Google 账号会话已过期或已被撤销，请重新使用 Google 登录。'
  }

  if (/doesn't have an active Google AI Ultra plan/i.test(message)) {
    return isHant
      ? '此 Google 帳戶尚未啟用 Google AI Ultra 方案。請升級至 Google AI Ultra 或改用 Gemini API 金鑰。'
      : '此 Google 账号尚未开通有效的 Google AI Ultra 方案。请升级至 Google AI Ultra 或切换为 Gemini API 密钥。'
  }

  if (/Google AI Ultra plan sign-in is not available in your region/i.test(message)) {
    return isHant ? '您所在的地區目前不支援 Google AI Ultra 方案登入。' : '您所在的地区暂不支持 Google AI Ultra 方案登录。'
  }

  if (/No signed-in Google AI Ultra account found/i.test(message)) {
    return isHant
      ? '未找到已登入的 Google AI Ultra 帳戶，請先使用 Google 登入。'
      : '未找到已登录的 Google AI Ultra 账号，请先使用 Google 登录。'
  }

  if (/Stored Google AI Ultra account has no refresh token/i.test(message)) {
    return isHant
      ? '已儲存的 Google AI Ultra 帳戶缺少重新整理權杖，請重新使用 Google 登入。'
      : '已保存的 Google AI Ultra 账号缺少刷新令牌，请重新使用 Google 登录。'
  }

  return message
}

function localizeOAuthProviderStatus(
  status: OAuthProviderStatus,
  overlay: OAuthProviderCardOverlay | undefined,
  locale: ChineseLocale
): OAuthProviderStatus {
  const nextSourceLabel =
    status.source_label === 'Google AI Ultra plan' && overlay?.source_label ? overlay.source_label : status.source_label
  const nextError = status.error ? localizeOAuthProviderMessage(status.error, locale) : status.error

  if (nextSourceLabel === status.source_label && nextError === status.error) {
    return status
  }

  return {
    ...status,
    ...(nextError !== undefined ? { error: nextError } : {}),
    ...(nextSourceLabel !== undefined ? { source_label: nextSourceLabel } : {})
  }
}

/**
 * Localize an `OAuthProvider` card returned by `GET /api/providers/oauth` (including
 * Google AI Ultra / "Connect with Gemini" `ACCOUNT_CARD` labels, confirmations, and links).
 */
export function localizeOAuthProvider(provider: OAuthProvider, locale?: Locale): OAuthProvider {
  const zh = resolveChineseLocale(locale)

  if (!zh) {
    return provider
  }

  const canonicalId = OAUTH_CARD_ALIASES[provider.id] ?? provider.id
  const overlay = OAUTH_CARD_OVERLAYS[zh][canonicalId]

  const localizedLinks = provider.links?.map(link => localizeOAuthProviderLink(link, canonicalId, zh))
  const localizedStatus = localizeOAuthProviderStatus(provider.status, overlay, zh)

  if (!overlay) {
    if (localizedStatus === provider.status && !localizedLinks) {
      return provider
    }

    return {
      ...provider,
      ...(localizedLinks ? { links: localizedLinks } : {}),
      status: localizedStatus
    }
  }

  return {
    ...provider,
    connections_label: overlay.connections_label ?? provider.connections_label,
    disconnect_confirm: overlay.disconnect_confirm ?? provider.disconnect_confirm,
    disconnect_hint: overlay.disconnect_hint ?? provider.disconnect_hint,
    disconnect_label: overlay.disconnect_label ?? provider.disconnect_label,
    links: localizedLinks,
    name: overlay.name ?? provider.name,
    plan_notice: overlay.plan_notice ?? provider.plan_notice,
    sign_in_label: overlay.sign_in_label ?? provider.sign_in_label,
    sign_out_confirm: overlay.sign_out_confirm ?? provider.sign_out_confirm,
    sign_out_label: overlay.sign_out_label ?? provider.sign_out_label,
    status: localizedStatus,
    subtitle: overlay.subtitle ?? provider.subtitle
  }
}

/** Convenience mapper for an array of OAuth providers. */
export function localizeOAuthProviders(providers: readonly OAuthProvider[], locale?: Locale): OAuthProvider[] {
  const zh = resolveChineseLocale(locale)

  if (!zh) {
    return [...providers]
  }

  return providers.map(provider => localizeOAuthProvider(provider, zh))
}
