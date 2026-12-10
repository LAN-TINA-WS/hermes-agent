import type { GatewayAutostartCopy } from './types_gateway_autostart'

export const zhGatewayAutostart: GatewayAutostartCopy = {
  sectionTitle: '开机启动',
  title: '登录系统时在后台运行 Hermes',
  tooltip: '无需打开应用，例行任务与手机端连接也能正常工作。若关闭此项，则需在登录后手动打开 Hermes。',
  changeLater: '可随时在 设置 → 网关 中更改此选项。',
  infoLabel: '了解后台运行 Hermes',
  status: {
    updating: '正在更新…',
    activeLaunchd: '已启用 · macOS LaunchAgent',
    activeSystemd: '已启用 · systemd 用户服务',
    activeWindows: '已启用 · Windows 登录自启',
    activeGeneric: '已启用 · 已安装登录启动服务'
  },
  applyFailed: '无法开启后台运行，稍后可在设置中更改。',
  loadFailed: '无法读取后台运行设置',
  saveFailed: '无法更改后台运行设置',
  unavailable: {
    managed: '此项由系统策略统一管理，Hermes 无法在此更改。',
    aliasUnavailable: '请在 Windows 设置 > 应用 > 高级应用设置 > 应用执行别名 中启用 Hermes 别名后重试。',
    container: 'Hermes 运行在容器中时不支持此功能。',
    unsupported: '此电脑不支持登录时后台自动运行 Hermes。'
  }
}
