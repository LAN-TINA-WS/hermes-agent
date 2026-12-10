import { describe, expect, it } from 'vitest'

import type { OAuthProvider } from '@/types/hermes'

import {
  localizeConnectorDescription,
  localizeOAuthProvider,
  localizeOAuthProviderLink,
  localizeOAuthProviderMessage,
  localizeOAuthProviders
} from './catalogs'

const GOOGLE_ULTRA_PROVIDER: OAuthProvider = {
  cli_command: 'hermes auth add google-ai-ultra',
  connections_label: 'Google Account Connections',
  connections_url: 'https://myaccount.google.com/connections',
  disconnect_confirm: "This revokes Hermes' access with Google and removes credentials on this device.",
  disconnect_label: 'Disconnect Google Account',
  docs_url: 'https://hermes-agent.nousresearch.com/docs/guides/google-gemini/',
  flow: 'pkce',
  id: 'google-ai-ultra',
  links: [
    { label: 'Google Account Connections', url: 'https://myaccount.google.com/connections' },
    { label: 'Google AI plans', url: 'https://ai.dev/ultra' },
    { label: 'Learn more', url: 'https://hermes-agent.nousresearch.com/docs/guides/google-gemini/' },
    { label: 'Unpaid Services Terms', url: 'https://ai.google.dev/gemini-api/terms' }
  ],
  name: 'Google AI Ultra plan',
  plan_notice: 'Requests follow the Gemini API Unpaid Services Terms.',
  sign_in_label: 'Sign in with Google (AI Ultra)',
  sign_out_confirm: 'Your Google Account connection on other devices stays active.',
  sign_out_label: 'Sign out on this device',
  split_sign_out: true,
  status: {
    error: "You've reached your monthly Google AI Ultra allowance in third-party apps. Your allowance refreshes in 3 days.",
    logged_in: true,
    source_label: 'Google AI Ultra plan'
  },
  subtitle: 'Using your Google AI Ultra plan'
}

describe('i18n/catalogs Google AI Ultra localization', () => {
  it('returns the provider untouched for English locale', () => {
    expect(localizeOAuthProvider(GOOGLE_ULTRA_PROVIDER, 'en')).toBe(GOOGLE_ULTRA_PROVIDER)
  })

  it('localizes the Google AI Ultra ACCOUNT_CARD and links for Simplified Chinese', () => {
    const localized = localizeOAuthProvider(GOOGLE_ULTRA_PROVIDER, 'zh')

    expect(localized.name).toBe('Google AI Ultra 方案')
    expect(localized.subtitle).toBe('正在使用您的 Google AI Ultra 方案')
    expect(localized.plan_notice).toBe('请求遵循 Gemini API 免费服务条款。')
    expect(localized.sign_in_label).toBe('使用 Google 登录（AI Ultra）')
    expect(localized.sign_out_label).toBe('仅在此设备退出登录')
    expect(localized.disconnect_label).toBe('断开 Google 账号连接')
    expect(localized.connections_label).toBe('Google 账号连接管理')
    expect(localized.links?.map(link => link.label)).toEqual([
      'Google 账号连接管理',
      'Google AI 方案',
      '了解更多',
      '免费服务条款'
    ])
    expect(localized.status.source_label).toBe('Google AI Ultra 方案')
    expect(localized.status.error).toContain('3 days')
    expect(localized.status.error).toContain('每月额度上限')
  })

  it('localizes 7-day grant expiry and regional/plan eligibility errors', () => {
    const expiry = localizeOAuthProviderMessage(
      'google-ai-ultra: session expired (Google sign-in grants expire after 7 days).',
      'zh'
    )
    const noPlan = localizeOAuthProviderMessage(
      "This Google Account doesn't have an active Google AI Ultra plan. Upgrade to Google AI Ultra or switch to a Gemini API key.",
      'zh'
    )

    expect(expiry).toContain('7 天')
    expect(noPlan).toContain('Google AI Ultra 方案')
    expect(localizeOAuthProviderLink({ label: 'Learn more', url: 'https://example.com' }, 'google-ai-ultra', 'zh').label).toBe(
      '了解更多'
    )
    expect(localizeOAuthProviders([GOOGLE_ULTRA_PROVIDER], 'zh-hant')[0].disconnect_label).toBe('中斷 Google 帳戶連線')
  })
})

describe('i18n/catalogs connector description localization', () => {
  it('leaves English connector descriptions untouched', () => {
    expect(localizeConnectorDescription('gmail', 'Read, search, draft, and send email', 'en')).toBe(
      'Read, search, draft, and send email'
    )
  })

  it('localizes Google Workspace and hosted connectors for zh and strips _mcp suffixes', () => {
    expect(localizeConnectorDescription('gmail', 'Read, search, draft, and send email', 'zh')).toBe(
      '读取、搜索、起草和发送邮件'
    )
    expect(localizeConnectorDescription('google-calendar', 'Read your schedule', 'zh')).toBe(
      '查看日程安排，创建或修改日历事件'
    )
    expect(localizeConnectorDescription('cloudflare_mcp', 'Manage zones, DNS, Workers, and storage', 'zh')).toBe(
      '管理域名区域、DNS、Workers 与存储服务'
    )
    expect(localizeConnectorDescription('vercel_mcp', 'Manage projects and deployments', 'zh')).toBe(
      '管理项目与部署流程，并查看运行日志'
    )
    expect(localizeConnectorDescription('gmail', 'Read, search, draft, and send email', 'zh-hant')).toBe(
      '讀取、搜尋、起草和傳送郵件'
    )
  })

  it('preserves existing Chinese descriptions and unknown local server copy', () => {
    expect(localizeConnectorDescription('chatgpt', '使用你的 ChatGPT Plus 或 Pro 方案中的模型', 'zh')).toBe(
      '使用你的 ChatGPT Plus 或 Pro 方案中的模型'
    )
    expect(localizeConnectorDescription('custom-local-mcp', 'Custom local server', 'zh')).toBe('Custom local server')
  })
})
