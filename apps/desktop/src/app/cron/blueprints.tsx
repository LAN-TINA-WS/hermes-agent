import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import type { AutomationBlueprint, AutomationBlueprintField } from '@/hermes'
import { useI18n } from '@/i18n'
import { localizeCronOption, localizeCronSlot } from '@/i18n/catalogs'
import type { Locale } from '@/i18n/types'

// The blueprint catalog is shared with the dashboard, so its deliver slot
// defaults to "origin" (the chat/home-channel a dashboard or gateway job was
// created from). Desktop has no origin chat, so seed the deliver slot to the
// desktop's native target ("local" = This desktop) instead. The dialog then
// renders that slot with the shared DeliverSelect (backend-sourced targets), so
// the raw "origin" option never reaches the desktop UI.
const DELIVER_FIELD = 'deliver'
const DESKTOP_DELIVER_DEFAULT = 'local'

function isDeliverField(field: AutomationBlueprintField): boolean {
  return field.name === DELIVER_FIELD
}

// Initial form state for a blueprint = each field's default (or ''). Pure so the
// suite can assert the form seeds correctly without mounting React. The deliver
// slot is special-cased: an "origin" default (or empty) becomes "local" so a
// desktop-created job delivers to This desktop instead of nowhere.
export function initialBlueprintValues(blueprint: AutomationBlueprint, locale?: Locale): Record<string, string> {
  const out: Record<string, string> = {}

  for (const field of blueprint.fields) {
    const rawDefault = field.default ?? ''

    if (isDeliverField(field)) {
      out[field.name] = rawDefault === '' || rawDefault === 'origin' ? DESKTOP_DELIVER_DEFAULT : rawDefault
    } else if (rawDefault && field.type === 'text') {
      out[field.name] =
        localizeCronSlot(blueprint.key, field.name, { label: field.label, defaultValue: rawDefault }, locale)
          .defaultValue ?? rawDefault
    } else {
      out[field.name] = rawDefault
    }
  }

  return out
}

// A slot-level validation error from the backend arrives as "422: <message>"
// (or "<code>: <message>"); strip the leading numeric code for inline display.
export function cleanBlueprintFieldError(message: string): string {
  return message.replace(/^\d+:\s*/, '')
}

// Help text to show under a slot control. The backend deliver help is
// origin/dashboard-centric and even contradicts desktop semantics ("local =
// save only" vs. This desktop), and the DeliverSelect is self-explanatory —
// skip it for the deliver slot.
export function blueprintSlotHelp(
  field: AutomationBlueprintField,
  blueprintKey = '',
  locale?: Locale
): string | undefined {
  if (!field.help || field.type === 'text' || isDeliverField(field)) {
    return undefined
  }

  return localizeCronSlot(blueprintKey, field.name, { label: field.label, help: field.help }, locale).help
}

// Renders one blueprint slot's control (enum/weekdays → Select, time → time
// input, else text). The deliver slot is handled separately by the dialog's
// shared DeliverSelect, so it's not rendered here.
export function BlueprintSlotControl({
  blueprintKey = '',
  field,
  id,
  onChange,
  value
}: {
  blueprintKey?: string
  field: AutomationBlueprintField
  id: string
  onChange: (next: string) => void
  value: string
}) {
  const { locale } = useI18n()

  if (field.type === 'enum' || field.type === 'weekdays') {
    return (
      <Select onValueChange={onChange} value={value}>
        <SelectTrigger className="h-9 rounded-md" id={id}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {field.options.map(option => (
            <SelectItem key={option} value={option}>
              {localizeCronOption(field.name, option, locale)}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    )
  }

  if (field.type === 'time') {
    return <Input id={id} onChange={event => onChange(event.target.value)} type="time" value={value} />
  }

  const localized = localizeCronSlot(
    blueprintKey,
    field.name,
    { label: field.label, help: field.help || undefined },
    locale
  )

  return (
    <Input
      id={id}
      onChange={event => onChange(event.target.value)}
      placeholder={localized.help || localized.label}
      type="text"
      value={value}
    />
  )
}
