import { MessagePrimitive, useAuiState } from '@assistant-ui/react'
import { type FC } from 'react'

import { messageContentText } from '@/components/assistant-ui/thread/content'
import { Codicon } from '@/components/ui/codicon'
import { useI18n } from '@/i18n'
import { parseSystemModelSwitch } from '@/lib/chat-messages'
import { LinkifiedText } from '@/lib/external-link'
import { cn } from '@/lib/utils'

const SLASH_STATUS_RE = /^slash:(?<command>\/[^\n]+)\n(?<output>[\s\S]*)$/
const STEER_NOTE_RE = /^steer:(?<text>[\s\S]+)$/
const MODEL_SWITCH_TOKEN_RE = /^model_switch:(?<provider>[^|]*)\|(?<model>.+)$/

function formatShortModelLabel(model: string, provider?: string): string {
  const cleanModel = model.replace(/^[^/]+\//, '')
  const cleanProvider = provider?.trim()

  return cleanProvider ? `${cleanProvider} · ${cleanModel}` : cleanModel
}

export const SystemDividerPill: FC<{
  detail?: string
  icon?: 'arrow-swap' | 'circle-slash' | 'info'
  label: string
}> = ({ detail, icon = 'info', label }) => (
  <div className="system-divider-pill my-1.5 flex w-full items-center gap-3 select-none">
    <span aria-hidden className="h-px flex-1 bg-(--ui-stroke-tertiary)/70" />
    <span className="inline-flex max-w-[min(90%,34rem)] items-center gap-1.5 rounded-full border border-(--ui-stroke-tertiary)/85 bg-(--ui-bg-tertiary)/65 px-3 py-0.5 text-[0.72rem] leading-5 text-(--ui-text-secondary)">
      <Codicon className="shrink-0 opacity-75" name={icon} size="0.72rem" />
      <span className="shrink-0 font-medium">{label}</span>
      {detail && (
        <>
          <span className="opacity-45">·</span>
          <span className="truncate font-mono text-[0.6875rem] text-foreground/80">{detail}</span>
        </>
      )}
    </span>
    <span aria-hidden className="h-px flex-1 bg-(--ui-stroke-tertiary)/70" />
  </div>
)

export const SystemMessage: FC = () => {
  const { t } = useI18n()
  const text = useAuiState(s => messageContentText(s.message.content))

  if (!text) {
    return null
  }

  const steerNote = text.match(STEER_NOTE_RE)

  if (steerNote?.groups) {
    return (
      <MessagePrimitive.Root
        className="flex max-w-[min(86%,44rem)] items-center gap-1.5 self-center rounded-full border border-(--ui-stroke-tertiary)/70 bg-(--ui-bg-tertiary)/45 px-3 py-0.5 text-[0.72rem] leading-5 text-(--ui-text-secondary)"
        data-role="system"
        data-slot="aui_system-message-root"
      >
        <Codicon className="opacity-70" name="compass" size="0.75rem" />
        <span className="font-medium">{t.ui.systemMessage.steered}</span>
        <span className="opacity-40">·</span>
        <span className="whitespace-pre-wrap">{steerNote.groups.text.trim()}</span>
      </MessagePrimitive.Root>
    )
  }

  const slashStatus = text.match(SLASH_STATUS_RE)

  if (slashStatus?.groups) {
    const output = slashStatus.groups.output.trim()
    // Single-line status (e.g. "model → x") reads best centered inline; padded
    // multiline output (catalogs, usage tables) needs left-aligned, wider room
    // or the column alignment breaks.
    const multiline = output.includes('\n')

    return (
      <MessagePrimitive.Root
        className={cn(
          'w-[72%] max-w-[44rem] self-center rounded-xl border border-(--ui-stroke-tertiary)/70 bg-(--ui-bg-tertiary)/40 px-3 py-1.5 text-[0.75rem] leading-5 text-(--ui-text-secondary)',
          multiline ? 'text-left' : 'text-center'
        )}
        data-role="system"
        data-slot="aui_system-message-root"
      >
        <span className="font-mono font-medium opacity-80">{slashStatus.groups.command}</span>
        {multiline ? (
          <LinkifiedText className="mt-0.5 block whitespace-pre-wrap" explicitOnly pretty={false} text={output} />
        ) : (
          <>
            <span className="mx-1.5 opacity-40">·</span>
            <LinkifiedText className="whitespace-pre-wrap" explicitOnly pretty={false} text={output} />
          </>
        )}
      </MessagePrimitive.Root>
    )
  }

  const trimmedText = text.trim()
  const switchToken = trimmedText.match(MODEL_SWITCH_TOKEN_RE)

  if (switchToken?.groups) {
    return (
      <MessagePrimitive.Root className="w-full" data-role="system" data-slot="aui_system-message-root">
        <SystemDividerPill
          detail={formatShortModelLabel(switchToken.groups.model, switchToken.groups.provider)}
          icon="arrow-swap"
          label={t.ui.systemMessage.modelChanged}
        />
      </MessagePrimitive.Root>
    )
  }

  const rawModelSwitch = parseSystemModelSwitch(trimmedText)

  if (rawModelSwitch) {
    return (
      <MessagePrimitive.Root className="w-full" data-role="system" data-slot="aui_system-message-root">
        <SystemDividerPill
          detail={formatShortModelLabel(rawModelSwitch.model, rawModelSwitch.provider)}
          icon="arrow-swap"
          label={t.ui.systemMessage.modelChanged}
        />
      </MessagePrimitive.Root>
    )
  }

  if (trimmedText === 'Interrupted by user.') {
    return (
      <MessagePrimitive.Root className="w-full" data-role="system" data-slot="aui_system-message-root">
        <SystemDividerPill icon="circle-slash" label={t.ui.systemMessage.interruptedByUser} />
      </MessagePrimitive.Root>
    )
  }

  if (trimmedText === 'model changed') {
    return (
      <MessagePrimitive.Root className="w-full" data-role="system" data-slot="aui_system-message-root">
        <SystemDividerPill icon="arrow-swap" label={t.ui.systemMessage.modelChanged} />
      </MessagePrimitive.Root>
    )
  }

  const multiline = trimmedText.includes('\n')

  return (
    <MessagePrimitive.Root
      className={cn(
        'w-[72%] max-w-[44rem] self-center px-2 py-0.5 text-[0.72rem] leading-5 text-(--ui-text-tertiary)',
        multiline ? 'text-left' : 'text-center'
      )}
      data-role="system"
      data-slot="aui_system-message-root"
    >
      <LinkifiedText className="whitespace-pre-wrap" explicitOnly pretty={false} text={text} />
    </MessagePrimitive.Root>
  )
}
