import type { Translations } from './types'

export const zhAppTour: Translations['appTour'] = {
  sessions: { title: '你的会话', text: '所有对话都保存在这里。可随时搜索、置顶或重新打开。' },
  composer: { title: '在这里提问', text: '说出你想完成的事情，输入 @ 可引入文件。' },
  newSession: { title: '开启新会话', text: '每次新建会话都会拥有独立上下文，建议按任务分开使用。' },
  model: { title: '模型选择器', text: '选择由哪个模型为你作答。' },
  modelLocal: '这台电脑支持本地运行模型：设置 > 服务商 > 本地模型。',
  capabilities: { title: '能力中心', text: '管理 Hermes 可使用的技能、工具与插件，可在此添加更多能力。' },
  messaging: { title: '消息渠道', text: '通过 Telegram、Slack、Discord 等平台随时联系 Hermes。' },
  rightPane: { title: '工作侧栏', text: '在右侧打开文件、终端、代码审查与应用内浏览器。' }
}
