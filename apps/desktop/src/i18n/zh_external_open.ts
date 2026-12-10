import type { ExternalOpenFailedCopy } from './types_external_open'

export const zhExternalOpenFailed: ExternalOpenFailedCopy = {
  title: '无法打开此链接',
  message: '没有注册用于打开此地址的浏览器。请复制链接并手动打开。',
  copyUrl: '复制链接',
  close: '关闭',
  missing: {
    title: '未找到文件',
    message: '此文件不存在——可能已被删除或移动，或位于另一台机器上。'
  }
}
