import { useEffect, useLayoutEffect, useRef, useState } from 'react'

import { ArchiveSkillConfirmDialog, fireOptimistic } from '@/app/learning/archive-skill-confirm-dialog'
import { CodeEditor } from '@/components/chat/code-editor'
import { Button } from '@/components/ui/button'
import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { deleteLearningNode, editLearningNode, getLearningNode } from '@/hermes'
import { useI18n } from '@/i18n'
import { ESCAPE_PRIORITY, isTopEscapeLayer, pushEscapeLayer } from '@/lib/escape-layers'
import { notifyError } from '@/store/notifications'
import { evictStarmapNode, loadStarmapGraph } from '@/store/starmap'

import { useOnProfileSwitch } from '../hooks/use-on-profile-switch'

export interface NodeMenuTarget {
  id: string
  kind: 'memory' | 'skill'
  label: string
  x: number
  y: number
}

interface NodeContextMenuProps {
  onClose: () => void
  onNodeRemoved: () => void
  target: NodeMenuTarget | null
}

interface EditState {
  content: string
  id: string
  kind: 'memory' | 'skill'
  label: string
}

const MENU_EDGE_MARGIN = 8
const MENU_FALLBACK_WIDTH = 168
const MENU_FALLBACK_HEIGHT = 96
const CONTEXT_MENU_ESCAPE_PRIORITY = ESCAPE_PRIORITY.overlay + 5

function clampMenuPosition(x: number, y: number, width: number, height: number): { left: number; top: number } {
  if (typeof window === 'undefined') {
    return { left: x, top: y }
  }

  const maxLeft = Math.max(MENU_EDGE_MARGIN, window.innerWidth - width - MENU_EDGE_MARGIN)
  const maxTop = Math.max(MENU_EDGE_MARGIN, window.innerHeight - height - MENU_EDGE_MARGIN)

  return {
    left: Math.max(MENU_EDGE_MARGIN, Math.min(x, maxLeft)),
    top: Math.max(MENU_EDGE_MARGIN, Math.min(y, maxTop))
  }
}

/** Right-click actions for a star-map node: edit (modal) or delete (confirm). */
export function NodeContextMenu({ onClose, onNodeRemoved, target }: NodeContextMenuProps) {
  const { t } = useI18n()
  const sm = t.starmap
  const [editing, setEditing] = useState<EditState | null>(null)
  const [deleting, setDeleting] = useState<Omit<NodeMenuTarget, 'x' | 'y'> | null>(null)
  const [loading, setLoading] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<null | string>(null)
  const menuRef = useRef<HTMLDivElement | null>(null)
  const [menuPos, setMenuPos] = useState<{ left: number; top: number } | null>(null)

  // Bumped on profile switch so an in-flight openEdit fetch from profile A can't
  // reopen the editor with A's node content after switching to B.
  const editEpoch = useRef(0)

  // A profile switch swaps the backend under an open edit/delete dialog — its
  // node id belongs to the previous profile, so a Save/Delete after the switch
  // would hit the newly active profile. Close everything on switch.
  useOnProfileSwitch(() => {
    editEpoch.current += 1
    setEditing(null)
    setDeleting(null)
    setError(null)
  })

  const noun = target?.kind === 'memory' ? sm.memoryNoun : sm.skill

  const openEdit = async () => {
    if (!target) {
      return
    }

    const captured = { id: target.id, kind: target.kind, label: target.label }
    const epoch = editEpoch.current
    setLoading(true)
    setError(null)

    try {
      const detail = await getLearningNode(captured.id)

      if (editEpoch.current !== epoch) {
        return
      }

      setEditing({ content: detail.content, id: captured.id, kind: captured.kind, label: captured.label })
      onClose()
    } catch (e) {
      if (editEpoch.current === epoch) {
        notifyError(e, captured.label)
      }
    } finally {
      if (editEpoch.current === epoch) {
        setLoading(false)
      }
    }
  }

  const save = async () => {
    if (!editing) {
      return
    }

    setSaving(true)
    setError(null)

    try {
      const res = await editLearningNode(editing.id, editing.content)

      if (!res.ok) {
        throw new Error(res.message)
      }

      setEditing(null)
      void loadStarmapGraph(true)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setSaving(false)
    }
  }

  const menuOpen = Boolean(target && !editing && !deleting)

  // Clamp the fixed menu within viewport bounds after measuring its real box.
  useLayoutEffect(() => {
    if (!menuOpen || !target) {
      setMenuPos(null)

      return
    }

    const rect = menuRef.current?.getBoundingClientRect()
    const width = rect?.width || MENU_FALLBACK_WIDTH
    const height = rect?.height || MENU_FALLBACK_HEIGHT

    setMenuPos(clampMenuPosition(target.x, target.y, width, height))
  }, [menuOpen, target])

  // Escape dismisses the context menu instead of leaking to OverlayView underneath.
  useEffect(() => {
    if (!menuOpen) {
      return
    }

    const unregister = pushEscapeLayer(CONTEXT_MENU_ESCAPE_PRIORITY)

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || event.keyCode === 229) {
        return
      }

      if (!isTopEscapeLayer(CONTEXT_MENU_ESCAPE_PRIORITY)) {
        return
      }

      event.preventDefault()
      event.stopPropagation()
      onClose()
    }

    window.addEventListener('keydown', onKeyDown)

    return () => {
      window.removeEventListener('keydown', onKeyDown)
      unregister()
    }
  }, [menuOpen, onClose])

  const initialPos = target ? clampMenuPosition(target.x, target.y, MENU_FALLBACK_WIDTH, MENU_FALLBACK_HEIGHT) : null
  const renderedPos = menuPos ?? initialPos

  return (
    <>
      {menuOpen && target ? (
        <>
          <div
            className="fixed inset-0 z-(--z-modal-popover)"
            onClick={onClose}
            onContextMenu={e => e.preventDefault()}
          />
          {/* Styled to DropdownMenuContent/Item scale (rounded-lg card, p-1,
              text-xs rows) — the hand-rolled fixed positioning stays because
              the target is a canvas point, not a DOM anchor. */}
          <div
            className="fixed z-(--z-modal-popover) min-w-36 rounded-lg border border-(--ui-stroke-secondary) bg-[color-mix(in_srgb,var(--ui-bg-elevated)_96%,transparent)] p-1 shadow-md backdrop-blur-md"
            data-slot="context-menu-content"
            ref={menuRef}
            role="menu"
            style={renderedPos ? { left: renderedPos.left, top: renderedPos.top } : undefined}
          >
            <div className="truncate px-2 py-1 text-[0.68rem] text-muted-foreground">{target.label}</div>
            <button
              className="block w-full cursor-pointer rounded-md px-2 py-1 text-left text-xs hover:bg-(--ui-control-active-background) hover:text-foreground disabled:opacity-50"
              disabled={loading}
              onClick={() => void openEdit()}
              role="menuitem"
              type="button"
            >
              {sm.editItem(noun)}
            </button>
            <button
              className="block w-full cursor-pointer rounded-md px-2 py-1 text-left text-xs text-destructive hover:bg-destructive/10"
              onClick={() => {
                setDeleting({ id: target.id, kind: target.kind, label: target.label })
                onClose()
              }}
              role="menuitem"
              type="button"
            >
              {target.kind === 'skill' ? sm.archiveSkill : sm.deleteMemory}
            </button>
          </div>
        </>
      ) : null}

      <Dialog onOpenChange={value => !value && !saving && setEditing(null)} open={Boolean(editing)}>
        <DialogContent className="max-w-2xl">
          <DialogHeader>
            <DialogTitle>{sm.editDialogTitle(editing?.label ?? '')}</DialogTitle>
          </DialogHeader>
          <div className="h-80">
            {editing && (
              <CodeEditor
                filePath={editing.kind === 'skill' ? 'SKILL.md' : 'memory.md'}
                framed
                initialValue={editing.content}
                key={editing.id}
                onCancel={() => !saving && setEditing(null)}
                onChange={content => setEditing(prev => (prev ? { ...prev, content } : prev))}
                onSave={() => void save()}
              />
            )}
          </div>
          {error ? <p className="text-xs text-destructive">{error}</p> : null}
          <DialogFooter>
            <Button disabled={saving} onClick={() => setEditing(null)} type="button" variant="ghost">
              {sm.cancel}
            </Button>
            <Button disabled={saving} onClick={() => void save()}>
              {saving ? sm.saving : sm.save}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {deleting?.kind === 'skill' ? (
        <ArchiveSkillConfirmDialog
          onApply={() => {
            onNodeRemoved()

            return evictStarmapNode(deleting.id)
          }}
          onClose={() => setDeleting(null)}
          onFailure={(err, name) => notifyError(err, name)}
          open
          skillId={deleting.id}
          skillName={deleting.label}
        />
      ) : (
        <ConfirmDialog
          cancelLabel={sm.cancel}
          confirmLabel={sm.deleteConfirm}
          description={sm.deleteMemoryDesc}
          destructive
          dismissOnConfirm
          onClose={() => setDeleting(null)}
          onConfirm={() => {
            if (!deleting) {
              return
            }

            const { id, label } = deleting
            const rollback = evictStarmapNode(id)
            onNodeRemoved()

            fireOptimistic(
              deleteLearningNode(id).then(res => {
                if (!res.ok) {
                  throw new Error(res.message)
                }
              }),
              rollback,
              err => notifyError(err, label)
            )
          }}
          open={Boolean(deleting)}
          title={sm.deleteDialogTitle(deleting?.label ?? '')}
        />
      )}
    </>
  )
}
