import type { CatalogInstallTranslations } from './types_catalog_install'

export const zhCatalogInstall: CatalogInstallTranslations = {
  preparing: '正在准备安装…',
  install: '安装',
  advanced: '高级',
  skip: '跳过',
  installing: '正在安装…',
  installed: '已安装',
  notInstalled: '未安装',
  failed: '失败',
  showNames: '显示名称',
  hideNames: '隐藏名称',
  skill: name => `技能 ${name}`,
  kind: { plugin: '插件', skill: '技能' },
  tier: { official: '官方', verified: '已认证', community: '社区' },
  targetProfile: profile => `将安装到 ${profile} 配置档案`,
  sendFailed: '无法发送你的选择，请重试。',
  commitLabel: '提交',
  subdirLabel: '目录',
  securityHeading: '安全检查',
  scan: { passed: '安全扫描通过', warnings: '安全扫描发现警告', failed: '安全扫描未通过' },
  requirementsLabel: '前置要求',
  requiresHermes: range => `需要 Hermes ${range}`,
  envVar: name => `${name} 环境变量`,
  credentialsHeading: '凭证',
  phase: {
    downloading: '正在下载…',
    python_packages: '正在安装 Python 依赖包…',
    loading_tools: '正在加载工具…'
  },
  serverNotConnected: (server, reason) => `MCP 服务器 ${server} 未连接${reason ? `：${reason}` : ''}`,
  notEnabled: '已安装但尚未启用',
  missingEnv: names => `请设置 ${names} 以完成配置`,
  alreadyInstalled: '已安装，保持原样'
}
