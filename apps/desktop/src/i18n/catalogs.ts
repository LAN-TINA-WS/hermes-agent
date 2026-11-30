/**
 * ID-keyed localization overlays for backend-delivered UI catalogs.
 *
 * Backend REST endpoints return canonical English copy keyed by stable IDs so
 * CLI, TUI, and API consumers stay unaffected while Desktop switches languages
 * instantaneously with zero refetch. Unknown or community plugin entries fall
 * back cleanly to the backend-supplied string.
 */

import { getRuntimeI18nLocale } from './runtime'
import type { Locale } from './types'

type LocaleOverlay<T> = Partial<Record<Locale, Record<string, T>>>

function activeLocale(locale?: Locale): Locale {
  return locale ?? getRuntimeI18nLocale()
}

/**
 * Resolve a localized field from an ID-keyed overlay map, falling back to the
 * backend string whenever the locale, ID, or field has no override.
 */
export function localizeCatalog<T extends object, K extends keyof T>(
  map: Record<string, T> | undefined,
  id: string,
  field: K,
  fallback: string
): string {
  const entry = map?.[id]
  const value = entry?.[field]

  return typeof value === 'string' ? value : fallback
}

// ---------------------------------------------------------------------------
// 1. Toolsets (`GET /api/tools/toolsets`)
// ---------------------------------------------------------------------------

export interface ToolsetOverlay {
  label?: string
  description?: string
}

const TOOLSET_OVERLAYS: LocaleOverlay<ToolsetOverlay> = {
  zh: {
    web: { label: '网页搜索与抓取', description: '网页搜索与正文提取（web_search、web_extract）' },
    browser: { label: '浏览器自动化', description: '页面导航、点击、输入与滚动操控' },
    terminal: { label: '终端与进程', description: '终端命令执行与后台进程管理' },
    file: { label: '文件操作', description: '读取、写入、补丁修改与内容搜索' },
    code_execution: { label: '代码执行', description: '在沙箱或工作区中运行代码（execute_code）' },
    vision: { label: '视觉与图像理解', description: '分析与解读图像内容（vision_analyze）' },
    video: { label: '视频分析', description: '分析视频内容（需要支持视频的模型）' },
    image_gen: { label: '图像生成', description: '文本生图与参考图编辑（image_generate）' },
    video_gen: { label: '视频生成', description: '文生视频、图生视频与参考生成（video_generate）' },
    bfl: { label: 'BFL FLUX 3 视频', description: '使用 BFL FLUX 3 系列工具生成视频' },
    x_search: { label: 'X (Twitter) 搜索', description: '公开推文搜索（需要 xAI OAuth 或 XAI_API_KEY）' },
    tts: { label: '文字转语音', description: '将文本合成为语音音频（text_to_speech）' },
    stt: { label: '语音转文字', description: '语音转写（支持消息平台语音与语音模式）' },
    skills: { label: '技能管理', description: '列出、查看与管理可用技能' },
    todo: { label: '任务规划', description: '结构化待办与步骤拆解（todo）' },
    memory: { label: '持久记忆', description: '跨会话保存与检索长期记忆' },
    context_engine: { label: '上下文引擎', description: '由当前上下文引擎提供的运行时工具' },
    session_search: { label: '历史会话搜索', description: '检索过往对话记录与上下文' },
    clarify: { label: '澄清提问', description: '在需求不明确时向用户发起交互式确认' },
    delegation: { label: '任务委派', description: '将子任务分发给子智能体并行处理（delegate_task）' },
    cronjob: { label: '定时任务', description: '创建、查看、更新、暂停、恢复或运行定时任务（可附加技能）' },
    homeassistant: { label: 'Home Assistant 智能家居', description: '控制智能家居设备与实体状态' },
    spotify: { label: 'Spotify 音乐', description: '控制播放、搜索曲目、歌单与个人曲库' },
    discord: { label: 'Discord（读取与互动）', description: '读取消息、查找成员与创建讨论串' },
    discord_admin: { label: 'Discord 服务器管理', description: '管理频道、身份组、置顶与权限分配' },
    yuanbao: { label: '腾讯元宝', description: '群组信息、成员查询与私聊交互' },
    computer_use: { label: '桌面操控（macOS / Windows / Linux）', description: '通过 cua-driver 在后台控制桌面应用' },
    langfuse: { label: 'Langfuse 可观测性', description: '链路追踪与模型调用监控' }
  }
}

export function localizeToolset(
  name: string,
  fallback: { label: string; description: string },
  locale?: Locale
): { label: string; description: string } {
  const map = TOOLSET_OVERLAYS[activeLocale(locale)]

  return {
    label: localizeCatalog(map, name, 'label', fallback.label),
    description: localizeCatalog(map, name, 'description', fallback.description)
  }
}

// ---------------------------------------------------------------------------
// 2. Toolset Provider Badges, Providers & Env Prompts
// ---------------------------------------------------------------------------

const TOOLSET_BADGE_OVERLAYS: LocaleOverlay<string> = {
  zh: {
    'recommended · free': '推荐 · 免费',
    'recommended · free · local': '推荐 · 免费 · 本地',
    'recommended · local': '推荐 · 本地',
    subscription: '订阅包含',
    paid: '付费',
    'free tier': '免费额度',
    preview: '预览版',
    'local · free': '本地 · 免费',
    'free · local': '免费 · 本地',
    'free · self-hosted': '免费 · 自托管',
    free: '免费',
    'self-hosted': '自托管',
    recommended: '推荐',
    experimental: '实验性',
    beta: '测试版',
    cloud: '云端'
  }
}

function normalizeBadgeKey(raw: string): string {
  return raw
    .replace(/^[^\p{L}\p{N}]+/u, '')
    .trim()
    .toLowerCase()
    .replace(/\s*·\s*/g, ' · ')
}

export function localizeToolsetProviderBadge(badge: string, locale?: Locale): string {
  if (!badge) {
    return badge
  }

  const map = TOOLSET_BADGE_OVERLAYS[activeLocale(locale)]

  if (!map) {
    return badge
  }

  return map[normalizeBadgeKey(badge)] ?? badge
}

export interface ToolsetProviderOverlay {
  name?: string
  tag?: string
}

const TOOLSET_PROVIDER_OVERLAYS: LocaleOverlay<ToolsetProviderOverlay> = {
  zh: {
    'Microsoft Edge TTS': { name: 'Microsoft Edge TTS', tag: '音质良好，无需 API 密钥' },
    'Nous Subscription': { name: 'Nous 订阅', tag: '由 Nous 订阅统一托管计费，无需额外配置密钥' },
    'Nous Subscription (Browser Use cloud)': {
      name: 'Nous 订阅（Browser Use 云端）',
      tag: '由订阅托管计费的 Browser Use 云端浏览器'
    },
    'OpenAI TTS': { name: 'OpenAI TTS', tag: '高质量语音合成' },
    'xAI TTS': { name: 'xAI TTS', tag: 'Grok 语音 — 使用 xAI Grok OAuth 或 XAI_API_KEY' },
    ElevenLabs: { name: 'ElevenLabs', tag: '极自然的人声表现' },
    'Mistral (Voxtral TTS)': { name: 'Mistral (Voxtral TTS)', tag: '多语言支持，原生 Opus 音频' },
    'Google Gemini TTS': { name: 'Google Gemini TTS', tag: '30 种预置音色，支持提示词控制风格' },
    KittenTTS: { name: 'KittenTTS', tag: '轻量级本地 ONNX 语音合成（约 25 MB），无需 API 密钥' },
    Piper: { name: 'Piper', tag: '本地神经网络语音合成，支持 44 种语言（音色约 20–90 MB）' },
    'DeepInfra TTS': { name: 'DeepInfra TTS', tag: '支持 Chatterbox、Qwen3-TTS 等 — 实时拉取 api.deepinfra.com 目录' },
    'Local Whisper': { name: '本地 Whisper', tag: '本机运行 faster-whisper，无需 API 密钥' },
    OpenAI: { name: 'OpenAI', tag: '支持 whisper-1、gpt-4o-transcribe、gpt-transcribe' },
    Groq: { name: 'Groq', tag: 'Whisper large-v3 系列 — 极速转写' },
    xAI: { name: 'xAI', tag: 'grok-stt — 使用 xAI Grok OAuth 或 XAI_API_KEY' },
    'ElevenLabs Scribe': { name: 'ElevenLabs Scribe', tag: 'scribe_v2 — 支持说话人分离与音频事件标注' },
    DeepInfra: { name: 'DeepInfra', tag: '实时拉取 api.deepinfra.com 语音转写模型目录' },
    'Firecrawl Self-Hosted': { name: '自托管 Firecrawl', tag: '连接你自己的 Docker Firecrawl 实例' },
    'xAI Grok OAuth (SuperGrok / Premium+)': {
      name: 'xAI Grok OAuth（SuperGrok / Premium+）',
      tag: '通过 accounts.x.ai 浏览器登录 — 无需 API 密钥'
    },
    'xAI API key': { name: 'xAI API 密钥', tag: '通过 XAI_API_KEY 直接按量计费' },
    'Local Browser': { name: '本地浏览器', tag: '无头 Chromium，无需 API 密钥' },
    Camofox: { name: 'Camofox', tag: '防检测本地浏览器（Firefox / Camoufox）' },
    'Home Assistant': { name: 'Home Assistant', tag: 'REST API 集成' },
    'Spotify Web API': { name: 'Spotify Web API', tag: 'PKCE OAuth — 打开向导完成授权' },
    'cua-driver (background)': {
      name: 'cua-driver（后台模式）',
      tag: '通过 cua-driver 在后台操控桌面 — 不抢占鼠标与窗口焦点，适配任意模型'
    },
    'Langfuse Cloud': { name: 'Langfuse 云端', tag: '托管版 Langfuse（cloud.langfuse.com）' },
    'Langfuse Self-Hosted': { name: '自托管 Langfuse', tag: '连接你自己的 Langfuse 实例' }
  }
}

export function localizeToolsetProvider(
  name: string,
  fallback: { name: string; tag?: string; badge?: string },
  locale?: Locale
): { name: string; tag: string; badge: string } {
  const active = activeLocale(locale)
  const map = TOOLSET_PROVIDER_OVERLAYS[active]

  return {
    name: localizeCatalog(map, name, 'name', fallback.name),
    tag: localizeCatalog(map, name, 'tag', fallback.tag ?? ''),
    badge: localizeToolsetProviderBadge(fallback.badge ?? '', active)
  }
}

const TOOLSET_ENV_PROMPT_OVERLAYS: LocaleOverlay<string> = {
  zh: {
    VOICE_TOOLS_OPENAI_KEY: 'OpenAI API 密钥',
    ELEVENLABS_API_KEY: 'ElevenLabs API 密钥',
    MISTRAL_API_KEY: 'Mistral API 密钥',
    GEMINI_API_KEY: 'Gemini API 密钥',
    DEEPINFRA_API_KEY: 'DeepInfra API 密钥',
    GROQ_API_KEY: 'Groq API 密钥',
    FIRECRAWL_API_KEY: 'Firecrawl API 密钥',
    FIRECRAWL_API_URL: '你的 Firecrawl 实例 URL（例如 http://localhost:3002）',
    FAL_KEY: 'FAL API 密钥',
    XAI_API_KEY: 'xAI API 密钥',
    CAMOFOX_URL: 'Camofox 服务器 URL',
    HASS_TOKEN: 'Home Assistant 长期访问令牌',
    HASS_URL: 'Home Assistant URL',
    HERMES_LANGFUSE_PUBLIC_KEY: 'Langfuse 公钥（pk-lf-...）',
    HERMES_LANGFUSE_SECRET_KEY: 'Langfuse 私钥（sk-lf-...）',
    HERMES_LANGFUSE_BASE_URL: 'Langfuse 服务器 URL（例如 http://localhost:3000）',
    BROWSERBASE_API_KEY: 'Browserbase API 密钥',
    BROWSERBASE_PROJECT_ID: 'Browserbase 项目 ID',
    BROWSER_USE_API_KEY: 'Browser Use API 密钥',
    EXA_API_KEY: 'Exa API 密钥',
    TAVILY_API_KEY: 'Tavily API 密钥',
    BRAVE_API_KEY: 'Brave Search API 密钥',
    PERPLEXITY_API_KEY: 'Perplexity API 密钥',
    PARALLEL_API_KEY: 'Parallel API 密钥'
  }
}

export function localizeToolsetEnvPrompt(envKey: string, fallback: string, locale?: Locale): string {
  const map = TOOLSET_ENV_PROMPT_OVERLAYS[activeLocale(locale)]

  return map?.[envKey] ?? fallback
}

// ---------------------------------------------------------------------------
// 3. Terminal Backends (`GET /api/tools/terminal/backends`)
// ---------------------------------------------------------------------------

export interface TerminalBackendOverlay {
  label?: string
  description?: string
}

const TERMINAL_BACKEND_OVERLAYS: LocaleOverlay<TerminalBackendOverlay> = {
  zh: {
    local: { label: '本地', description: '直接在本机运行命令，无隔离环境。' },
    docker: { label: 'Docker', description: '在隔离的 Docker 容器中运行命令，并保留持久化工作区。' },
    singularity: {
      label: 'Singularity / Apptainer',
      description: '在 Singularity / Apptainer 容器中运行命令（适合 HPC，支持无 root 运行）。'
    },
    modal: { label: 'Modal', description: '在 Modal 云端沙箱中运行命令。' },
    daytona: { label: 'Daytona', description: '在 Daytona 云端沙箱中运行命令。' },
    ssh: { label: 'SSH', description: '通过 SSH 在远程主机上运行命令。' }
  }
}

const TERMINAL_PROBE_DETAIL_ZH: readonly [RegExp, string][] = [
  [/Docker CLI not found/i, '未找到 Docker CLI — 请安装 Docker Desktop 或 docker-ce。'],
  [/Docker daemon is not running/i, 'Docker 守护进程未运行 — 请先启动 Docker Desktop 或 dockerd。'],
  [/Singularity\/Apptainer CLI not found/i, '未找到 Singularity / Apptainer CLI。'],
  [/SSH host not configured/i, '尚未配置 SSH 主机 — 请先填写远程主机连接信息。'],
  [/Modal credentials not found/i, '未找到 Modal 凭据 — 请先运行 modal token new 完成登录。'],
  [/Daytona API key not set/i, '未设置 Daytona API 密钥 — 请在密钥设置中配置 DAYTONA_API_KEY。']
]

export function localizeTerminalBackend(
  name: string,
  fallback: { label: string; description: string; detail?: string },
  locale?: Locale
): { label: string; description: string; detail?: string } {
  const active = activeLocale(locale)
  const map = TERMINAL_BACKEND_OVERLAYS[active]

  let detail = fallback.detail

  if (detail && active === 'zh') {
    for (const [pattern, replacement] of TERMINAL_PROBE_DETAIL_ZH) {
      if (pattern.test(detail)) {
        detail = replacement

        break
      }
    }
  }

  return {
    label: localizeCatalog(map, name, 'label', fallback.label),
    description: localizeCatalog(map, name, 'description', fallback.description),
    ...(fallback.detail !== undefined ? { detail } : {})
  }
}

// ---------------------------------------------------------------------------
// 4. Curated MCP Catalog (`GET /api/mcp/catalog`)
// ---------------------------------------------------------------------------

export interface McpEntryOverlay {
  description?: string
  postInstall?: string
}

const MCP_ENTRY_OVERLAYS: LocaleOverlay<McpEntryOverlay> = {
  zh: {
    blender: {
      description: '操控运行中的 Blender 会话 — 支持建模、场景调整与渲染。',
      postInstall:
        '此条目会启动桥接服务，但需配合正在运行的 Blender（3.0+）插件使用。首次配置步骤：\n\n1. 从 https://github.com/ahujasid/blender-mcp 下载 addon.py。\n2. 在 Blender 中打开 编辑 > 偏好设置 > 插件 > 安装，选择 addon.py 并启用 "Interface: Blender MCP"。\n3. 在 3D 视图按 N 打开 "BlenderMCP" 标签页并点击连接（启动本地 127.0.0.1:9876 端口）。\n\n使用工具前请先启动 Blender 并连接插件。'
    },
    'comfy-cloud': {
      description: '在 Comfy Cloud 上生成图像、视频、音频与 3D 资产。',
      postInstall:
        '首次连接时，Hermes 会打开浏览器以登录你的 Comfy 账户。授权完成后请重启会话以加载 Comfy Cloud 工具。\n\n默认已启用 20 个精选工具；可随时运行 `hermes mcp configure comfy-cloud` 调整启用列表。'
    },
    figma: {
      description: '官方 Figma 远程 MCP — 通过 https://mcp.figma.com/mcp 获取设计上下文、Code Connect 与画布写入（OAuth）。',
      postInstall:
        '首次连接时，Hermes 会打开浏览器完成 Figma OAuth 授权（也可运行 `hermes mcp login figma`）。批准访问后重启会话即可加载工具。\n\n如需本地免 OAuth 方案，可在 Figma 桌面端启用 Dev Mode MCP（Shift+D -> Inspect -> Enable desktop MCP server）并指向 http://127.0.0.1:3845/mcp。'
    },
    linear: {
      description: '查找、创建与更新 Linear 议题、项目和评论。',
      postInstall:
        '首次连接时，Hermes 会打开浏览器完成 Linear 账户授权。授权完成后请重启会话以加载 Linear 工具。\n\n可随时运行 `hermes mcp configure linear` 调整启用的工具。'
    },
    n8n: {
      description: '从 Hermes 管理与检查 n8n 工作流（stdio 本地桥接，无需暴露公网端口）。',
      postInstall:
        'n8n 桥接会连接你填写的运行中 n8n 实例地址。请在 n8n 的 设置 -> API 中生成 API 密钥。\n\n注意：启用/停用工作流会直接变更你的线上 n8n 实例，请谨慎操作。启动新会话后即可加载 n8n 工具。'
    },
    'unreal-engine': {
      description: '通过本地 MCP 服务器操控 Unreal Engine 5.8 编辑器。',
      postInstall:
        '此条目连接 Epic 官方的 Unreal MCP 插件（运行在 Unreal 编辑器内部）。连接前请先：\n\n1. 在 Unreal Editor 5.8+ 中打开项目。\n2. 在 编辑 > 插件 中搜索并启用 "Unreal MCP"，重启编辑器。\n3. 在 编辑器偏好设置 > 常规 > Model Context Protocol 中开启 "Auto Start Server"（默认监听 http://127.0.0.1:8000/mcp）。\n\n请先启动编辑器 MCP 服务，再启动 Hermes 会话。'
    }
  }
}

const MCP_ENV_PROMPT_OVERLAYS: LocaleOverlay<string> = {
  zh: {
    N8N_BASE_URL: 'n8n 实例 URL',
    N8N_API_KEY: 'n8n API 密钥（在 设置 -> API 中生成）'
  }
}

export function localizeMcpEntry(
  name: string,
  fallback: { description: string; postInstall?: string },
  locale?: Locale
): { description: string; postInstall?: string } {
  const map = MCP_ENTRY_OVERLAYS[activeLocale(locale)]

  return {
    description: localizeCatalog(map, name, 'description', fallback.description),
    ...(fallback.postInstall !== undefined
      ? { postInstall: localizeCatalog(map, name, 'postInstall', fallback.postInstall) }
      : {})
  }
}

export function localizeMcpEnvPrompt(envKey: string, fallback: string, locale?: Locale): string {
  const map = MCP_ENV_PROMPT_OVERLAYS[activeLocale(locale)]

  return map?.[envKey] ?? fallback
}

// ---------------------------------------------------------------------------
// 5. Cron Blueprints, Categories, Slots & Options (`GET /api/cron/blueprints`)
// ---------------------------------------------------------------------------

export interface CronBlueprintOverlay {
  title?: string
  description?: string
}

const CRON_BLUEPRINT_OVERLAYS: LocaleOverlay<CronBlueprintOverlay> = {
  zh: {
    'morning-brief': {
      title: '每日晨报',
      description: '简短的每日简报：今日日程、天气以及等待你处理的紧急事项。'
    },
    'important-mail': {
      title: '重要邮件监控',
      description: '定期检查收件箱，只在收到真正需要关注的邮件时提醒你。'
    },
    'weekly-review': {
      title: '每周复盘',
      description: '每周回顾：已完成事项、待跟进条目以及下周日程预告。'
    },
    'workday-start': {
      title: '工作日开工提醒',
      description: '工作日清晨提醒，汇总当日议程与核心优先事项。'
    },
    'custom-reminder': {
      title: '自定义提醒',
      description: '按你自己的表述与时间表定期发送提醒。'
    },
    'evening-winddown': {
      title: '晚间收尾小结',
      description: '每日结束前的轻提醒：速览明日日程以及今晚需要提前准备的事项。'
    },
    'news-digest': {
      title: '主题资讯摘要',
      description: '围绕你关心的主题定期推送摘要，自动去重，只推送真正的新进展。'
    },
    'bill-renewal-watch': {
      title: '账单与续费提醒',
      description: '在订阅续费、定期扣款或截止日期前提前提醒，避免意外自动扣费。'
    },
    'habit-checkin': {
      title: '习惯打卡提醒',
      description: '定期提醒你坚持习惯，并回顾今天是否已完成打卡。'
    },
    'hydration-move': {
      title: '喝水与活动提醒',
      description: '白天定时提醒喝水、起身走动和伸展放松。'
    },
    'meal-plan': {
      title: '每周饮食计划',
      description: '根据你的饮食偏好和烹饪时间，生成每周菜单及合并采购清单。'
    },
    'learn-daily': {
      title: '每日微学习',
      description: '每天针对你想学的主题推送一节循序渐进的短课。'
    },
    'gratitude-journal': {
      title: '感恩与反思提示',
      description: '温和的晚间反思提示，记录当天顺利的事与值得感恩的小确幸。'
    },
    'on-this-day': {
      title: '每日探索',
      description: '每天一份好奇心补给：历史上的今天、趣味知识、每日一词或名言。'
    }
  }
}

const CRON_CATEGORY_OVERLAYS: LocaleOverlay<string> = {
  zh: {
    daily: '每日',
    weekly: '每周',
    email: '邮件',
    general: '通用'
  }
}

export function localizeCronCategory(category: string, locale?: Locale): string {
  const map = CRON_CATEGORY_OVERLAYS[activeLocale(locale)]

  return map?.[category] ?? category
}

export function localizeCronScheduleHuman(scheduleHuman: string, locale?: Locale): string {
  if (!scheduleHuman || activeLocale(locale) !== 'zh') {
    return scheduleHuman
  }

  const trimmed = scheduleHuman.trim()

  const everyMinMatch = /^every\s+(\d+)\s+minutes?$/i.exec(trimmed)

  if (everyMinMatch) {
    return `每 ${everyMinMatch[1]} 分钟`
  }

  const weekdaysHourly = /^weekdays,\s*every\s+hour$/i.exec(trimmed)

  if (weekdaysHourly) {
    return '工作日每小时'
  }

  const weekdaysEveryHours = /^weekdays,\s*every\s+(\d+)\s+hours?$/i.exec(trimmed)

  if (weekdaysEveryHours) {
    return `工作日每 ${weekdaysEveryHours[1]} 小时`
  }

  const everyHour = /^every\s+hour$/i.exec(trimmed)

  if (everyHour) {
    return '每小时'
  }

  const everyHours = /^every\s+(\d+)\s+hours?$/i.exec(trimmed)

  if (everyHours) {
    return `每 ${everyHours[1]} 小时`
  }

  const dailyAt = /^daily\s+at\s+(.+)$/i.exec(trimmed)

  if (dailyAt) {
    return `每天 ${dailyAt[1]}`
  }

  const scopeAt = /^(everyday|weekdays|weekends|sunday|monday|tuesday|wednesday|thursday|friday|saturday)\s+at\s+(.+)$/i.exec(
    trimmed
  )

  if (scopeAt) {
    const scopeZh = localizeCronOption('day', scopeAt[1].toLowerCase(), 'zh')

    return `${scopeZh} ${scopeAt[2]}`
  }

  if (/^every\s+weekday$/i.test(trimmed)) {
    return '每个工作日'
  }

  if (/^on\s+a\s+schedule$/i.test(trimmed)) {
    return '按计划执行'
  }

  return scheduleHuman
}

export function localizeCronBlueprint(
  key: string,
  fallback: { title: string; description: string; category?: string; scheduleHuman?: string },
  locale?: Locale
): { title: string; description: string; category?: string; scheduleHuman?: string } {
  const active = activeLocale(locale)
  const map = CRON_BLUEPRINT_OVERLAYS[active]

  return {
    title: localizeCatalog(map, key, 'title', fallback.title),
    description: localizeCatalog(map, key, 'description', fallback.description),
    ...(fallback.category !== undefined ? { category: localizeCronCategory(fallback.category, active) } : {}),
    ...(fallback.scheduleHuman !== undefined
      ? { scheduleHuman: localizeCronScheduleHuman(fallback.scheduleHuman, active) }
      : {})
  }
}

export interface CronSlotOverlay {
  label?: string
  help?: string
  defaultValue?: string
}

const CRON_SLOT_OVERLAYS: LocaleOverlay<CronSlotOverlay> = {
  zh: {
    // Shared slots
    time: { label: '运行时间', help: '24 小时制本地时间，例如 08:00' },
    deliver: {
      label: '投递位置',
      help: 'origin = 发起配置时的聊天频道；local = 仅本地保存不推送；或任一已连接消息平台'
    },
    recurrence: { label: '重复周期' },
    day: { label: '每周哪一天？' },
    interval_min: { label: '检查频率', help: '两次检查间隔的分钟数' },
    criteria: {
      label: '仅在邮件满足以下条件时提醒我…',
      defaultValue: '今天需要回复、来自主管或家人，或包含截止日期'
    },
    what: { label: '提醒内容…', defaultValue: '休息片刻并伸展放松' },
    topic: { label: '关注主题', help: '主题、产品、人物或搜索关键词', defaultValue: 'AI 与科技动态' },
    count: { label: '摘要条数' },
    habit: { label: '要坚持的习惯', defaultValue: '每天阅读 20 分钟' },
    interval_hours: { label: '提醒间隔', help: '每次提醒间隔的小时数' },
    start_hour: { label: '开始小时', help: '活跃时段的起始小时（24 小时制）' },
    end_hour: { label: '结束小时', help: '活跃时段的结束小时（24 小时制）' },
    diet: { label: '饮食偏好' },
    meals: { label: '每日餐次' },
    effort: { label: '烹饪耗时' },
    flavor: { label: '探索类型' },
    // Blueprint-specific overrides
    'bill-renewal-watch.what': { label: '即将到期或续费的项目', defaultValue: '流媒体订阅即将自动续费' },
    'learn-daily.topic': { label: '学习主题…', defaultValue: '日常西班牙语词汇' }
  }
}

export function localizeCronSlot(
  blueprintKey: string,
  slotName: string,
  fallback: { label: string; help?: string; defaultValue?: string },
  locale?: Locale
): { label: string; help?: string; defaultValue?: string } {
  const map = CRON_SLOT_OVERLAYS[activeLocale(locale)]
  const specificKey = `${blueprintKey}.${slotName}`

  const label = map?.[specificKey]?.label ?? map?.[slotName]?.label ?? fallback.label
  const help = map?.[specificKey]?.help ?? map?.[slotName]?.help ?? fallback.help
  const defaultValue = map?.[specificKey]?.defaultValue ?? map?.[slotName]?.defaultValue ?? fallback.defaultValue

  return {
    label,
    ...(fallback.help !== undefined ? { help } : {}),
    ...(fallback.defaultValue !== undefined ? { defaultValue } : {})
  }
}

const CRON_OPTION_OVERLAYS: LocaleOverlay<Record<string, string>> = {
  zh: {
    deliver: {
      origin: '原对话频道',
      local: '仅本地保存',
      'Local (save only)': '本地（仅保存）',
      telegram: 'Telegram',
      discord: 'Discord',
      email: '邮件'
    },
    recurrence: {
      everyday: '每天',
      weekdays: '工作日',
      weekends: '周末'
    },
    day: {
      everyday: '每天',
      weekdays: '工作日',
      weekends: '周末',
      sunday: '周日',
      monday: '周一',
      tuesday: '周二',
      wednesday: '周三',
      thursday: '周四',
      friday: '周五',
      saturday: '周六'
    },
    interval_min: {
      '15': '每 15 分钟',
      '30': '每 30 分钟',
      '60': '每 60 分钟'
    },
    interval_hours: {
      '1': '每 1 小时',
      '2': '每 2 小时',
      '3': '每 3 小时'
    },
    count: {
      '3': '3 条',
      '5': '5 条',
      '8': '8 条'
    },
    diet: {
      'no restrictions': '无限制',
      vegetarian: '素食',
      vegan: '纯素',
      'high-protein': '高蛋白',
      'low-carb': '低碳水'
    },
    meals: {
      'dinner only': '仅晚餐',
      'lunch and dinner': '午餐和晚餐',
      'all three': '一日三餐'
    },
    effort: {
      quick: '快手省时',
      medium: '适中',
      ambitious: '精致下厨'
    },
    flavor: {
      'on this day in history': '历史上的今天',
      'word of the day': '每日一词',
      'science fact': '科学趣闻',
      'quote of the day': '每日名言'
    }
  }
}

export function localizeCronOption(slotName: string, optionValue: string, locale?: Locale): string {
  const bySlot = CRON_OPTION_OVERLAYS[activeLocale(locale)]

  if (!bySlot) {
    return optionValue
  }

  return bySlot[slotName]?.[optionValue] ?? bySlot[slotName]?.[optionValue.toLowerCase()] ?? optionValue
}

// ---------------------------------------------------------------------------
// 6. Skill Hub Sources (`GET /api/skills/hub/sources`)
// ---------------------------------------------------------------------------

const SKILL_HUB_SOURCE_OVERLAYS: LocaleOverlay<string> = {
  zh: {
    official: '官方（Nous）',
    'hermes-index': 'Hermes 索引',
    'skills-sh': 'skills.sh',
    'well-known': 'Well-Known 源',
    url: '直链 URL',
    github: 'GitHub',
    clawhub: 'ClawHub',
    lobehub: 'LobeHub',
    'browse-sh': 'browse.sh'
  }
}

export function localizeSkillHubSource(sourceId: string, fallback: string, locale?: Locale): string {
  const map = SKILL_HUB_SOURCE_OVERLAYS[activeLocale(locale)]

  return map?.[sourceId] ?? fallback
}

// ---------------------------------------------------------------------------
// 7. OAuth Providers (`GET /api/providers/oauth`)
// ---------------------------------------------------------------------------

export interface OAuthProviderOverlay {
  name?: string
  disconnectHint?: string
}

const OAUTH_PROVIDER_OVERLAYS: LocaleOverlay<OAuthProviderOverlay> = {
  zh: {
    nous: { name: 'Nous Portal' },
    'openai-codex': { name: 'OpenAI OAuth（ChatGPT）' },
    'qwen-oauth': { name: 'Qwen（通过 Qwen CLI）' },
    'minimax-oauth': { name: 'MiniMax（OAuth）' },
    'xai-oauth': { name: 'xAI Grok OAuth（SuperGrok / Premium+）' },
    'copilot-acp': { name: 'GitHub Copilot（ACP）' },
    anthropic: {
      name: 'Anthropic API 密钥',
      disconnectHint: '请改在“设置 -> 提供方 -> API 密钥”中移除此 API 密钥。'
    },
    'claude-code': {
      name: 'Anthropic OAuth（使用订阅需额外额度）',
      disconnectHint: '此凭据由外部 Claude Code CLI 管理，请在终端中退出登录。'
    }
  }
}

const OAUTH_DISCONNECT_HINTS_ZH: readonly [RegExp, string][] = [
  [/Remove the API key from Settings/i, '请改在“设置 -> API 密钥”中移除该密钥。'],
  [/managed by.*CLI/i, '此凭据由外部 CLI 工具管理，请在对应终端中断开。'],
  [/Run .* to log out/i, '请在终端中运行对应的退出登录命令以断开连接。']
]

export function localizeOAuthProvider(
  providerId: string,
  fallback: { name: string; disconnectHint?: string },
  locale?: Locale
): { name: string; disconnectHint?: string } {
  const active = activeLocale(locale)
  const map = OAUTH_PROVIDER_OVERLAYS[active]

  let disconnectHint = map?.[providerId]?.disconnectHint ?? fallback.disconnectHint

  if (disconnectHint && active === 'zh' && disconnectHint === fallback.disconnectHint) {
    for (const [pattern, replacement] of OAUTH_DISCONNECT_HINTS_ZH) {
      if (pattern.test(disconnectHint)) {
        disconnectHint = replacement

        break
      }
    }
  }

  return {
    name: localizeCatalog(map, providerId, 'name', fallback.name),
    ...(fallback.disconnectHint !== undefined ? { disconnectHint } : {})
  }
}

// ---------------------------------------------------------------------------
// 8. Memory Providers (`GET /api/memory`)
// ---------------------------------------------------------------------------

export interface MemoryProviderOverlay {
  label?: string
  description?: string
}

const MEMORY_PROVIDER_OVERLAYS: LocaleOverlay<MemoryProviderOverlay> = {
  zh: {
    byterover: {
      label: 'ByteRover',
      description: 'ByteRover — 通过 brv CLI 提供分层检索的持久化知识树。'
    },
    hindsight: {
      label: 'Hindsight',
      description: 'Hindsight — 支持知识图谱、实体解析与多策略检索的长期记忆系统。'
    },
    holographic: {
      label: 'Holographic',
      description: 'Holographic 记忆 — 本地 SQLite 事实存储，支持 FTS5 检索、可信度评分与组合召回。'
    },
    honcho: {
      label: 'Honcho',
      description: 'Honcho AI 原生记忆 — 跨会话用户建模，支持辩证问答、语义检索与持久结论。'
    },
    mem0: {
      label: 'Mem0',
      description: 'Mem0 — 服务端 LLM 事实抽取、语义检索、自动去重与可选重排（平台模式）。'
    },
    openviking: {
      label: 'OpenViking',
      description: 'OpenViking 上下文数据库 — 会话级记忆管理，支持自动抽取、分层检索与文件系统式知识浏览。'
    },
    retaindb: {
      label: 'RetainDB',
      description: 'RetainDB — 支持混合检索与 7 种记忆类型的云端记忆 API。'
    },
    supermemory: {
      label: 'Supermemory',
      description: 'Supermemory 语义长期记忆 — 支持画像召回、语义搜索、显式记忆工具与会话摄取。'
    }
  }
}

export function localizeMemoryProvider(
  name: string,
  fallback: { label?: string; description: string },
  locale?: Locale
): { label?: string; description: string } {
  const map = MEMORY_PROVIDER_OVERLAYS[activeLocale(locale)]

  return {
    ...(fallback.label !== undefined ? { label: localizeCatalog(map, name, 'label', fallback.label) } : {}),
    description: localizeCatalog(map, name, 'description', fallback.description)
  }
}

// ---------------------------------------------------------------------------
// 9. Canonical Model Providers & Provider Groups (`CANONICAL_PROVIDERS`)
// ---------------------------------------------------------------------------

export interface CanonicalProviderOverlay {
  label?: string
  description?: string
}

const CANONICAL_PROVIDER_OVERLAYS: LocaleOverlay<CanonicalProviderOverlay> = {
  zh: {
    nous: { label: 'Nous Portal', description: 'Nous Portal（一站式托管 300+ 模型并内置工具调用能力）' },
    fireworks: { label: 'Fireworks AI', description: 'Fireworks AI（兼容 OpenAI 的直连模型 API）' },
    openrouter: { label: 'OpenRouter', description: 'OpenRouter（按量计费的多模型聚合平台）' },
    moa: { label: '混合代理（MoA）', description: '混合代理预设（多个参考模型并行输出后再由汇总模型综合决策）' },
    novita: { label: 'NovitaAI', description: 'NovitaAI（云端模型 API、智能体沙箱与 GPU 云）' },
    lmstudio: { label: 'LM Studio', description: 'LM Studio（本地桌面应用内置模型服务）' },
    anthropic: { label: 'Anthropic', description: 'Anthropic（通过 API 密钥或 Claude Code 访问 Claude 模型）' },
    'openai-codex': { label: 'OpenAI Codex', description: 'OpenAI Codex（通过 ChatGPT 订阅或 API 密钥使用）' },
    'openai-api': { label: 'OpenAI API', description: 'OpenAI API（api.openai.com 直连 API 密钥）' },
    alibaba: { label: '通义千问云端（DashScope）', description: '阿里云 DashScope（通义千问及多厂商模型）' },
    'alibaba-coding-plan': { label: '通义千问编程计划', description: '阿里云通义千问编程套餐接口' },
    'xai-oauth': {
      label: 'xAI Grok OAuth（SuperGrok / Premium+）',
      description: 'xAI Grok OAuth（SuperGrok / Premium+ 订阅登录）'
    },
    xiaomi: { label: '小米 MiMo', description: '小米 MiMo（MiMo-V2.5 与 V2 系列：pro、omni、flash）' },
    'tencent-tokenhub': { label: '腾讯 TokenHub', description: '腾讯 TokenHub（通过 tokenhub.tencentmaas.com 访问混元预览版）' },
    nvidia: { label: 'NVIDIA NIM', description: 'NVIDIA NIM（通过 build.nvidia.com 或本地 NIM 访问 Nemotron 模型）' },
    copilot: { label: 'GitHub Copilot', description: 'GitHub Copilot（使用 GITHUB_TOKEN 或 gh auth 令牌）' },
    'copilot-acp': { label: 'GitHub Copilot ACP', description: 'GitHub Copilot ACP（通过本地 copilot --acp --stdio 进程）' },
    huggingface: { label: 'Hugging Face', description: 'Hugging Face 推理提供方' },
    gemini: { label: 'Google AI Studio', description: 'Google AI Studio（原生 Gemini API）' },
    vertex: { label: 'Google Vertex AI', description: 'Google Vertex AI（通过 GCP 服务账号或 ADC 访问 Gemini）' },
    deepseek: { label: 'DeepSeek', description: 'DeepSeek（V3、R1、Coder 直连 API）' },
    xai: { label: 'xAI', description: 'xAI Grok（直连 API）' },
    zai: { label: '智谱 Z.AI / GLM', description: '智谱 Z.AI / GLM 直连 API' },
    'kimi-coding': { label: 'Kimi / Kimi Coding Plan', description: 'Kimi 编程计划（api.kimi.com 与月之暗面国际 API）' },
    'kimi-coding-cn': { label: 'Kimi / 月之暗面（中国区）', description: 'Kimi / 月之暗面中国大陆直连 API' },
    stepfun: { label: '阶跃星辰 Step Plan', description: '阶跃星辰 Step Plan（智能体与编程模型 API）' },
    minimax: { label: 'MiniMax', description: 'MiniMax（国际直连 API）' },
    'minimax-oauth': { label: 'MiniMax（OAuth）', description: '通过浏览器 OAuth 登录 MiniMax（minimax.io 编程计划）' },
    'minimax-cn': { label: 'MiniMax（中国区）', description: 'MiniMax 中国大陆直连 API' },
    'ollama-cloud': { label: 'Ollama Cloud', description: 'Ollama Cloud（ollama.com 云端托管开源模型）' },
    arcee: { label: 'Arcee AI', description: 'Arcee AI（Trinity 系列直连 API）' },
    gmi: { label: 'GMI Cloud', description: 'GMI Cloud（多模型直连 API）' },
    kilocode: { label: 'Kilo Code', description: 'Kilo Code（Kilo 网关 API）' },
    'opencode-zen': { label: 'OpenCode Zen', description: 'OpenCode Zen（精选编程模型按量付费）' },
    'opencode-go': { label: 'OpenCode Go', description: 'OpenCode Go（开源编程模型月度订阅）' },
    bedrock: { label: 'AWS Bedrock', description: 'AWS Bedrock（Claude、Nova、Llama、DeepSeek；IAM 或 API 密钥）' },
    'azure-foundry': { label: 'Azure Foundry', description: 'Azure Foundry（你自己的 Azure AI 部署，支持 OpenAI / Anthropic 接口）' },
    'ai-gateway': { label: 'Vercel AI Gateway', description: 'Vercel AI Gateway（多模型聚合网关）' },
    'qwen-oauth': { label: 'Qwen OAuth（门户）', description: 'Qwen OAuth（复用本地 Qwen CLI 登录状态）' },
    custom: { label: '自定义接口', description: 'OpenAI 兼容自定义模型接口' }
  }
}

const PROVIDER_GROUP_OVERLAYS: LocaleOverlay<CanonicalProviderOverlay> = {
  zh: {
    kimi: { label: 'Kimi / 月之暗面', description: '编程计划、月之暗面国际版与中国区接口' },
    minimax: { label: 'MiniMax', description: '国际版、OAuth 编程计划与中国区接口' },
    xai: { label: 'xAI Grok', description: '直连 API 或 SuperGrok / Premium+ OAuth' },
    google: { label: 'Google Gemini', description: 'Google AI Studio（API 密钥）' },
    openai: { label: 'OpenAI', description: 'Codex CLI 或 OpenAI 直连 API' },
    qwen: { label: '通义千问（Qwen）', description: '阿里云 DashScope、编程计划与 Qwen CLI OAuth' },
    opencode: { label: 'OpenCode', description: 'Zen 按量付费或 Go 月度订阅' },
    copilot: { label: 'GitHub Copilot', description: 'GitHub 令牌 API 或 copilot --acp 本地进程' }
  }
}

export function localizeCanonicalProvider(
  slug: string,
  fallback: { label: string; description?: string },
  locale?: Locale
): { label: string; description?: string } {
  const map = CANONICAL_PROVIDER_OVERLAYS[activeLocale(locale)]

  return {
    label: localizeCatalog(map, slug, 'label', fallback.label),
    ...(fallback.description !== undefined
      ? { description: localizeCatalog(map, slug, 'description', fallback.description) }
      : {})
  }
}

export function localizeProviderGroup(
  groupId: string,
  fallback: { label: string; description?: string },
  locale?: Locale
): { label: string; description?: string } {
  const map = PROVIDER_GROUP_OVERLAYS[activeLocale(locale)]

  return {
    label: localizeCatalog(map, groupId, 'label', fallback.label),
    ...(fallback.description !== undefined
      ? { description: localizeCatalog(map, groupId, 'description', fallback.description) }
      : {})
  }
}
