import type { UninstallSectionTranslations } from './types_uninstall_section'

// 设置 > 关于 > 卸载，由 zh.ts 组合为 `settings.uninstallSection`。
export const zhUninstallSection: UninstallSectionTranslations = {
  dangerZone: '危险区域',
  checkingInstalled: '正在检查已安装组件…',
  uninstallHermes: '卸载 Hermes',
  managedBody: '此安装由系统托管，Hermes 无法自行卸载。',
  dataKept: path => `你的配置、对话和密钥保存在 ${path}。移除应用不会删除这些数据。`,
  openAppsSettings: '打开应用设置',
  chooseHowMuch: '选择要移除的范围。应用将关闭以完成卸载；随时可重新运行安装程序恢复。',
  confirmUninstall: '确认卸载',
  confirmBody: what => `此操作将移除${what}，且无法撤销。`,
  appLabel: '应用：',
  couldNotStart: '无法启动卸载程序。',
  uninstalling: '正在卸载…',
  yesUninstall: '确认卸载',
  options: {
    gui: {
      title: '仅卸载桌面界面',
      description: '移除此桌面端应用，保留 Hermes Agent、配置与对话记录。',
      consequence: '桌面端聊天界面（本应用及其缓存数据）'
    },
    lite: {
      title: '卸载桌面界面与 Agent，保留数据',
      description: '移除桌面应用与 Hermes Agent，但保留配置、对话记录和密钥以便日后重装。',
      consequence: '桌面界面与 Hermes Agent（保留配置、对话与密钥）'
    },
    full: {
      title: '彻底卸载全部内容',
      description: '移除应用、Agent 以及全部用户数据——配置、对话、定时任务、密钥与日志。',
      consequence: '全部内容——桌面界面、Hermes Agent 以及你的所有配置、对话、密钥与日志'
    }
  }
}
