import { describe, expect, it } from 'vitest'

import { buildGroups } from '@/components/assistant-ui/thread/list'
import { type ChatMessage, chatMessageText, preserveLocalAssistantErrors, toChatMessages } from '@/lib/chat-messages'

import { appendLiveSessionProjection, preserveLocalPendingTurnMessages, reconcileResumeMessages } from './utils'

const msg = (
  id: string,
  role: ChatMessage['role'],
  text: string,
  extra: Partial<ChatMessage> = {}
): ChatMessage => ({
  id,
  parts: text ? [{ type: 'text', text }] : [],
  role,
  ...extra
})

describe('session-switch regression suite (S-P0-1, S-P0-2, S-P1-5, R-P2-4)', () => {
  it('S-P0-1: prevents old multi-step interim bubbles from ghost-surfing below the newest turn on repeated switches', () => {
    // Exact reproduction of the live `20261022_124650_12f760` screenshot:
    // - Earlier multi-step turns added extra live `assistant-stream-*` bubbles
    // - Turn 125 (`有推荐的封面吗？`) produced 2 live bubbles (interim w/ reasoning + final)
    // - Turns 126..129 were 4 normal single-step Q&A turns
    // - Turn 130 (`完美！开始执行！`) produced 2 live bubbles (interim + final)
    // REST `toChatMessages()` merges each multi-step turn into 1 bubble.
    const restTranscript = toChatMessages([
      // Earlier multi-step turn (merged into 1 REST bubble)
      { id: 100, role: 'user', content: '做第 4 集', timestamp: 1000 },
      {
        id: 101,
        role: 'assistant',
        content: '步骤1旁白',
        tool_calls: [{ id: 'tc-1', function: { name: 'terminal', arguments: '{}' } }],
        timestamp: 1001
      },
      { id: 102, role: 'tool', tool_call_id: 'tc-1', content: 'ok', timestamp: 1002 },
      {
        id: 103,
        role: 'assistant',
        content: '步骤2旁白',
        tool_calls: [{ id: 'tc-2', function: { name: 'terminal', arguments: '{}' } }],
        timestamp: 1003
      },
      { id: 104, role: 'tool', tool_call_id: 'tc-2', content: 'ok', timestamp: 1004 },
      { id: 105, role: 'assistant', content: '第 4 集完成啦', timestamp: 1005 },

      // Turn 125 (OLD_COVER — multi-step with reasoning + tool)
      { id: 221377, role: 'user', content: '有推荐的封面吗？', timestamp: 2000 },
      {
        id: 221378,
        role: 'assistant',
        reasoning: '挑最吸睛的 3 张封面',
        content: '我把最适合做 1～5 集总集篇 的 3 张 1080P 王炸封面直接复制到了文件夹下面',
        tool_calls: [{ id: 'tc-cover', function: { name: 'execute_code', arguments: '{}' } }],
        timestamp: 2001
      },
      { id: 221379, role: 'tool', tool_call_id: 'tc-cover', content: 'copied', timestamp: 2002 },
      { id: 221380, role: 'assistant', content: '3 张 1080P 合集封面都已经放进目录里确认存在啦', timestamp: 2003 },

      // 4 normal single-step turns
      { id: 221388, role: 'user', content: '这个怎么样?', timestamp: 2100 },
      { id: 221390, role: 'assistant', content: '这张裁切得太绝了！', timestamp: 2101 },
      { id: 221396, role: 'user', content: '一天发2次可以吗？', timestamp: 2200 },
      { id: 221398, role: 'assistant', content: '完全可以！', timestamp: 2201 },
      { id: 221400, role: 'user', content: '继续做07，有什么推荐？', timestamp: 2300 },
      { id: 221401, role: 'assistant', content: '第 07 集推荐方案来啦！', timestamp: 2301 },
      { id: 221404, role: 'user', content: '来个变大搬到床上的剧情', timestamp: 2400 },
      { id: 221407, role: 'assistant', content: '这个脑洞太神了！', timestamp: 2401 },

      // Turn 130 (NEW_EP7 — latest multi-step turn)
      { id: 221411, role: 'user', content: '完美！开始执行！', timestamp: 2500 },
      {
        id: 221413,
        role: 'assistant',
        reasoning: '先写第 1 段提示词',
        content: '收到！第 07 集正式开跑！',
        tool_calls: [{ id: 'tc-ep7', function: { name: 'terminal', arguments: '{}' } }],
        timestamp: 2501
      },
      { id: 221415, role: 'tool', tool_call_id: 'tc-ep7', content: 'proc_4fcb47af7d9a', timestamp: 2502 },
      { id: 221416, role: 'assistant', content: '第 07 集第 1 段已经在后台跑起来啦 (proc_4fcb47af7d9a)！', timestamp: 2503 }
    ])

    // Live warm cache where every multi-step turn had separate settled `assistant-stream-*` bubbles
    const liveWarmCache: ChatMessage[] = [
      msg('user-100', 'user', '做第 4 集'),
      msg('assistant-stream-101', 'assistant', '步骤1旁白', {
        interim: true,
        pending: false,
        parts: [
          { type: 'tool-call', toolCallId: 'tc-1', toolName: 'terminal', args: {}, result: 'ok' },
          { type: 'text', text: '步骤1旁白' }
        ]
      }),
      msg('assistant-stream-103', 'assistant', '步骤2旁白', {
        interim: true,
        pending: false,
        parts: [
          { type: 'tool-call', toolCallId: 'tc-2', toolName: 'terminal', args: {}, result: 'ok' },
          { type: 'text', text: '步骤2旁白' }
        ]
      }),
      msg('assistant-stream-105', 'assistant', '第 4 集完成啦', { pending: false }),

      msg('user-221377', 'user', '有推荐的封面吗？'),
      msg('assistant-stream-221378', 'assistant', '我把最适合做 1～5 集总集篇 的 3 张 1080P 王炸封面直接复制到了文件夹下面', {
        interim: true,
        pending: false,
        parts: [
          { type: 'reasoning', text: '挑最吸睛的 3 张封面' },
          { type: 'tool-call', toolCallId: 'tc-cover', toolName: 'execute_code', args: {}, result: 'copied' },
          { type: 'text', text: '我把最适合做 1～5 集总集篇 的 3 张 1080P 王炸封面直接复制到了文件夹下面' }
        ]
      }),
      msg('assistant-stream-221380', 'assistant', '3 张 1080P 合集封面都已经放进目录里确认存在啦', { pending: false }),

      msg('user-221388', 'user', '这个怎么样?'),
      msg('assistant-stream-221390', 'assistant', '这张裁切得太绝了！', { pending: false }),
      msg('user-221396', 'user', '一天发2次可以吗？'),
      msg('assistant-stream-221398', 'assistant', '完全可以！', { pending: false }),
      msg('user-221400', 'user', '继续做07，有什么推荐？'),
      msg('assistant-stream-221401', 'assistant', '第 07 集推荐方案来啦！', { pending: false }),
      msg('user-221404', 'user', '来个变大搬到床上的剧情'),
      msg('assistant-stream-221407', 'assistant', '这个脑洞太神了！', { pending: false }),

      msg('user-221411', 'user', '完美！开始执行！'),
      msg('assistant-stream-221413', 'assistant', '收到！第 07 集正式开跑！', {
        interim: true,
        pending: false,
        parts: [
          { type: 'reasoning', text: '先写第 1 段提示词' },
          { type: 'tool-call', toolCallId: 'tc-ep7', toolName: 'terminal', args: {}, result: 'proc_4fcb47af7d9a' },
          { type: 'text', text: '收到！第 07 集正式开跑！' }
        ]
      }),
      msg('assistant-stream-221416', 'assistant', '第 07 集第 1 段已经在后台跑起来啦 (proc_4fcb47af7d9a)！', {
        pending: false
      })
    ]

    // Switch #1
    const pass1 = preserveLocalPendingTurnMessages(
      reconcileResumeMessages(restTranscript, liveWarmCache),
      liveWarmCache
    )

    // Switch #2 (verify no snowballing drift)
    const pass2 = preserveLocalPendingTurnMessages(reconcileResumeMessages(restTranscript, pass1), pass1)

    for (const result of [pass1, pass2]) {
      expect(result).toHaveLength(restTranscript.length)
      // Latest message MUST remain Turn 130 (`proc_4fcb47af7d9a`), NEVER Turn 125 (`王炸封面`)!
      expect(chatMessageText(result.at(-1)!)).toContain('proc_4fcb47af7d9a')
      expect(chatMessageText(result.at(-1)!)).not.toContain('王炸封面')
      // Middle single-step turns must NOT be overwritten by earlier interim text!
      const answers = result.filter(m => m.role === 'assistant').map(m => chatMessageText(m))
      expect(answers[2]).toBe('这张裁切得太绝了！')
      expect(answers[3]).toBe('完全可以！')
      expect(answers[4]).toBe('第 07 集推荐方案来啦！')
      expect(answers[5]).toBe('这个脑洞太神了！')
    }
  })

  it('S-P0-2: anchors an earlier failed turn in place even after a later turn succeeds', () => {
    const current: ChatMessage[] = [
      msg('user-local-1', 'user', 'first prompt'),
      msg('assistant-err-1', 'assistant', '', { error: 'HTTP 429 rate limited' }),
      msg('user-local-2', 'user', '继续'),
      msg('assistant-stream-2', 'assistant', 'second succeeded')
    ]

    const next: ChatMessage[] = [
      msg('row-1-user', 'user', 'first prompt', { rowId: 1 }),
      msg('row-2-user', 'user', '继续', { rowId: 2 }),
      msg('row-3-assistant', 'assistant', 'second succeeded', { rowId: 3 })
    ]

    const merged = preserveLocalAssistantErrors(next, current)

    expect(merged.map(m => m.id)).toEqual(['row-1-user', 'assistant-err-1', 'row-2-user', 'row-3-assistant'])
  })

  it('S-P0-2: matches failed image-attachment turn across data: preview URLs and @image: persisted refs', () => {
    const current: ChatMessage[] = [
      msg('user-local-img', 'user', 'check this image', {
        attachmentRefs: ['data:image/png;base64,AAA']
      }),
      msg('assistant-err-img', 'assistant', '', { error: 'provider timeout' })
    ]

    const next: ChatMessage[] = [
      msg('row-10-user', 'user', 'check this image', {
        rowId: 10,
        attachmentRefs: ['@image:C:\\Users\\Administrator\\img.png']
      })
    ]

    const merged = preserveLocalAssistantErrors(next, current)

    expect(merged.map(m => m.id)).toEqual(['row-10-user', 'assistant-err-img'])
  })

  it('S-P0-2: consumes unanswered user indices so duplicate identical prompts do not pile errors onto the first one', () => {
    const current: ChatMessage[] = [
      msg('user-a', 'user', '继续'),
      msg('err-a', 'assistant', '', { error: '429 #1' }),
      msg('user-b', 'user', '继续'),
      msg('err-b', 'assistant', '', { error: '429 #2' })
    ]

    const next: ChatMessage[] = [
      msg('row-1-user', 'user', '继续', { rowId: 1 }),
      msg('row-2-user', 'user', '继续', { rowId: 2 })
    ]

    const merged = preserveLocalAssistantErrors(next, current)

    expect(merged.map(m => m.id)).toEqual(['row-1-user', 'err-a', 'row-2-user', 'err-b'])
  })

  it('S-P1-5: appendLiveSessionProjection does not hijack an earlier turn error row that shares assistant-stream-{sid}', () => {
    const base: ChatMessage[] = [
      msg('row-1-user', 'user', 'turn 1'),
      msg('assistant-stream-rt1', 'assistant', '', { error: 'old error', pending: false }),
      msg('row-2-user', 'user', 'turn 2')
    ]

    const projected = appendLiveSessionProjection(base, {
      session_id: 'rt1',
      inflight: {
        user: 'turn 2',
        assistant: 'streaming turn 2',
        streaming: true
      }
    })

    expect(projected).toHaveLength(4)
    // Turn 1 error row stays untouched at index 1
    expect(projected[1].error).toBe('old error')
    expect(projected[1].pending).toBe(false)
    // Turn 2 live bubble appends at index 3 with a non-colliding id
    expect(projected[3].id).not.toBe('assistant-stream-rt1')
    expect(chatMessageText(projected[3])).toBe('streaming turn 2')
    expect(projected[3].pending).toBe(true)
  })

  it('R-P2-4: buildGroups handles NUL-delimited signatures even when message ids contain colons', () => {
    const sig = ['0\u0000branch:123:user\u0000user', '1\u0000branch:123:asst\u0000assistant'].join('\n')

    expect(buildGroups(sig)).toEqual([{ id: 'branch:123:user', indices: [0, 1], kind: 'turn', weight: 2 }])
  })

  it('appendLiveSessionProjection splices missing user-inflight-* BEFORE trailing live assistant rows and updates timestamped stream ids in place', () => {
    const baseWithLiveStream: ChatMessage[] = [
      msg('row-1-user', 'user', 'previous question'),
      msg('row-2-assistant', 'assistant', 'previous answer'),
      msg('assistant-stream-1700000000000-1', 'assistant', 'Working on it', { pending: true })
    ]

    const projected = appendLiveSessionProjection(baseWithLiveStream, {
      session_id: 'rt-1',
      inflight: {
        user: '[IMPORTANT: Background process proc_1 completed normally (exit code 0)]',
        assistant: 'Working on it — step 2',
        streaming: true
      }
    })

    expect(projected.map(m => ({ id: m.id, role: m.role, text: chatMessageText(m) }))).toEqual([
      { id: 'row-1-user', role: 'user', text: 'previous question' },
      { id: 'row-2-assistant', role: 'assistant', text: 'previous answer' },
      {
        id: 'user-inflight-rt-1',
        role: 'user',
        text: '[IMPORTANT: Background process proc_1 completed normally (exit code 0)]'
      },
      { id: 'assistant-stream-1700000000000-1', role: 'assistant', text: 'Working on it — step 2' }
    ])
  })

  it('appendLiveSessionProjection scopes stale-error dedupe to the owning turn rather than transcript-wide', () => {
    const base: ChatMessage[] = [
      msg('row-1-user', 'user', 'turn 1'),
      msg('row-2-assistant', 'assistant', '', { error: 'HTTP 429: rate limit exceeded' }),
      msg('row-3-user', 'user', 'turn 2'),
      msg('row-4-user', 'user', 'turn 3')
    ]

    const projected = appendLiveSessionProjection(base, {
      session_id: 'rt-1',
      inflight: {
        user: 'turn 2',
        error: 'HTTP 429: rate limit exceeded',
        streaming: false
      }
    })

    expect(projected.map(m => ({ id: m.id, error: m.error }))).toEqual([
      { id: 'row-1-user', error: undefined },
      { id: 'row-2-assistant', error: 'HTTP 429: rate limit exceeded' },
      { id: 'row-3-user', error: undefined },
      { id: 'assistant-stream-rt-1', error: 'HTTP 429: rate limit exceeded' },
      { id: 'row-4-user', error: undefined }
    ])
  })

  it('reconcileResumeMessages rejects mismatched rowId fallback and never lets old interim bubbles supersede a newer empty shell', () => {
    const previous: ChatMessage[] = [
      msg('user-1', 'user', 'turn 1', { rowId: 10 }),
      msg('assistant-stream-interim', 'assistant', '继续', {
        interim: true,
        pending: false,
        parts: [
          { type: 'tool-call', toolCallId: 'tc-old', toolName: 'terminal', args: {}, result: 'ok' },
          { type: 'text', text: '继续' }
        ]
      }),
      msg('assistant-stream-final', 'assistant', 'turn 1 done', { pending: false }),
      msg('user-2', 'user', 'turn 2', { rowId: 20 })
    ]

    // REST coalesced turn 1 into 1 bubble (rowId: 11), shifting assistant:1 to turn 2's empty inflight shell
    const next: ChatMessage[] = [
      msg('row-10-user', 'user', 'turn 1', { rowId: 10 }),
      msg('row-11-assistant', 'assistant', 'turn 1 done', { rowId: 11 }),
      msg('row-20-user', 'user', 'turn 2', { rowId: 20 }),
      msg('assistant-stream-rt2', 'assistant', '', { pending: true })
    ]

    const reconciled = reconcileResumeMessages(next, previous)

    expect(reconciled[3].id).toBe('assistant-stream-rt2')
    expect(chatMessageText(reconciled[3])).toBe('')
    expect(reconciled[3].parts).toEqual([])
  })

  it('preserveLocalPendingTurnMessages does not teleport a settled optimistic user or user-auto row across a completed assistant reply', () => {
    const previous: ChatMessage[] = [
      msg('user-auto-1', 'user', '[IMPORTANT: Background process p1]'),
      msg('assistant-stream-1', 'assistant', 'handled bg proc', { pending: false }),
      msg('user-1234', 'user', '继续'),
      msg('assistant-stream-2', 'assistant', 'all good', { pending: false })
    ]

    const next: ChatMessage[] = [
      msg('row-1-user', 'user', '[IMPORTANT: Background process p1]', { rowId: 1 }),
      msg('row-2-assistant', 'assistant', 'handled bg proc', { rowId: 2 }),
      msg('row-3-user', 'user', '继续', { rowId: 3 }),
      msg('row-4-assistant', 'assistant', 'all good', { rowId: 4 }),
      msg('row-5-user', 'user', '[IMPORTANT: Background process p2]', { rowId: 5 })
    ]

    const preserved = preserveLocalPendingTurnMessages(next, previous)

    expect(preserved.map(m => m.id)).toEqual(['row-1-user', 'row-2-assistant', 'row-3-user', 'row-4-assistant', 'row-5-user'])
  })
})
