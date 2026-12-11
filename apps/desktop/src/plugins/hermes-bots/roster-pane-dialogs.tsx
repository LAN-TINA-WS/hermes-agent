import { ConfirmDialog, host } from '@hermes/plugin-sdk'
import type { useI18n } from '@hermes/plugin-sdk'

import { getRuntimeI18nLocale } from '@/i18n/runtime'

import { CreateAgentDialog, CreateGroupChatDialog, GroupDialog } from './create-dialog'
import type { useRoster } from './data'
import { EditProfileDialog } from './edit-profile-dialog'
import { disbandGroupChat, openGroupChat } from './group-chat-view'
import type { useBots } from './i18n'
import { deleteBot } from './profile-ops'
import type { GroupMember, RosterRow } from './types'
import { createBotSection, moveGroupChatsToSection, renameBotSection, type SectionDialogState } from './user-sections'
import { SectionNameDialog } from './user-sections-ui'

interface renderRosterDialogsProps {
  b: ReturnType<typeof useBots>
  t: ReturnType<typeof useI18n>['t']
  createOpen: boolean
  setCreateOpen: (value: boolean) => void
  groupCreateOpen: boolean
  setGroupCreateOpen: (value: boolean) => void
  editing: RosterRow | null
  setEditing: (value: RosterRow | null) => void
  deleting: (RosterRow & { path?: string }) | null
  setDeleting: (value: (RosterRow & { path?: string }) | null) => void
  deletingGroup: { members: GroupMember[]; name: string } | null
  setDeletingGroup: (value: { members: GroupMember[]; name: string } | null) => void
  grouping: RosterRow | null
  setGrouping: (value: RosterRow | null) => void
  sectionDialog: SectionDialogState
  setSectionDialog: (value: SectionDialogState) => void
  roster: RosterRow[]
  activeSourceRoster: RosterRow[]
  refetch: ReturnType<typeof useRoster>['refetch']
}

export function renderRosterDialogs({
  b,
  t,
  createOpen,
  setCreateOpen,
  groupCreateOpen,
  setGroupCreateOpen,
  editing,
  setEditing,
  deleting,
  setDeleting,
  deletingGroup,
  setDeletingGroup,
  grouping,
  setGrouping,
  sectionDialog,
  setSectionDialog,
  roster,
  activeSourceRoster,
  refetch
}: renderRosterDialogsProps) {
  const locale = getRuntimeI18nLocale()
  const isZh = locale === 'zh'
  const isZhHant = locale === 'zh-hant'

  return (
    <>
      <CreateAgentDialog
        onClose={() => {
          setCreateOpen(false)
          void refetch()
        }}
        onConfigureModel={setEditing}
        open={createOpen}
        roster={activeSourceRoster}
      />
      <CreateGroupChatDialog
        onClose={() => setGroupCreateOpen(false)}
        onCreated={(group, origin) => openGroupChat(group, origin)}
        open={groupCreateOpen} // The dialog applies the active gateway mode to
        // the full roster before allowing a group to be created.
        roster={roster}
      />
      <SectionNameDialog
        initialName={sectionDialog?.mode === 'rename' ? sectionDialog.name : ''}
        mode={sectionDialog?.mode === 'rename' ? 'rename' : 'create'}
        onOpenChange={open => {
          if (!open) {
            setSectionDialog(null)
          }
        }}
        onSubmit={name => {
          if (sectionDialog?.mode === 'rename') {
            renameBotSection(sectionDialog.id, name, roster)
          } else {
            const section = createBotSection(name, sectionDialog?.bot ? [sectionDialog.bot] : [])

            if (section && sectionDialog?.group) {
              moveGroupChatsToSection([sectionDialog.group], section.id)
            }
          }
        }}
        open={Boolean(sectionDialog)}
      />
      <EditProfileDialog
        bot={editing}
        onClose={() => {
          setEditing(null)
          void refetch()
        }}
        open={Boolean(editing)}
      />
      {grouping ? <GroupDialog bot={grouping} onClose={() => setGrouping(null)} onCreated={(group, origin) => openGroupChat(group, origin)} /> : null}
      <ConfirmDialog
        busyLabel={isZh ? '正在删除…' : isZhHant ? '正在刪除…' : 'Deleting…'}
        confirmLabel={t.common.delete}
        description={
          deleting ? (
            isZh ? (
              <span>
                {'这将永久删除机器人 '}
                <span className="font-medium text-foreground">{deleting.name}</span>
                {' 及其位于 '}
                <span className="font-mono text-xs">{deleting.path}</span>
                {' 的 Hermes 配置档案。此操作无法撤销。'}
              </span>
            ) : isZhHant ? (
              <span>
                {'這將永久刪除機器人 '}
                <span className="font-medium text-foreground">{deleting.name}</span>
                {' 及其位於 '}
                <span className="font-mono text-xs">{deleting.path}</span>
                {' 的 Hermes 設定檔。此操作無法復原。'}
              </span>
            ) : (
              <span>
                {'This will permanently delete the bot '}
                <span className="font-medium text-foreground">{deleting.name}</span>
                {' and its associated Hermes profile at '}
                <span className="font-mono text-xs">{deleting.path}</span>. This cannot be undone.
              </span>
            )
          ) : null
        }
        destructive
        doneLabel={isZh ? '已删除' : isZhHant ? '已刪除' : 'Deleted'}
        onClose={() => setDeleting(null)}
        onConfirm={async () => {
          if (!deleting) {
            return
          }

          const name = deleting.name
          await deleteBot(deleting)
          await refetch()
          host.notify({
            kind: 'success',
            message: isZh ? `已删除配置档案 ${name}` : isZhHant ? `已刪除設定檔 ${name}` : `Deleted profile ${name}`
          })
        }}
        open={Boolean(deleting)}
        title={b.bot.deleteTitle}
      />
      <ConfirmDialog
        busyLabel={b.group.disbanding}
        confirmLabel={b.group.disbandAction}
        description={
          deletingGroup
            ? <span>{b.group.disbandDescPrefix}<span className="font-medium text-foreground">{deletingGroup.name}</span>{b.group.disbandDescSuffix(deletingGroup.members.length)}</span>
            : null
        }
        destructive
        doneLabel={b.group.disbandDone}
        onClose={() => setDeletingGroup(null)}
        onConfirm={async () => {
          if (!deletingGroup) {
            return
          }

          await disbandGroupChat(deletingGroup.name, deletingGroup.members)
          host.notify({
            kind: 'success',
            message: b.group.disbanded(deletingGroup.name)
          })
        }}
        open={Boolean(deletingGroup)}
        title={b.group.disbandTitle}
      />
    </>
  )
}
