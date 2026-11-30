import { Button } from '@/components/ui/button'
import { useI18n } from '@/i18n'

interface EmptyHintProps {
  onExample: (prompt: string) => void
}

// Creative seed prompts — specifics make better pets (petdex's own advice).
// Short chips that wrap into a tight, centered cluster (capped width → 2 rows).
export function EmptyHint({ onExample }: EmptyHintProps) {
  const { t } = useI18n()
  const { examples, promptPrefix } = t.pet.emptyHint

  return (
    <div className="flex max-w-[300px] flex-wrap place-content-center place-items-center gap-2">
      {examples.map(example => (
        <Button
          className="h-auto w-fit rounded-full font-normal"
          key={example}
          onClick={() => onExample(promptPrefix(example))}
          size="xs"
          variant="outline"
        >
          {example}
        </Button>
      ))}
    </div>
  )
}
