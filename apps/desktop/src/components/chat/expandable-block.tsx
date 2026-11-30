'use client'

import { type CSSProperties, type ReactNode, useCallback, useRef, useState } from 'react'

import { Tip } from '@/components/ui/tooltip'
import { useResizeObserver } from '@/hooks/use-resize-observer'
import { useI18n } from '@/i18n'
import { ChevronDown } from '@/lib/icons'
import { cn } from '@/lib/utils'

interface ExpandableBlockProps {
  children: ReactNode
  className?: string
}

const COLLAPSED_MASK_STYLE: CSSProperties = {
  WebkitMaskImage: 'linear-gradient(to bottom, #000 0%, #000 calc(100% - 2rem), transparent 100%)',
  maskImage: 'linear-gradient(to bottom, #000 0%, #000 calc(100% - 2rem), transparent 100%)'
}

export function ExpandableBlock({ children, className }: ExpandableBlockProps) {
  const { t } = useI18n()
  const innerRef = useRef<HTMLDivElement>(null)
  const contentRef = useRef<HTMLDivElement>(null)
  const [expanded, setExpanded] = useState(false)
  const [overflowing, setOverflowing] = useState(false)

  // Measure inside ResizeObserver timing only (layout is clean there). A
  // synchronous mount-time scrollHeight read forces a reflow per instance,
  // and a tool-heavy transcript mounts dozens of these on a session switch.
  // Observe the unclamped inner content wrapper so streaming/async-hydrated
  // growth still fires after the outer scroller hits `max-h-[7.5rem]`.
  const measure = useCallback(() => {
    const el = innerRef.current

    if (el) {
      setOverflowing(el.scrollHeight > el.clientHeight + 1)
    }
  }, [])

  useResizeObserver(measure, contentRef)

  const toggleLabel = expanded ? t.common.collapse : t.common.expand

  return (
    <div className="relative">
      <div
        className={cn(
          // `scrollbar-overlay` keeps a slim transparent-at-rest track so code
          // blocks don't draw a permanent gutter or fall back to chunky OS bars.
          'hermes-expandable-body scrollbar-overlay overflow-y-auto overflow-x-auto',
          expanded ? 'max-h-[60dvh]' : 'max-h-[22rem]',
          className
        )}
        ref={innerRef}
      >
        <div ref={contentRef} style={overflowing && !expanded ? COLLAPSED_MASK_STYLE : undefined}>
          {children}
        </div>
      </div>
      {overflowing && (
        // The overflow fade lives on the inner content wrapper's CSS mask so it
        // works over any surface without fading out the horizontal scrollbar.
        // Keep this overlay bar transparent and `pointer-events-none`, pinning
        // only the compact toggle button to the right edge clear of horizontal
        // scrolling and text selection on the bottom line.
        <div className="pointer-events-none absolute inset-x-0 bottom-0 flex h-7 justify-end">
          <Tip label={toggleLabel}>
            <button
              aria-expanded={expanded}
              aria-label={toggleLabel}
              className={cn(
                'pointer-events-auto flex h-7 w-9 cursor-pointer items-end justify-center pb-1 text-muted-foreground/70 transition-colors hover:text-foreground',
                expanded && 'mr-1 mb-0.5 h-6 items-center rounded-md bg-(--ui-bg-editor)/85 pb-0 backdrop-blur-xs'
              )}
              onClick={() => setExpanded(v => !v)}
              type="button"
            >
              <ChevronDown
                className={cn('size-3.5 transition-transform duration-200 ease-out', expanded && 'rotate-180')}
              />
            </button>
          </Tip>
        </div>
      )}
    </div>
  )
}
