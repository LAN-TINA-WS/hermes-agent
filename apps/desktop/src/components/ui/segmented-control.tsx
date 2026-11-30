import { motion } from 'motion/react'
import { useId } from 'react'

import type { IconComponent } from '@/lib/icons'
import { getMotionScale, MOTION_SPRING_SNAPPY } from '@/lib/motion'
import { cn } from '@/lib/utils'

export interface SegmentedControlOption<T extends string> {
  id: T
  label: string
  icon?: IconComponent
}

interface SegmentedControlProps<T extends string> {
  options: readonly SegmentedControlOption<T>[]
  value: T
  onChange: (id: T) => void
  className?: string
  /** Dims the whole track and blocks selection (e.g. gated behind a prerequisite). */
  disabled?: boolean
}

/**
 * Grouped one-row toggle used for small mutually-exclusive choices
 * (color mode, tool-call display, usage period, etc.). Flat by design —
 * no per-option borders, just a tinted track with a raised active pill.
 */
export function SegmentedControl<T extends string>({
  className,
  disabled = false,
  onChange,
  options,
  value
}: SegmentedControlProps<T>) {
  const pillId = useId()
  const animatePill = getMotionScale() > 0

  return (
    <div
      className={cn(
        'inline-grid w-fit auto-cols-fr grid-flow-col gap-0.5 rounded-md bg-(--ui-bg-tertiary) p-0.5',
        disabled && 'opacity-50',
        className
      )}
      data-native-motion={animatePill ? 'segmented' : undefined}
    >
      {options.map(({ id, label, icon: Icon }) => {
        const active = value === id

        return (
          <button
            aria-pressed={active}
            className={cn(
              'relative flex items-center justify-center gap-1 rounded-sm px-2.5 py-0.5 text-[0.6875rem] font-medium transition-colors disabled:cursor-default',
              active
                ? animatePill
                  ? 'text-foreground'
                  : 'bg-background text-foreground shadow-sm'
                : 'text-muted-foreground hover:text-foreground'
            )}
            disabled={disabled}
            key={id}
            onClick={() => onChange(id)}
            type="button"
          >
            {active && animatePill && (
              <motion.span
                aria-hidden="true"
                className="pointer-events-none absolute inset-0 rounded-sm bg-background shadow-sm"
                data-slot="segmented-pill"
                layoutId={pillId}
                transition={MOTION_SPRING_SNAPPY}
              />
            )}
            <span className="relative z-10 flex items-center justify-center gap-1">
              {Icon && <Icon className="size-3" />}
              {label}
            </span>
          </button>
        )
      })}
    </div>
  )
}
