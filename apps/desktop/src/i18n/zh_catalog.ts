import type { TranslationOverrides } from './define-locale'

export const zhCatalog = {
  add: '添加',
  added: '已添加',
  discover: '发现',
  featured: '精选',
  explorePlugins: '探索插件',
  exploreSkills: '探索技能',
  mostStarred: '星标最多',
  newest: '最新发布',
  recentlyUpdated: '最近更新',
  mostUsed: '最常使用',
  relevance: '相关性',
  updateAvailable: '可更新',
  updatesAvailable: (count: number) => `更新 · ${count}`,
  alphabetical: '名称',
  sortBy: '排序方式',
  seeAll: '查看全部',
  related: '类似推荐',
  tags: '标签',
  screenshots: '截图',
  listView: '列表视图',
  cardView: '卡片视图',
  installTitle: (name: string) => `安装“${name}”？`,
  installDescription: '此技能将在新会话中可用。请仅安装可信来源的内容。',
  installTo: '安装到',
  thisComputer: '此电脑',
  installing: '正在安装…',
  installComplete: (name: string) => `已安装“${name}”`,
  destinationChanged: '安装目标已更改。请关闭此对话框并重新打开安装链接。',
  install: '安装',
  installed: '已安装',
  searchSkills: '搜索技能',
  searchCategories: '搜索分类',
  noCategoryMatches: (query: string) => `没有与“${query}”匹配的分类。`,
  clearSearch: '清除搜索',
  showAllCategories: (count: number) => `显示全部 ${count}`,
  searchPlugins: '搜索插件',
  allSources: '所有来源',
  allCategories: '所有分类',
  about: '简介',
  author: '作者',
  source: '来源',
  category: '分类',
  version: '版本',
  platforms: '支持的平台',
  requires: '依赖项',
  tools: '工具',
  hooks: '钩子',
  middleware: '中间件',
  commands: '命令',
  license: '许可证',
  addedDate: '添加日期',
  updatedDate: '更新日期',
  repository: '代码仓库',
  documentation: '文档',
  noResults: '没有匹配项',
  tryAnother: '请尝试其他搜索或清除筛选条件。',
  clearFilters: '清除筛选条件',
  filters: '筛选条件',
  loadFailed: '无法加载目录',
  retry: '重试',
  more: '显示更多',
  pinned: '已审核的提交',
  snapshotHint: '内容来自 Hermes 目录。浏览时不会连接来源代码仓库。',
  installHint: '安装前请检查源代码。更改将在新会话中生效。',
  results: (count: number) => `${count.toLocaleString('zh')} 个结果`,
  back: '返回结果',
  filtersActive: (count: number) => `筛选（已启用 ${count} 项）`,
  sortedBy: (label: string) => `排序：${label}`,
  updatesFilter: (count: number) => `可更新 ${count}`,
  updateAllCount: (count: number) => `全部更新（${count}）`,
  tier: '等级',
  previousSlide: '上一个精选',
  nextSlide: '下一个精选',
  slideOf: (index: number, count: number) => `第 ${index} / ${count} 项`,
  tierLabels: {
    official: '官方',
    verified: '已认证',
    community: '社区'
  },
  tiers: {
    official: {
      title: '官方插件',
      blurb: '由 Nous Research 开发并维护。'
    },
    verified: {
      title: '认证插件',
      blurb: '由集成服务官方团队提供，经 Nous 审核认证。'
    }
  },
  moreToExplore: '更多探索',
  moreToExploreBlurb: '集中浏览目录中的更多小众与特色分类。',
  skillsFor: (category: string) => `适用于 ${category} 的技能。`,
  discoverKind: (kind: string) => `探索 ${kind}`,
  developer: {
    heading: '开发者模式',
    title: '为 Hermes 构建扩展',
    pitch: '开发了工具、连接器、插件或 Mod？',
    pitchFollowUp: '想尝试但不知道如何开始？',
    submit: '提交 Mod',
    docs: '开发者文档'
  },
  toolsets: {
    mostUsed: '最常使用',
    mostUsedBlurb: '此配置档案中 Hermes 最常调用的工具集。',
    essentials: '核心必备',
    essentialsBlurb: '大多数 Hermes 日常任务依赖的基础工具集。',
    toolCount: (count: number) => `${count} 个工具`,
    callCount: (count: string, _calls: number) => `${count} 次调用`,
    themes: {
      work: {
        label: '浏览、办公与自动化',
        blurb: '操控浏览器与桌面、编辑文件、运行代码及安排定时任务。'
      },
      create: {
        label: '视觉、听觉与创作',
        blurb: '理解图片与视频、语音转文字以及生成多媒体内容。'
      },
      recall: {
        label: '记忆与知识',
        blurb: '管理 Hermes 记住的内容，以及可检索的技能与对话历史。'
      },
      connect: {
        label: '连接与外部交互',
        blurb: '连接账号、其他 Agent、智能家居以及网页之外的搜索服务。'
      },
      more: {
        label: '更多工具',
        blurb: '此配置档案中可开启的其他全部工具。'
      }
    }
  }
} satisfies TranslationOverrides['catalog']

export const zhSkillDeepLink = {
  installTitle: (name: string) => `安装“${name}”？`,
  installDescription: '此技能将在新会话中可用。请仅安装可信来源的内容。',
  installTo: '安装到',
  thisComputer: '此电脑',
  installing: '正在安装…',
  installComplete: (name: string) => `已安装“${name}”`,
  destinationChanged: '安装目标已更改。请关闭此对话框并重新打开安装链接。',
  installed: '已安装',
  source: '来源'
} satisfies TranslationOverrides['skillDeepLink']
