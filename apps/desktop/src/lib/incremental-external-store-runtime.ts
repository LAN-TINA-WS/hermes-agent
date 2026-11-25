import {
  AssistantRuntimeImpl,
  BaseAssistantRuntimeCore,
  ExternalStoreThreadListRuntimeCore,
  ExternalStoreThreadRuntimeCore,
  hasUpcomingMessage
} from '@assistant-ui/core/internal'
import {
  type AssistantRuntime,
  type ExternalStoreAdapter,
  fromThreadMessageLike,
  generateId,
  type ThreadMessage,
  useRuntimeAdapters
} from '@assistant-ui/react'
import { useEffect, useLayoutEffect, useMemo, useState } from 'react'

const EMPTY_ARRAY = Object.freeze([])

const shallowEqual = (a: object, b: object): boolean => {
  const aKeys = Object.keys(a)

  if (aKeys.length !== Object.keys(b).length) {
    return false
  }

  for (const key of aKeys) {
    if (a[key as keyof typeof a] !== b[key as keyof typeof b]) {
      return false
    }
  }

  return true
}

const getThreadListAdapter = (store: ExternalStoreAdapter) => store.adapters?.threadList ?? {}

type RepoItem = { message: ThreadMessage; parentId: string | null }

// Track the last synced incoming array per repository so steady-state tail
// replaces and tail appends avoid calling `repository.export()` or allocating
// O(N) Sets/Maps across all messages on every streamed delta.
const prevIncomingByRepo = new WeakMap<ExternalStoreThreadRuntimeCore['repository'], readonly RepoItem[]>()

function prefixMatches(base: readonly RepoItem[], incoming: readonly RepoItem[], count: number): boolean {
  for (let i = 0; i < count; i += 1) {
    if (base[i].message !== incoming[i].message || base[i].parentId !== incoming[i].parentId) {
      return false
    }
  }

  return true
}

function hasRepoItemId(items: readonly RepoItem[], id: string): boolean {
  for (let i = 0; i < items.length; i += 1) {
    if (items[i].message.id === id) {
      return true
    }
  }

  return false
}

function rememberSyncedIncoming(
  repository: ExternalStoreThreadRuntimeCore['repository'],
  incoming: readonly RepoItem[],
  headId: string | null
): void {
  const tailId = incoming.at(-1)?.message.id ?? null

  // A non-tail `resetHead` prunes descendants from `repository`, so only cache
  // `incoming` when the repository head matches the tail of `incoming`.
  if (headId === tailId) {
    prevIncomingByRepo.set(repository, incoming)
  } else {
    prevIncomingByRepo.delete(repository)
  }
}

/**
 * Write only the items whose (message, parentId) pair actually moved.
 *
 * `useRuntimeMessageRepository` caches normalized ThreadMessages by source
 * identity, so a settled turn keeps the SAME object across renders. That makes
 * an identity check a sound "did this change?" test: during streaming exactly
 * one item — the growing tail — differs, and the other N-1 writes were pure
 * overhead that grew with transcript length.
 *
 * Returns false when the export is stale (an id in `existing` is gone, or an
 * incoming message has no repository entry yet), so the caller falls back to
 * the full rebuild rather than guessing.
 */
function applyChangedMessages(
  repository: ExternalStoreThreadRuntimeCore['repository'],
  existing: readonly RepoItem[],
  incoming: readonly RepoItem[]
): boolean {
  if (existing.length !== incoming.length) {
    return false
  }

  const existingById = new Map(existing.map(item => [item.message.id, item]))

  for (const item of incoming) {
    const current = existingById.get(item.message.id)

    if (!current) {
      return false
    }

    // Reference identity, not deep equality: the conversion cache guarantees a
    // stable object for an unchanged turn, and a changed turn is a new object.
    if (current.message !== item.message || current.parentId !== item.parentId) {
      repository.addOrUpdateMessage(item.parentId, item.message)
    }
  }

  return true
}

export function syncRepositoryIncrementally(
  runtime: ExternalStoreThreadRuntimeCore,
  messageRepository: NonNullable<ExternalStoreAdapter['messageRepository']>,
  forceReset = false
): readonly ThreadMessage[] {
  const repository = (runtime as unknown as { repository: ExternalStoreThreadRuntimeCore['repository'] }).repository
  const incoming = messageRepository.messages
  const headId = messageRepository.headId ?? incoming.at(-1)?.message.id ?? null

  if (forceReset) {
    prevIncomingByRepo.delete(repository)
  }

  const cachedPrev = !forceReset ? prevIncomingByRepo.get(repository) : undefined

  if (!forceReset && cachedPrev === incoming) {
    if (repository.headId !== headId) {
      repository.resetHead(headId)
    }

    rememberSyncedIncoming(repository, incoming, headId)

    return repository.getMessages()
  }

  let exportedExisting: readonly RepoItem[] | null = null
  const base = cachedPrev ?? (exportedExisting = repository.export().messages)

  // Fast paths before allocating any Set/Map over the full transcript:
  // 1) Tail replace (streaming delta on the last message, or unchanged transcript).
  // 2) Tail append (new message appended, optionally updating the previous tail).
  if (!forceReset && base.length > 0) {
    if (base.length === incoming.length && prefixMatches(base, incoming, incoming.length - 1)) {
      const lastIndex = incoming.length - 1
      const prevTail = base[lastIndex]
      const nextTail = incoming[lastIndex]

      if (prevTail.message === nextTail.message && prevTail.parentId === nextTail.parentId) {
        if (repository.headId !== headId) {
          repository.resetHead(headId)
        }

        rememberSyncedIncoming(repository, incoming, headId)

        return repository.getMessages()
      }

      if (prevTail.message.id === nextTail.message.id) {
        repository.addOrUpdateMessage(nextTail.parentId, nextTail.message)

        if (repository.headId !== headId) {
          repository.resetHead(headId)
        }

        rememberSyncedIncoming(repository, incoming, headId)

        return repository.getMessages()
      }
    } else if (
      incoming.length === base.length + 1 &&
      prefixMatches(base, incoming, base.length - 1) &&
      base[base.length - 1].message.id === incoming[base.length - 1].message.id
    ) {
      const prevTailIndex = base.length - 1
      const prevTailOld = base[prevTailIndex]
      const prevTailNew = incoming[prevTailIndex]
      const appended = incoming[base.length]

      const parentValid =
        appended.parentId === null ||
        appended.parentId === prevTailNew.message.id ||
        hasRepoItemId(base, appended.parentId)

      if (parentValid && !hasRepoItemId(base, appended.message.id)) {
        if (prevTailOld.message !== prevTailNew.message || prevTailOld.parentId !== prevTailNew.parentId) {
          repository.addOrUpdateMessage(prevTailNew.parentId, prevTailNew.message)
        }

        repository.addOrUpdateMessage(appended.parentId, appended.message)

        if (repository.headId !== headId) {
          repository.resetHead(headId)
        }

        rememberSyncedIncoming(repository, incoming, headId)

        return repository.getMessages()
      }
    }
  }

  const existing = exportedExisting ?? repository.export().messages

  // A thread switch swaps in a fully-DISJOINT transcript (no id carries over)
  // — OR explicitly signals `forceReset` via sessionKey change (e.g. switching
  // between parent and branched child sessions that might share ids).
  // Reconciling two unrelated trees in place — grafting the new chain onto the
  // old one, then pruning — can strand a stale head/branch, so there's nothing
  // to preserve: clear the tree first (leaves→root), then rebuild clean.
  const incomingIds = new Set(incoming.map(({ message }) => message.id))
  const disjoint =
    existing.length > 0 && (forceReset || !existing.some(({ message }) => incomingIds.has(message.id)))

  // Steady-state streaming: same message set, one item changed. Skip the
  // whole-transcript rewrite, the prune scan, and the second export. resetHead
  // deletes the head's descendants, so it only runs when the head really moved.
  if (!disjoint && applyChangedMessages(repository, existing, incoming)) {
    if (repository.headId !== headId) {
      repository.resetHead(headId)
    }

    rememberSyncedIncoming(repository, incoming, headId)

    return repository.getMessages()
  }

  if (disjoint) {
    for (const { message } of [...existing].reverse()) {
      repository.deleteMessage(message.id)
    }
  }

  for (const { message, parentId } of incoming) {
    repository.addOrUpdateMessage(parentId, message)
  }

  for (const { message } of [...repository.export().messages].reverse()) {
    if (!incomingIds.has(message.id)) {
      repository.deleteMessage(message.id)
    }
  }

  repository.resetHead(headId)
  rememberSyncedIncoming(repository, incoming, headId)

  return repository.getMessages()
}

class IncrementalExternalStoreThreadRuntimeCore extends ExternalStoreThreadRuntimeCore {
  override __internal_setAdapter(store: ExternalStoreAdapter): void {
    if (!store.messageRepository) {
      super.__internal_setAdapter(store)

      return
    }

    const self = this as unknown as {
      _assistantOptimisticId: null | string
      _capabilities: object
      _messages: readonly ThreadMessage[]
      _notifyEventSubscribers: (event: string, payload: object) => void
      _notifySubscribers: () => void
      _store?: ExternalStoreAdapter
    }

    if (self._store === store) {
      return
    }

    const isRunning = store.isRunning ?? false
    this.isDisabled = store.isDisabled ?? false

    const oldStore = self._store
    self._store = store

    if (this.extras !== store.extras) {
      this.extras = store.extras
    }

    const newSuggestions = store.suggestions ?? EMPTY_ARRAY

    if (!shallowEqual(this.suggestions, newSuggestions)) {
      this.suggestions = newSuggestions
    }

    const newCapabilities = {
      switchToBranch: store.setMessages !== undefined,
      switchBranchDuringRun: false,
      edit: store.onEdit !== undefined,
      reload: store.onReload !== undefined,
      cancel: store.onCancel !== undefined,
      speech: store.adapters?.speech !== undefined,
      dictation: store.adapters?.dictation !== undefined,
      voice: store.adapters?.voice !== undefined,
      unstable_copy: store.unstable_capabilities?.copy !== false,
      attachments: !!store.adapters?.attachments,
      feedback: !!store.adapters?.feedback,
      queue: false
    }

    if (!shallowEqual(self._capabilities, newCapabilities)) {
      self._capabilities = newCapabilities
    }

    if (oldStore && oldStore.isRunning === store.isRunning && oldStore.messageRepository === store.messageRepository) {
      self._notifySubscribers()

      return
    }

    if (self._assistantOptimisticId) {
      this.repository.deleteMessage(self._assistantOptimisticId)
      self._assistantOptimisticId = null
    }

    const oldSessionKey = (oldStore?.extras as { sessionKey?: unknown } | undefined)?.sessionKey
    const nextSessionKey = (store.extras as { sessionKey?: unknown } | undefined)?.sessionKey
    const sessionKeyChanged = oldSessionKey !== nextSessionKey

    const messages = syncRepositoryIncrementally(this, store.messageRepository, sessionKeyChanged)

    if (messages.length > 0) {
      this.ensureInitialized()
    }

    if ((oldStore?.isRunning ?? false) !== (store.isRunning ?? false)) {
      self._notifyEventSubscribers(store.isRunning ? 'runStart' : 'runEnd', {})
    }

    // metadata.isOptimistic keeps this placeholder ephemeral: core evicts
    // off-branch optimistic messages on head moves and omits them from export().
    if (hasUpcomingMessage(isRunning, messages)) {
      const optimisticId = generateId()
      this.repository.addOrUpdateMessage(
        messages.at(-1)?.id ?? null,
        fromThreadMessageLike({ role: 'assistant', content: [], metadata: { isOptimistic: true } }, optimisticId, {
          type: 'running'
        })
      )
      self._assistantOptimisticId = optimisticId
    }

    const nextHeadId = self._assistantOptimisticId ?? messages.at(-1)?.id ?? null

    if (this.repository.headId !== nextHeadId) {
      this.repository.resetHead(nextHeadId)
    }

    self._messages = this.repository.getMessages()
    self._notifySubscribers()
  }
}

class IncrementalExternalStoreRuntimeCore extends BaseAssistantRuntimeCore {
  threads: ExternalStoreThreadListRuntimeCore

  constructor(adapter: ExternalStoreAdapter) {
    super()

    this.threads = new ExternalStoreThreadListRuntimeCore(
      getThreadListAdapter(adapter),
      () => new IncrementalExternalStoreThreadRuntimeCore(this._contextProvider, adapter)
    )
  }

  setAdapter(adapter: ExternalStoreAdapter): void {
    this.threads.__internal_setAdapter(getThreadListAdapter(adapter))
    this.threads.getMainThreadRuntimeCore().__internal_setAdapter(adapter)
  }
}

export function useIncrementalExternalStoreRuntime<T extends ThreadMessage>(
  store: ExternalStoreAdapter<T>
): AssistantRuntime {
  const [runtime] = useState(() => new IncrementalExternalStoreRuntimeCore(store as ExternalStoreAdapter))

  // Sync in useLayoutEffect (not passive useEffect) so MessageRepository and
  // `extras.sessionKey` commit BEFORE paint and before child passive effects
  // run — preventing a 1-frame session-switch desync where ThreadMessageList
  // arms its settle loop and backfill anchor against the OUTGOING transcript.
  useLayoutEffect(() => {
    runtime.setAdapter(store as ExternalStoreAdapter)
  }, [runtime, store])

  const { modelContext } = useRuntimeAdapters() ?? {}

  useEffect(() => {
    if (!modelContext) {
      return undefined
    }

    return runtime.registerModelContextProvider(modelContext)
  }, [modelContext, runtime])

  return useMemo(() => new AssistantRuntimeImpl(runtime), [runtime])
}
