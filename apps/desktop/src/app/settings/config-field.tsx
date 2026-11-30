import { type ReactNode, useEffect, useState } from 'react'

import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'
import { useI18n } from '@/i18n'
import { prettyName } from '@/lib/text'
import { cn } from '@/lib/utils'
import type { ConfigFieldSchema } from '@/types/hermes'

import { ComboboxInput } from './combobox-input'
import { CONTROL_TEXT, EMPTY_SELECT_VALUE, FIELD_DESCRIPTIONS, FIELD_LABELS, FREE_INPUT_KEYS } from './constants'
import { FallbackModelsField } from './fallback-models-field'
import { fieldCopyForSchemaKey } from './field-copy'
import { ListRow } from './primitives'
import { SearchableSelect } from './searchable-select'

const SIMPLE_ENUM_WORD_RE = /^[a-z]+(?:_[a-z]+)*$/

function formatSelectOptionLabel(
  option: string,
  optionLabels: Record<string, string> | undefined,
  localizedOptionLabels: Record<string, string> | undefined
): string {
  const custom = optionLabels?.[option]

  if (custom) {
    return custom
  }

  const localized = localizedOptionLabels?.[option]

  if (localized) {
    return localized
  }

  // Only humanize plain lowercase snake_case enum tokens; keep technical model
  // IDs, voice IDs, and acronyms (e.g. gpt-4o-mini-tts, whisper-1, scribe_v2,
  // en-US-AriaNeural) verbatim instead of mangling them through prettyName().
  return SIMPLE_ENUM_WORD_RE.test(option) ? prettyName(option) : option
}

function NumberConfigControl({
  value,
  placeholder,
  onChange
}: {
  value: unknown
  placeholder: string
  onChange: (value: number) => void
}) {
  const external = value === undefined || value === null ? '' : String(value)
  const [draft, setDraft] = useState(external)
  const [focused, setFocused] = useState(false)

  useEffect(() => {
    if (!focused) {
      setDraft(external)
    }
  }, [external, focused])

  return (
    <Input
      className={CONTROL_TEXT}
      onBlur={() => {
        setFocused(false)
        const trimmed = draft.trim()

        if (trimmed === '') {
          onChange(0)
          setDraft('0')

          return
        }

        const parsed = Number(trimmed)

        if (!Number.isNaN(parsed)) {
          onChange(parsed)
          setDraft(String(parsed))
        } else {
          setDraft(external)
        }
      }}
      onChange={e => {
        const raw = e.target.value
        setDraft(raw)

        if (raw.trim() === '') {
          return
        }

        const n = Number(raw)

        if (!Number.isNaN(n)) {
          onChange(n)
        }
      }}
      onFocus={() => setFocused(true)}
      onKeyDown={e => {
        if (e.key === 'Enter') {
          e.currentTarget.blur()
        }
      }}
      placeholder={placeholder}
      type="number"
      value={draft}
    />
  )
}

function ListConfigControl({
  value,
  placeholder,
  onChange
}: {
  value: unknown
  placeholder: string
  onChange: (value: string[]) => void
}) {
  const external = Array.isArray(value) ? value.join(', ') : String(value ?? '')
  const [draft, setDraft] = useState(external)
  const [focused, setFocused] = useState(false)

  useEffect(() => {
    if (!focused) {
      setDraft(external)
    }
  }, [external, focused])

  const parseItems = (raw: string) =>
    raw
      .split(',')
      .map(s => s.trim())
      .filter(Boolean)

  return (
    <Input
      className={CONTROL_TEXT}
      onBlur={() => {
        setFocused(false)
        const items = parseItems(draft)
        setDraft(items.join(', '))
        onChange(items)
      }}
      onChange={e => {
        const raw = e.target.value
        setDraft(raw)
        onChange(parseItems(raw))
      }}
      onFocus={() => setFocused(true)}
      placeholder={placeholder}
      value={draft}
    />
  )
}

function JsonObjectConfigControl({
  value,
  placeholder,
  invalidJsonMessage,
  onChange
}: {
  value: unknown
  placeholder: string
  invalidJsonMessage: string
  onChange: (value: unknown) => void
}) {
  const external = JSON.stringify(value, null, 2)
  const [draft, setDraft] = useState(external)
  const [focused, setFocused] = useState(false)
  const [parseError, setParseError] = useState<string | null>(null)

  useEffect(() => {
    if (!focused) {
      setDraft(external)
      setParseError(null)
    }
  }, [external, focused])

  return (
    <div className="grid gap-1">
      <Textarea
        aria-invalid={Boolean(parseError)}
        className={cn(
          'min-h-28 resize-y bg-background font-mono',
          parseError && 'border-destructive focus-visible:ring-destructive',
          CONTROL_TEXT
        )}
        onBlur={() => {
          setFocused(false)

          try {
            const parsed: unknown = JSON.parse(draft)
            setParseError(null)
            setDraft(JSON.stringify(parsed, null, 2))
            onChange(parsed)
          } catch {
            setParseError(invalidJsonMessage)
          }
        }}
        onChange={e => {
          const raw = e.target.value
          setDraft(raw)

          try {
            const parsed: unknown = JSON.parse(raw)
            setParseError(null)
            onChange(parsed)
          } catch {
            setParseError(invalidJsonMessage)
          }
        }}
        onFocus={() => setFocused(true)}
        placeholder={placeholder}
        spellCheck={false}
        value={draft}
      />
      {parseError ? <p className="text-[11px] text-destructive">{parseError}</p> : null}
    </div>
  )
}

/**
 * One generic config row: label + description resolved from the i18n field
 * copy (falling back to the schema description), and a control picked from the
 * field schema — Switch for booleans, Select for enums, free-input combobox
 * (Input + datalist) for FREE_INPUT_KEYS voice/model names, and Input/Textarea
 * for the rest. Shared by the Settings config sections and the Capabilities
 * TTS provider panel so both surfaces render identical fields.
 */
export function ConfigField({
  schemaKey,
  schema,
  value,
  enumOptions,
  optionLabels,
  onChange,
  descriptionExtra
}: {
  schemaKey: string
  schema: ConfigFieldSchema
  value: unknown
  enumOptions?: string[]
  optionLabels?: Record<string, string>
  onChange: (value: unknown) => void
  descriptionExtra?: ReactNode
}) {
  const { t } = useI18n()
  const c = t.settings.config

  const label =
    fieldCopyForSchemaKey(t.settings.fieldLabels, schemaKey) ??
    fieldCopyForSchemaKey(FIELD_LABELS, schemaKey) ??
    prettyName(schemaKey.split('.').pop() ?? schemaKey)

  const normalize = (v: string) => v.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '')

  const explicitDescription = fieldCopyForSchemaKey(t.settings.fieldDescriptions, schemaKey)?.trim()

  const fallbackDescription = (
    fieldCopyForSchemaKey(FIELD_DESCRIPTIONS, schemaKey) ??
    schema.description ??
    ''
  ).trim()

  const normalizedFallback = normalize(fallbackDescription)

  const description = explicitDescription
    ? explicitDescription
    : fallbackDescription &&
        normalizedFallback !== normalize(label) &&
        normalizedFallback !== normalize(schemaKey)
      ? fallbackDescription
      : undefined

  const descriptionNode: ReactNode = descriptionExtra ? (
    <span className="inline-flex flex-wrap items-center gap-x-3 gap-y-1">
      {description}
      {descriptionExtra}
    </span>
  ) : (
    description
  )

  const row = (action: ReactNode, wide = false) => (
    <ListRow action={action} description={descriptionNode} title={label} wide={wide} />
  )

  // `fallback_providers` is a list of {provider, model} objects; the generic
  // `list` branch below would stringify them to "[object Object]". Render the
  // dedicated structured editor instead.
  if (schemaKey === 'fallback_providers') {
    return row(<FallbackModelsField onChange={onChange} value={value} />, true)
  }

  if (schema.type === 'boolean') {
    return row(
      <div className="flex items-center justify-end">
        <Switch checked={Boolean(value)} onCheckedChange={onChange} />
      </div>
    )
  }

  const selectOptions = enumOptions ?? (schema.type === 'select' ? (schema.options ?? []).map(String) : undefined)
  const localizedOptionLabels = t.settings.fieldOptionLabels[schemaKey]

  // Large closed-world lists (e.g. ~590 IANA timezones) get a searchable
  // Popover + cmdk combobox instead of a closed Select dropdown.  The schema
  // opt-in via `searchable: true` keeps this deterministic — no field
  // accidentally triggers based on dynamic option count.
  if (selectOptions && schema.searchable) {
    return row(
      <SearchableSelect
        clearLabel={schema.clearable ? c.systemDefault : undefined}
        emptyMessage={c.noResults}
        onChange={next => onChange(next)}
        options={selectOptions.filter(o => o !== '')}
        placeholder={c.searchPlaceholder}
        value={String(value ?? '')}
      />
    )
  }

  // Voice/model name fields are open-world (custom voice IDs, cloned voices,
  // brand-new model names) — render a free-input combobox where the known
  // options are dropdown suggestions instead of a closed Select gate. The old
  // native <datalist> filtered by the current value, so a field already set
  // to a valid option showed only that single suggestion.
  if (selectOptions && FREE_INPUT_KEYS.has(schemaKey)) {
    return row(
      <ComboboxInput
        className={CONTROL_TEXT}
        onChange={onChange}
        optionLabels={optionLabels ?? localizedOptionLabels}
        options={selectOptions.filter(o => o !== '')}
        placeholder={c.notSet}
        value={String(value ?? '')}
      />
    )
  }

  if (selectOptions) {
    return row(
      <Select
        onValueChange={next => onChange(next === EMPTY_SELECT_VALUE ? '' : next)}
        value={String(value ?? '') || EMPTY_SELECT_VALUE}
      >
        <SelectTrigger className={CONTROL_TEXT}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {selectOptions.map(option => (
            <SelectItem key={option || EMPTY_SELECT_VALUE} value={option || EMPTY_SELECT_VALUE}>
              {option
                ? formatSelectOptionLabel(option, optionLabels, localizedOptionLabels)
                : schemaKey === 'display.personality'
                  ? c.none
                  : schemaKey === 'memory.provider'
                    ? c.builtinOnly
                    : c.noneParen}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    )
  }

  if (schema.type === 'number') {
    return row(<NumberConfigControl key={schemaKey} onChange={onChange} placeholder={c.notSet} value={value} />)
  }

  if (schema.type === 'list') {
    return row(<ListConfigControl key={schemaKey} onChange={onChange} placeholder={c.commaSeparated} value={value} />)
  }

  if (typeof value === 'object' && value !== null) {
    return row(
      <JsonObjectConfigControl
        invalidJsonMessage={c.invalidJson}
        key={schemaKey}
        onChange={onChange}
        placeholder={c.notSet}
        value={value}
      />,
      true
    )
  }

  const isLong = schema.type === 'text' || String(value ?? '').length > 100

  return row(
    isLong ? (
      <Textarea
        className={cn('min-h-24 resize-y bg-background', CONTROL_TEXT)}
        onChange={e => onChange(e.target.value)}
        placeholder={c.notSet}
        value={String(value ?? '')}
      />
    ) : (
      <Input
        className={CONTROL_TEXT}
        onChange={e => onChange(e.target.value)}
        placeholder={c.notSet}
        value={String(value ?? '')}
      />
    ),
    isLong
  )
}
