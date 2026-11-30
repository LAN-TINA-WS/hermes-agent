import type * as React from 'react'

import { cn } from '@/lib/utils'

interface SidebarPanelLabelProps extends React.ComponentProps<'span'> {
  dotClassName?: string
}

export function SidebarPanelLabel({ children, className, dotClassName, ...props }: SidebarPanelLabelProps) {
  return (
    <span
      className={cn(
        'flex min-w-0 items-center gap-1.5 pl-2 text-[0.6875rem] font-semibold tracking-[0.05em] text-(--ui-accent-ink)',
        className
      )}
      {...props}
    >
      <span
        aria-hidden="true"
        className={cn('inline-block size-1.5 shrink-0 rounded-full bg-current opacity-65', dotClassName)}
      />
      <span className="min-w-0 truncate leading-none">{children}</span>
    </span>
  )
}
