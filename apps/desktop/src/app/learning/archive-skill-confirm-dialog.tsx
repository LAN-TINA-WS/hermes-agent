import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import { deleteLearningNode, type ProfileScope } from '@/hermes'
import { type Translations, useI18n } from '@/i18n'
import { getRuntimeI18nLocale } from '@/i18n/runtime'
import { notify } from '@/store/notifications'

export const ARCHIVE_SKILL_DESCRIPTION = 'The skill is archived and can be restored with `hermes curator restore`.'

export function notifySkillArchived(t: Translations): void {
  notify({ kind: 'success', message: t.skills.skillArchivedMessage, title: t.skills.skillArchivedTitle })
}

export async function archiveLearningSkill(id: string, profile?: ProfileScope): Promise<void> {
  const res = await deleteLearningNode(id, profile)

  if (!res.ok) {
    const locale = getRuntimeI18nLocale()
    const fallback = locale === 'zh' ? '归档失败' : locale === 'zh-hant' ? '封存失敗' : 'Archive failed'

    throw new Error(res.message || fallback)
  }
}

/** Fire-and-forget a mutation whose UI already applied optimistically; a failure just rolls it back + reports. */
export function fireOptimistic(action: Promise<void>, rollback: () => void, onFailure: (err: unknown) => void): void {
  void action.catch(err => {
    rollback()
    onFailure(err)
  })
}

interface ArchiveSkillConfirmDialogProps {
  /** Apply optimistic UI updates; return rollback if the background archive fails. */
  onApply: () => () => void
  onClose: () => void
  onFailure?: (err: unknown, skillName: string) => void
  onSuccess?: () => void
  open: boolean
  /** Capabilities profile-scope override — archive against THIS profile's
   *  backend; undefined/null keeps the app-wide active profile. */
  profile?: ProfileScope
  skillId: string
  skillName: string
}

/** Shared archive confirm for learned skills (capabilities page + memory graph). */
export function ArchiveSkillConfirmDialog({
  onApply,
  onClose,
  onFailure,
  onSuccess,
  open,
  profile,
  skillId,
  skillName
}: ArchiveSkillConfirmDialogProps) {
  const { locale, t } = useI18n()
  const confirmLabel = locale === 'zh' ? '归档' : locale === 'zh-hant' ? '封存' : 'Archive'
  const description =
    locale === 'zh'
      ? '该技能将被归档，可使用 `hermes curator restore` 恢复。'
      : locale === 'zh-hant'
        ? '此技能將被封存，可使用 `hermes curator restore` 還原。'
        : ARCHIVE_SKILL_DESCRIPTION
  const title =
    locale === 'zh' ? `归档 ${skillName}？` : locale === 'zh-hant' ? `封存 ${skillName}？` : `Archive ${skillName}?`

  return (
    <ConfirmDialog
      confirmLabel={confirmLabel}
      description={description}
      destructive
      dismissOnConfirm
      onClose={onClose}
      onConfirm={() => {
        const rollback = onApply()

        fireOptimistic(
          archiveLearningSkill(skillId, profile).then(() => {
            notifySkillArchived(t)
            onSuccess?.()
          }),
          rollback,
          err => onFailure?.(err, skillName)
        )
      }}
      open={open}
      title={title}
    />
  )
}
