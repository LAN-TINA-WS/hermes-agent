import { afterEach, beforeEach, expect, test } from 'vitest'

import { setRuntimeI18nLocale } from '@/i18n'

import { $notifications, clearNotifications, isDiskFullErrorMessage, notifyError } from './notifications'

beforeEach(() => {
  clearNotifications()
  setRuntimeI18nLocale('en')
})

afterEach(() => {
  setRuntimeI18nLocale('en')
})

function lastMessage(): string {
  return $notifications.get()[0]?.message ?? ''
}

// Regression for #39365: a gateway auth 401 (bad API_SERVER_KEY) must not be
// summarized as a provider (OpenAI/OpenRouter) API key problem.
test('gateway_auth_failed error is summarized as gateway auth, not provider key', () => {
  notifyError(
    new Error(
      '401 {"error": {"message": "Invalid gateway API key (API_SERVER_KEY)", "type": "gateway_auth_error", "code": "gateway_auth_failed"}}'
    ),
    'Request failed'
  )

  expect(lastMessage()).toContain('API_SERVER_KEY')
  expect(lastMessage()).not.toMatch(/OpenAI/i)
})

test('provider invalid_api_key error still maps to the OpenAI summary', () => {
  notifyError(
    new Error('401 {"error": {"message": "Incorrect API key provided", "code": "invalid_api_key"}}'),
    'Request failed'
  )

  expect(lastMessage()).toMatch(/OpenAI rejected the API key/i)
})

test('disk-full / ENOSPC errors toast a free-space message', () => {
  expect(isDiskFullErrorMessage('OSError: [Errno 28] No space left on device')).toBe(true)
  expect(isDiskFullErrorMessage('sqlite3.OperationalError: database or disk is full')).toBe(true)
  expect(isDiskFullErrorMessage('disk full: session storage could not be written — free some disk space')).toBe(true)
  expect(isDiskFullErrorMessage('This is often a full disk — free some space')).toBe(true)
  expect(isDiskFullErrorMessage('session storage could not be written: permission denied')).toBe(false)
  expect(isDiskFullErrorMessage('network timeout')).toBe(false)

  notifyError(new Error('OSError: [Errno 28] No space left on device: state.db'), 'Prompt failed')

  expect(lastMessage()).toMatch(/Disk full/i)
  expect(lastMessage()).toMatch(/free some space/i)
})

test('session storage write failure is treated as disk-full class', () => {
  notifyError(
    new Error('disk full: session storage could not be written — free some disk space and try again'),
    'Prompt failed'
  )

  expect(lastMessage()).toMatch(/Disk full/i)
})

test('4018 and 4028 rewind errors map to localized English and Chinese summaries', () => {
  notifyError(
    new Error('target user message was already compacted or archived and cannot be rewound'),
    'Restore failed'
  )
  expect(lastMessage()).toMatch(/compacted or archived/i)

  notifyError(new Error('target user message is no longer in session history'), 'Restore failed')
  expect(lastMessage()).toMatch(/no longer in the active session history/i)

  notifyError(
    new Error('truncation would erase the entire session transcript; resubmit with confirm_empty_truncate=true'),
    'Restore failed'
  )
  expect(lastMessage()).toMatch(/prevent erasing the entire session transcript/i)

  setRuntimeI18nLocale('zh')

  notifyError(new Error('target user message was already compacted or archived and cannot be rewound'), '恢复失败')
  expect(lastMessage()).toBe('这条早期消息已被压缩或归档，无法回退到此位置。')

  notifyError(new Error('target user message is no longer in session history'), '恢复失败')
  expect(lastMessage()).toBe('目标消息已不在当前会话历史中，请刷新或重新打开会话后再试。')

  notifyError(
    new Error('truncation would erase the entire session transcript; resubmit with confirm_empty_truncate=true'),
    '恢复失败'
  )
  expect(lastMessage()).toBe('为防止清空整个会话记录，本次回退已被拦截。请先刷新会话后再试。')
})
