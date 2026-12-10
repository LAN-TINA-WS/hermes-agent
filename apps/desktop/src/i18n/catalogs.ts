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

const CONNECTOR_SLUG_SUFFIXES = ['official', 'connector', 'mcp', 'app'] as const

const CONNECTOR_DESCRIPTIONS_ZH: Readonly<Record<string, string>> = {
  // Google Workspace
  gmail: '读取、搜索、起草和发送邮件',
  googlecalendar: '查看日程安排，创建或修改日历事件',
  googledrive: '查找、读取和整理云端文件',
  googledocs: '读取、撰写和编辑在线文档',
  googlesheets: '读取、更新和分析电子表格',
  googleslides: '创建、读取和编辑演示文稿',
  googletasks: '查看和管理待办事项清单',

  // Model Providers
  chatgpt: '使用你的 ChatGPT Plus 或 Pro 方案中的模型',
  openaicodex: '使用你的 ChatGPT Plus 或 Pro 方案中的模型',

  // Engineering & Cloud
  cloudflare: '管理域名区域、DNS、Workers 与存储服务',
  vercel: '管理项目与部署流程，并查看运行日志',
  supabase: '查询数据库、管理表结构、身份认证与存储',
  neon: '管理无服务器 Postgres 数据库与分支',
  railway: '部署与管理云端服务、环境与日志',
  turso: '管理分布式 SQLite / libSQL 数据库',
  netlify: '管理站点部署、函数与环境变量',
  prismapostgres: '管理 Prisma Postgres 数据库实例与连接',
  resend: '发送事务性邮件并查看投递状态',
  huggingface: '搜索和调用模型、数据集与 Spaces',
  n8n: '触发并管理自动化工作流与执行记录',
  unrealengine: '查询与辅助 Unreal Engine 项目开发',
  sentry: '追踪报错事件、问题排查与性能监控',
  betterstack: '查看日志、告警事件与服务可用性状态',
  datadog: '查询监控指标、日志与服务告警',
  globalping: '从全球节点发起网络探测与延迟诊断',
  grafana: '查看仪表盘、监控指标与告警规则',
  greptile: '索引代码库并进行语义检索与评审',
  mintlify: '检索与维护技术文档站点内容',
  buildkite: '查看 CI/CD 流水线构建状态与日志',
  circleci: '管理持续集成流水线与作业记录',
  github: '管理代码仓库、议题、拉取请求与工作流',
  gitlab: '管理代码仓库、合并请求与 CI 流水线',
  postman: '调试 API 集合、环境与接口测试',
  semgrep: '运行静态代码扫描与安全规则检查',

  // Work & Productivity
  notion: '搜索、阅读和编辑 Notion 页面与数据库',
  airtable: '查询与更新多维表格和记录视图',
  confluence: '搜索、查阅和撰写团队知识库文档',
  box: '访问、检索与管理云端企业文件',
  pandadoc: '创建、发送与追踪合同和审批文档',
  craft: '阅读和整理 Craft 文档与笔记',
  dropbox: '浏览、搜索与管理 Dropbox 文件',
  discord: '读取频道消息并发送通知与互动',
  slack: '搜索消息记录、阅读频道并发送回复',
  wisprflow: '访问与整理语音转文字记录',
  linear: '追踪项目议题、周期与研发进度',
  jira: '查询、创建和更新项目任务与缺陷',
  todoist: '管理个人与团队待办任务和项目',
  clickup: '管理任务列表、文档与团队工作空间',
  asana: '追踪项目任务、里程碑与协作进展',
  monday: '管理工作看板、项目进度与自动化',
  granola: '查阅和总结会议纪要与行动项',
  calendly: '查看预约日程与会议安排链接',
  circleback: '获取会议记录、要点总结与待办事项',
  fireflies: '检索会议转写记录与智能摘要',

  // Design & Content
  canva: '创建、检索和管理设计作品与素材',
  figma: '读取设计稿结构、组件与样式标注',
  miro: '查看和协作编辑在线白板与流程图',
  higgsfield: '生成与编辑 AI 视频及创意影像',
  memelord: '快速生成趣味梗图与社交配图',
  comfycloud: '云端运行 ComfyUI 图像与视频工作流',
  gamma: '生成与编辑演示文稿、文档和网页',
  cloudinary: '管理图片视频资源、转码与分发',
  webflow: '管理站点页面、CMS 内容与发布',
  wordpresscom: '撰写、管理和发布 WordPress 文章',

  // Money & Commerce
  stripe: '查询收款记录、客户、订阅与账单',
  shopify: '管理电商店铺商品、订单与库存',
  plaid: '查询关联账户余额与交易流水',
  cashfreepayments: '查询支付订单、结算与退款状态',
  paypal: '管理收付款记录、账单与交易详情',
  square: '管理商户收银、订单、商品与客户',
  coinbaseagents: '管理链上代理钱包与自动化操作',
  coinbasewallet: '查看数字资产余额与链上交互',
  ramp: '查看企业费用报销、卡片与交易',
  robinhood: '查询行情数据与账户持仓信息',
  twelvedata: '获取股票、外汇与加密实时金融行情',

  // Customers & Growth
  adobemarketingagent: '管理营销活动、受众洞察与素材',
  ahrefs: '分析网站外链、关键词与 SEO 排名',
  sendgrid: '发送营销与通知邮件并查看统计',
  semrush: '分析搜索流量、竞品与关键词策略',
  customerio: '管理用户分群与自动化触达流程',
  klaviyo: '管理电商邮件短信营销与受众列表',
  apollo: '检索潜在客户线索与企业联系人',
  peopledatalabs: '查询企业与职业背景数据画像',
  attio: '管理 CRM 联系人、商机与记录',
  close: '跟进销售线索、通话与商机管线',
  intercom: '查看客户对话、工单与帮助中心',
  pylon: '管理 B2B 客户支持工单与问题追踪',
  plain: '处理客户支持线程与服务工单',
  ashby: '查看招聘流程、候选人与面试安排',
  indeed: '检索职位信息与招聘市场数据',
  rentahuman: '发布与协调线下人工协助任务',

  // Data & Analytics
  posthog: '查询产品埋点事件、漏斗与特性开关',
  amplitude: '分析用户行为路径与留存指标',
  statsig: '查看 A/B 实验结果与特性开关状态',
  mixpanel: '分析事件转化、留存与用户分群',
  metabase: '查询 BI 报表、仪表盘与 SQL 数据',
  clickhouse: '高速查询 ClickHouse 分析型数据库',
  algolia: '管理搜索索引、排名规则与检索结果',
  motherduck: '查询云端 DuckDB 数据仓库与分析表',

  // Travel & Fitness
  kiwi: '搜索全球机票行程与比价方案',
  trivago: '检索并比较各地酒店价格与评价',
  alltrails: '查找户外徒步路线、难度与评分',
  strava: '查看运动记录、配速与训练数据',

  // Reference & Docs
  awsknowledge: '查阅 AWS 官方架构指南与服务文档',
  context7: '获取最新开源库与框架的官方文档',
  deepwiki: '深度解读开源仓库架构与源码文档',
  microsoftlearn: '检索微软官方开发者文档与教程',
  twiliodocs: '查阅 Twilio 通信 API 与 SDK 文档',
  wolfram: '调用 Wolfram 科学计算与权威知识引擎'
}

const CONNECTOR_DESCRIPTIONS_ZH_HANT: Readonly<Record<string, string>> = {
  gmail: '讀取、搜尋、起草和傳送郵件',
  googlecalendar: '查看行程安排，建立或修改日曆事件',
  googledrive: '尋找、讀取和整理雲端檔案',
  googledocs: '讀取、撰寫和編輯線上文件',
  googlesheets: '讀取、更新和分析試算表',
  googleslides: '建立、讀取和編輯簡報',
  googletasks: '查看和管理待辦事項清單',
  cloudflare: '管理網域區域、DNS、Workers 與儲存服務',
  vercel: '管理專案與部署流程，並查看執行日誌',
  supabase: '查詢資料庫、管理資料表結構、身分驗證與儲存',
  notion: '搜尋、閱讀和編輯 Notion 頁面與資料庫',
  slack: '搜尋訊息紀錄、閱讀頻道並傳送回覆',
  github: '管理程式碼儲存庫、議題、合併請求與工作流程'
}

function connectorLookupKeys(slug: string): string[] {
  const base = slug.toLowerCase().replace(/[^a-z0-9]+/g, '')

  if (!base) {
    return []
  }

  const keys = [base]

  for (const suffix of CONNECTOR_SLUG_SUFFIXES) {
    if (base.length > suffix.length && base.endsWith(suffix)) {
      keys.push(base.slice(0, -suffix.length))
    }
  }

  return keys
}

const HAS_CJK_RE = /[\u4e00-\u9fff]/

/**
 * Localize an upstream/hosted connector catalog description when the active UI locale is Chinese.
 * Preserves existing Chinese copy (e.g. user-edited or already localized provider rows) and leaves
 * non-Chinese locales completely untouched.
 */
export function localizeConnectorDescription(
  slug: string,
  description: string | null | undefined,
  locale?: Locale
): string {
  const trimmed = description?.trim() ?? ''
  const zh = resolveChineseLocale(locale)

  if (!zh || (trimmed && HAS_CJK_RE.test(trimmed))) {
    return trimmed
  }

  for (const key of connectorLookupKeys(slug)) {
    const localized =
      zh === 'zh-hant'
        ? (CONNECTOR_DESCRIPTIONS_ZH_HANT[key] ?? CONNECTOR_DESCRIPTIONS_ZH[key])
        : CONNECTOR_DESCRIPTIONS_ZH[key]

    if (localized) {
      return localized
    }
  }

  return trimmed
}
