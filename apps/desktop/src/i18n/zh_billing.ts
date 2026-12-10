import type { BillingTranslations } from './types_billing'

// 对话线程与输入框共用的计费提示文案，由 zh.ts 展开引用。
export const zhBilling: BillingTranslations = {
  freePlanLimit: {
    title: '已达到免费额度上限',
    body: time =>
      (time ? `您的免费额度将于 ${time} 重置。` : '') +
      '付费方案 $20/月起，包含任意模型额度以及即使电脑关机也能持续工作的云端 Hermes。',
    status: time => (time ? `已达免费上限 · ${time} 重置` : '已达免费上限'),
    viewPlans: '查看方案',
    sendWhenResets: '重置后自动发送',
    sendsAt: time => `将于 ${time} 发送`,
    welcomeBack: '欢迎回来！需要立即发送你之前的提示词吗？',
    sendPrompt: '发送上一条提示词'
  },
  billingBlock: {
    titleNous: 'Nous 额度已用完',
    titleProvider: provider => `${provider} 额度已用完`,
    fallbackMessage: '您的账户余额不足，请充值额度后继续使用。',
    openBilling: '打开账单',
    addCredits: '充值额度',
    dismiss: '关闭'
  }
}
