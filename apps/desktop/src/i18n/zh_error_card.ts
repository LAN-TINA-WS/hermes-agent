import type { Translations } from './types'
import type { DataPolicyErrorCopy } from './types_data_policy'

type ThreadCopy = Translations['assistant']['thread']

// Error-card copy outside the per-code entries (lib/error-surface-copy.ts): the layer fallbacks used when a
// failure code has no own entry, and the data_policy_denied free-model card with its action labels.
// Partial like the rest of this locale: an untranslated layer falls back to English.
export const zhErrorCard: Pick<ThreadCopy, keyof DataPolicyErrorCopy> & {
  [K in 'errorLayerBodies' | 'errorLayers']: Partial<ThreadCopy[K]>
} = {
  errorUpgradePlan: '升级套餐',
  errorChooseCompressionModel: '选择压缩模型',
  errorDataPolicyFreeModel: {
    title: '免费模型无法读取此聊天',
    body: '此聊天包含来自已连接应用的结果，而免费模型可能会用你的数据进行训练。升级套餐后即可使用不训练的模型，或新建一个不含该结果的聊天。'
  },
  errorLayers: {
    auth: '认证错误',
    billing: '额度不足',
    disk: '磁盘已满',
    endpoint: '自定义端点错误',
    gateway: '无法发送你的消息',
    generic: '本轮失败',
    provider: '模型服务商错误',
    runtime: '本地运行时错误',
    streaming: '流式连接错误'
  },
  errorLayerBodies: {
    auth: 'AI 服务拒绝了你的登录认证。请检查该服务商的凭证，然后重新发送消息。',
    billing: '你在该服务商的账户已无可用额度。请充值或切换服务商后再发送。',
    disk: '磁盘空间已满，Hermes 无法保存此对话。请释放部分空间后重试。',
    gateway: 'Hermes 在启动此次回复时遇到内部问题。请重新发送消息；若持续出现，请发送诊断信息。',
    runtime: 'Hermes 在启动此次回复时遇到内部问题。请重新发送消息；若持续出现，请发送诊断信息。',
    generic: 'Hermes 回复时出现问题。请重试；若问题持续，请复制错误详情。',
    provider: 'AI 服务无法完成此请求。请稍后重试或切换服务商。',
    endpoint: 'Hermes 无法连接到你的自定义模型服务器。请确认它正在运行，然后重新发送消息。',
    streaming: '回复完成前连接已断开。请重试以重新发送。'
  }
}
