import { Children, type CSSProperties, isValidElement, type ReactNode } from 'react'

/**
 * A one-line window over a growing list of rows.
 *
 * Each new row slides the one before it up and out, so activity that would
 * otherwise grow down the page reads as a single line ticking over in place.
 * Rows are clipped to a uniform line box so the reel's offset stays exact
 * whatever a row happens to contain.
 *
 * Shared by the tool run (its calls) and a delegation card (each subagent's
 * relayed stream), which are the same thing seen from two sides.
 */
export function ToolRunTicker({ children }: { children: ReactNode }) {
  const rows = Children.toArray(children)
  // Only the newest row (and the outgoing row sliding out during the 240ms
  // transition) are ever visible in the one-line ticker viewport. Mounting a
  // single spacer for all earlier rows avoids mounting 20-50+ hidden ToolEntry
  // trees while preserving the exact CSS reel translateY slide animation.
  const visibleStart = Math.max(0, rows.length - 2)
  const visibleRows = visibleStart > 0 ? rows.slice(visibleStart) : rows

  return (
    <div className="tool-ticker" data-tool-ticker="">
      <div className="tool-ticker__reel" style={{ '--tool-ticker-index': Math.max(0, rows.length - 1) } as CSSProperties}>
        {visibleStart > 0 && (
          <div
            aria-hidden
            style={{
              height: `calc(${visibleStart} * var(--tool-ticker-row-height, calc(var(--conversation-line-height) + 0.25rem)))`
            }}
          />
        )}
        {visibleRows.map((row, offset) => {
          const index = visibleStart + offset

          return (
            <div className="tool-ticker__row" key={isValidElement(row) ? (row.key ?? index) : index}>
              {row}
            </div>
          )
        })}
      </div>
    </div>
  )
}
