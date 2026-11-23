export interface SenderLike {
  id: number
  isDestroyed: () => boolean
  send: (channel: string, ...args: unknown[]) => void
  on?: (event: string, listener: (...args: unknown[]) => void) => unknown
  removeListener?: (event: string, listener: (...args: unknown[]) => void) => unknown
  off?: (event: string, listener: (...args: unknown[]) => void) => unknown
}

export interface SenderGuard {
  attach: (resourceId: string) => void
  isStale: () => boolean
  releaseInFlight: () => void
}

export interface SenderLifecycleRegistry {
  acquire: (sender: SenderLike) => SenderGuard | null
  detach: (senderId: number, resourceId: string) => void
  activeSenderCount: () => number
  cleanupSender: (senderId: number) => void
}

interface SenderBucket {
  sender: SenderLike
  ids: Set<string>
  inFlightCount: number
  navEpoch: number
  onDestroyed: () => void
  onRenderProcessGone: () => void
  onDidStartNavigation: (...args: unknown[]) => void
}

/**
 * Electron's `did-start-navigation` fires on HashRouter session switches
 * (`isInPlace === true`) and embedded iframes (`isMainFrame === false`).
 * Only main-frame document navigations / reloads tear down the JS context
 * that owns preview watchers and PTY sessions.
 */
export function isMainFrameDocumentNavigation(
  details: unknown,
  _url?: unknown,
  isInPlaceArg?: unknown,
  isMainFrameArg?: unknown
): boolean {
  const record = details && typeof details === 'object' ? (details as Record<string, unknown>) : null
  const isMainFrame = typeof record?.isMainFrame === 'boolean' ? record.isMainFrame : Boolean(isMainFrameArg)
  const isInPlace = typeof record?.isInPlace === 'boolean' ? record.isInPlace : Boolean(isInPlaceArg)

  return isMainFrame && !isInPlace
}

function detachListener(sender: SenderLike, event: string, listener: (...args: unknown[]) => void): void {
  if (typeof sender.off === 'function') {
    sender.off(event, listener)

    return
  }

  sender.removeListener?.(event, listener)
}

/**
 * Per-`webContents` refcounted lifecycle registry. Attaches at most 1 listener
 * per lifecycle event (`destroyed`, `render-process-gone`, `did-start-navigation`)
 * regardless of how many resources a window creates, tracks an epoch +
 * in-flight counter across async `await` boundaries, and detaches all listeners
 * as soon as the bucket empties.
 */
export function createSenderLifecycleRegistry(onCleanupResource: (resourceId: string) => void): SenderLifecycleRegistry {
  const buckets = new Map<number, SenderBucket>()

  const maybeReleaseBucket = (senderId: number, bucket: SenderBucket): void => {
    if (bucket.ids.size > 0 || bucket.inFlightCount > 0) {
      return
    }

    if (buckets.get(senderId) !== bucket) {
      return
    }

    buckets.delete(senderId)
    detachListener(bucket.sender, 'destroyed', bucket.onDestroyed)
    detachListener(bucket.sender, 'render-process-gone', bucket.onRenderProcessGone)
    detachListener(bucket.sender, 'did-start-navigation', bucket.onDidStartNavigation)
  }

  const teardownBucket = (senderId: number, bucket: SenderBucket): void => {
    if (buckets.get(senderId) !== bucket) {
      return
    }

    bucket.navEpoch += 1
    const ids = [...bucket.ids]

    for (const id of ids) {
      onCleanupResource(id)
    }

    maybeReleaseBucket(senderId, bucket)
  }

  const getOrCreateBucket = (sender: SenderLike): SenderBucket => {
    const existing = buckets.get(sender.id)

    if (existing && existing.sender === sender) {
      return existing
    }

    if (existing) {
      teardownBucket(sender.id, existing)
    }

    const bucket: SenderBucket = {
      ids: new Set<string>(),
      inFlightCount: 0,
      navEpoch: 0,
      onDestroyed: () => teardownBucket(sender.id, bucket),
      onDidStartNavigation: (...args: unknown[]) => {
        if (isMainFrameDocumentNavigation(args[0], args[1], args[2], args[3])) {
          teardownBucket(sender.id, bucket)
        }
      },
      onRenderProcessGone: () => teardownBucket(sender.id, bucket),
      sender
    }

    buckets.set(sender.id, bucket)
    sender.on?.('destroyed', bucket.onDestroyed)
    sender.on?.('render-process-gone', bucket.onRenderProcessGone)
    sender.on?.('did-start-navigation', bucket.onDidStartNavigation)

    return bucket
  }

  return {
    acquire(sender: SenderLike): SenderGuard | null {
      if (!sender || sender.isDestroyed()) {
        return null
      }

      const bucket = getOrCreateBucket(sender)
      const startEpoch = bucket.navEpoch
      let released = false

      bucket.inFlightCount += 1

      return {
        attach(resourceId: string): void {
          bucket.ids.add(resourceId)
        },
        isStale(): boolean {
          return sender.isDestroyed() || bucket.navEpoch !== startEpoch || buckets.get(sender.id) !== bucket
        },
        releaseInFlight(): void {
          if (released) {
            return
          }

          released = true
          bucket.inFlightCount = Math.max(0, bucket.inFlightCount - 1)
          maybeReleaseBucket(sender.id, bucket)
        }
      }
    },

    activeSenderCount(): number {
      return buckets.size
    },

    cleanupSender(senderId: number): void {
      const bucket = buckets.get(senderId)

      if (bucket) {
        teardownBucket(senderId, bucket)
      }
    },

    detach(senderId: number, resourceId: string): void {
      const bucket = buckets.get(senderId)

      if (!bucket) {
        return
      }

      bucket.ids.delete(resourceId)
      maybeReleaseBucket(senderId, bucket)
    }
  }
}
