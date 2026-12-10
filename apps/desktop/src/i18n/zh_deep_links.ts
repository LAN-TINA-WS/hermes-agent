import type { GatewayGroupOpenCopy, SkillDeepLinkCopy } from './types_deep_links'

export const zhSkillDeepLink: SkillDeepLinkCopy = {
  installTitle: (name: string) => `安装“${name}”？`,
  installDescription: '该技能将在新会话中可用。请仅安装来自可信来源的技能。',
  installTo: '安装到',
  thisComputer: '此电脑',
  installing: '正在安装…',
  installComplete: (name: string) => `已安装“${name}”`,
  destinationChanged: '目标位置已更改，请关闭此对话框后重新打开安装链接。',
  installed: '已安装',
  source: '来源'
}

export const zhGatewayGroupOpen: GatewayGroupOpenCopy = {
  opening: '正在打开群聊…',
  lookupFailed: '无法在网关上查找此群组，请重试。',
  missing: '此群聊已不存在。'
}
