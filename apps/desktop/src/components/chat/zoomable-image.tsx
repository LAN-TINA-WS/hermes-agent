'use client'

import {
  type ComponentProps,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  type PointerEvent as ReactPointerEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState
} from 'react'

import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger
} from '@/components/ui/context-menu'
import { Dialog, DialogContent, DialogTitle, preventCloseButtonAutoFocus } from '@/components/ui/dialog'
import { DialogPortalContainerContext } from '@/components/ui/dialog-portal-context'
import { Tip } from '@/components/ui/tooltip'
import { imageFilename, useImageDownload } from '@/hooks/use-image-download'
import { translateNow, useI18n } from '@/i18n'
import {
  Check,
  Copy,
  Download,
  FolderOpen,
  Link,
  Maximize,
  Minimize,
  RefreshCw,
  X,
  ZoomIn,
  ZoomOut
} from '@/lib/icons'
import { filePathFromMediaPath, isRemoteGateway } from '@/lib/media'
import { isSmartZoomWheel } from '@/lib/trackpad-gestures'
import { cn } from '@/lib/utils'
import { notify, notifyError } from '@/store/notifications'

const MIN_SCALE = 0.25
const MAX_SCALE = 8
const BUTTON_ZOOM_STEP = 1.25
const WHEEL_ZOOM_STEP = 1.15
const DOUBLE_CLICK_SCALE = 2.2
const DRAG_THRESHOLD_PX = 4
const CONTEXT_MENU_DISMISS_GRACE_MS = 180

interface Transform {
  scale: number
  x: number
  y: number
}

interface LightboxFeedback {
  kind: 'error' | 'info'
  text: string
}

const IDENTITY_TRANSFORM: Transform = { scale: 1, x: 0, y: 0 }

function clampScale(scale: number): number {
  return Math.min(MAX_SCALE, Math.max(MIN_SCALE, scale))
}

function isNearIdentity(transform: Transform): boolean {
  return Math.abs(transform.scale - 1) < 0.01 && Math.abs(transform.x) < 1 && Math.abs(transform.y) < 1
}

export function resolveLocalImageFilePath(filePath?: string, src?: string): null | string {
  const candidate = filePath?.trim()

  if (candidate && !/^(?:https?|data|blob):/i.test(candidate)) {
    return filePathFromMediaPath(candidate)
  }

  if (!src) {
    return null
  }

  if (/^file:/i.test(src)) {
    return filePathFromMediaPath(src)
  }

  if (/^hermes-media:/i.test(src)) {
    try {
      const url = new URL(src)
      const decoded = decodeURIComponent(url.pathname.replace(/^\/+/, ''))

      return decoded || null
    } catch {
      return null
    }
  }

  return null
}

function rasterizeImageToPngDataUrl(img: HTMLImageElement | null): null | string {
  if (!img || !img.naturalWidth || !img.naturalHeight) {
    return null
  }

  try {
    const canvas = document.createElement('canvas')
    canvas.width = img.naturalWidth
    canvas.height = img.naturalHeight
    const ctx = canvas.getContext('2d')

    if (!ctx) {
      return null
    }

    ctx.drawImage(img, 0, 0)

    return canvas.toDataURL('image/png')
  } catch {
    return null
  }
}

async function imageToPngBlob(img: HTMLImageElement | null, src: string): Promise<Blob> {
  if (img && img.naturalWidth && img.naturalHeight) {
    const blob = await new Promise<Blob | null>(resolve => {
      try {
        const canvas = document.createElement('canvas')
        canvas.width = img.naturalWidth
        canvas.height = img.naturalHeight
        const ctx = canvas.getContext('2d')

        if (!ctx) {
          resolve(null)

          return
        }

        ctx.drawImage(img, 0, 0)
        canvas.toBlob(result => resolve(result), 'image/png')
      } catch {
        resolve(null)
      }
    })

    if (blob) {
      return blob
    }
  }

  const response = await fetch(src)

  if (!response.ok) {
    throw new Error(translateNow('chatExtras.previewErrors.fetchImageFailed', response.status))
  }

  return response.blob()
}

function stripMediaThumbQuery(url?: string): string | undefined {
  if (!url || !/^hermes-media:/i.test(url)) {
    return url
  }

  try {
    const parsed = new URL(url)

    if (!parsed.searchParams.has('thumb')) {
      return url
    }

    parsed.searchParams.delete('thumb')

    return parsed.toString()
  } catch {
    return url.replace(/([?&])thumb=[^&]*&?/i, '$1').replace(/[?&]$/, '')
  }
}

export interface ZoomableImageProps extends ComponentProps<'img'> {
  containerClassName?: string
  filePath?: string
  fullSrc?: string
  slot?: string
}

export interface ImageActionCopy {
  downloadImage: string
  savingImage: string
}

export function ZoomableImage({
  className,
  containerClassName,
  filePath,
  fullSrc,
  src,
  alt,
  slot,
  ...props
}: ZoomableImageProps) {
  const { t } = useI18n()
  const copy = t.desktop
  const resolvedFullSrc = fullSrc ?? stripMediaThumbQuery(src)
  const { download, saving } = useImageDownload(resolvedFullSrc)
  const [lightboxOpen, setLightboxOpen] = useState(false)
  const canOpen = Boolean(resolvedFullSrc)

  return (
    <>
      <span
        className={cn('group/image relative inline-block max-w-full align-top', containerClassName)}
        data-slot={slot ?? 'aui_zoomable-image'}
      >
        <button
          aria-label={canOpen ? copy.openImage : undefined}
          className="contents"
          disabled={!canOpen}
          onClick={() => canOpen && setLightboxOpen(true)}
          type="button"
        >
          <Tip label={canOpen ? copy.openImage : undefined}>
            <img alt={alt ?? ''} className={className} decoding="async" loading="lazy" src={src} {...props} />
          </Tip>
        </button>
        {resolvedFullSrc && (
          <ImageActionButton className="group-hover/image:opacity-100" copy={copy} onClick={download} saving={saving} />
        )}
      </span>
      {resolvedFullSrc && lightboxOpen && (
        <ImageLightbox
          alt={alt}
          copy={copy}
          filePath={filePath}
          onClick={download}
          onOpenChange={setLightboxOpen}
          open={lightboxOpen}
          saving={saving}
          src={resolvedFullSrc}
        />
      )}
    </>
  )
}

export function ImageLightbox({
  alt,
  copy,
  filePath,
  onClick,
  onOpenChange,
  open,
  saving,
  src
}: {
  alt?: string
  copy: ImageActionCopy
  filePath?: string
  onClick: () => void
  onOpenChange: (open: boolean) => void
  open: boolean
  saving: boolean
  src: string
}) {
  const { t } = useI18n()
  const desktopCopy = t.desktop
  const zoomCopy = t.ui.zoom

  const [stageNode, setStageNode] = useState<HTMLDivElement | null>(null)
  const imgRef = useRef<HTMLImageElement | null>(null)

  const [transform, setTransform] = useState<Transform>(IDENTITY_TRANSFORM)
  const [panning, setPanning] = useState(false)
  const [wheelActive, setWheelActive] = useState(false)
  const [isNativeFullscreen, setIsNativeFullscreen] = useState(false)
  const [expandedFullscreen, setExpandedFullscreen] = useState(false)
  const [copied, setCopied] = useState(false)
  const [feedback, setFeedback] = useState<LightboxFeedback | null>(null)

  const dragRef = useRef<{
    moved: boolean
    pointerId: number
    startClientX: number
    startClientY: number
    startX: number
    startY: number
  } | null>(null)

  const suppressBackdropClickRef = useRef(false)
  const contextMenuOpenRef = useRef(false)
  const contextMenuClosedAtRef = useRef(0)
  const wheelTimerRef = useRef<null | number>(null)
  const feedbackTimerRef = useRef<null | number>(null)
  const copiedTimerRef = useRef<null | number>(null)

  const isFullscreen = isNativeFullscreen || expandedFullscreen
  const resolvedFilePath = useMemo(() => resolveLocalImageFilePath(filePath, src), [filePath, src])
  const canRevealLocation = Boolean(resolvedFilePath && !isRemoteGateway() && window.hermesDesktop?.revealPath)
  const isAtDefaultView = isNearIdentity(transform)
  const zoomPercent = Math.round(transform.scale * 100)

  const showFeedback = useCallback((kind: 'error' | 'info', text: string) => {
    setFeedback({ kind, text })

    if (feedbackTimerRef.current !== null) {
      window.clearTimeout(feedbackTimerRef.current)
    }

    feedbackTimerRef.current = window.setTimeout(() => {
      setFeedback(null)
      feedbackTimerRef.current = null
    }, 1800)
  }, [])

  const resetTransform = useCallback(() => {
    setTransform(IDENTITY_TRANSFORM)
  }, [])

  const zoomToScale = useCallback((nextScale: number, cx = 0, cy = 0) => {
    setTransform(prev => {
      const clamped = clampScale(nextScale)

      if (clamped <= 1) {
        return { scale: clamped, x: 0, y: 0 }
      }

      const ratio = clamped / prev.scale

      return {
        scale: clamped,
        x: cx - ratio * (cx - prev.x),
        y: cy - ratio * (cy - prev.y)
      }
    })
  }, [])

  const zoomByFactor = useCallback((factor: number, cx = 0, cy = 0) => {
    setTransform(prev => {
      const clamped = clampScale(prev.scale * factor)

      if (clamped <= 1) {
        return { scale: clamped, x: 0, y: 0 }
      }

      const ratio = clamped / prev.scale

      return {
        scale: clamped,
        x: cx - ratio * (cx - prev.x),
        y: cy - ratio * (cy - prev.y)
      }
    })
  }, [])

  const zoomIn = useCallback(() => zoomByFactor(BUTTON_ZOOM_STEP), [zoomByFactor])
  const zoomOut = useCallback(() => zoomByFactor(1 / BUTTON_ZOOM_STEP), [zoomByFactor])

  const exitNativeFullscreen = useCallback(async () => {
    if (typeof document !== 'undefined' && document.fullscreenElement && typeof document.exitFullscreen === 'function') {
      try {
        await document.exitFullscreen()
      } catch {
        // Ignore browser rejection if fullscreen already exited.
      }
    }
  }, [])

  const toggleFullscreen = useCallback(async () => {
    if (typeof document !== 'undefined' && document.fullscreenElement) {
      await exitNativeFullscreen()
      setExpandedFullscreen(false)

      return
    }

    if (expandedFullscreen) {
      setExpandedFullscreen(false)

      return
    }

    if (stageNode && typeof stageNode.requestFullscreen === 'function') {
      try {
        await stageNode.requestFullscreen()

        return
      } catch {
        // Fall through to viewport-fill fullscreen mode when native API is unavailable.
      }
    }

    setExpandedFullscreen(true)
  }, [exitNativeFullscreen, expandedFullscreen, stageNode])

  const handleClose = useCallback(() => {
    if (typeof document !== 'undefined' && document.fullscreenElement === stageNode) {
      void exitNativeFullscreen()
    }

    setExpandedFullscreen(false)
    onOpenChange(false)
  }, [exitNativeFullscreen, onOpenChange, stageNode])

  const handleCopyImage = useCallback(async () => {
    try {
      if (window.hermesDesktop?.copyImageFromUrl) {
        try {
          await window.hermesDesktop.copyImageFromUrl(src)
        } catch (primaryError) {
          const pngDataUrl = rasterizeImageToPngDataUrl(imgRef.current)

          if (!pngDataUrl) {
            throw primaryError
          }

          await window.hermesDesktop.copyImageFromUrl(pngDataUrl)
        }
      } else if (
        typeof navigator !== 'undefined' &&
        navigator.clipboard?.write &&
        typeof ClipboardItem !== 'undefined'
      ) {
        const blob = await imageToPngBlob(imgRef.current, src)
        await navigator.clipboard.write([new ClipboardItem({ [blob.type || 'image/png']: blob })])
      } else {
        throw new Error(t.chatExtras.previewErrors.imageClipboardUnavailable)
      }

      setCopied(true)

      if (copiedTimerRef.current !== null) {
        window.clearTimeout(copiedTimerRef.current)
      }

      copiedTimerRef.current = window.setTimeout(() => {
        setCopied(false)
        copiedTimerRef.current = null
      }, 1600)

      showFeedback('info', desktopCopy.imageCopied)
      notify({ kind: 'success', message: alt || imageFilename(resolvedFilePath ?? src), title: desktopCopy.imageCopied })
    } catch (error) {
      showFeedback('error', desktopCopy.copyImageFailed)
      notifyError(error, desktopCopy.copyImageFailed)
    }
  }, [
    alt,
    desktopCopy.copyImageFailed,
    desktopCopy.imageCopied,
    resolvedFilePath,
    showFeedback,
    src,
    t.chatExtras.previewErrors.imageClipboardUnavailable
  ])

  const handleCopyPath = useCallback(async () => {
    if (!resolvedFilePath) {
      return
    }

    try {
      if (window.hermesDesktop?.writeClipboard) {
        await window.hermesDesktop.writeClipboard(resolvedFilePath)
      } else if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(resolvedFilePath)
      } else {
        throw new Error(t.chatExtras.previewErrors.clipboardUnavailable)
      }

      showFeedback('info', desktopCopy.imagePathCopied)
      notify({ kind: 'success', title: desktopCopy.imagePathCopied, message: resolvedFilePath })
    } catch (error) {
      showFeedback('error', desktopCopy.copyImageFailed)
      notifyError(error, desktopCopy.copyImageFailed)
    }
  }, [
    desktopCopy.copyImageFailed,
    desktopCopy.imagePathCopied,
    resolvedFilePath,
    showFeedback,
    t.chatExtras.previewErrors.clipboardUnavailable
  ])

  const handleRevealLocation = useCallback(async () => {
    if (!resolvedFilePath || !window.hermesDesktop?.revealPath) {
      return
    }

    try {
      // Leave HTML5 fullscreen first so Explorer/Finder comes straight to the foreground.
      if (typeof document !== 'undefined' && document.fullscreenElement) {
        await exitNativeFullscreen()
      }

      const revealed = await window.hermesDesktop.revealPath(resolvedFilePath)

      if (!revealed) {
        throw new Error(desktopCopy.revealImageLocationFailed)
      }
    } catch (error) {
      showFeedback('error', desktopCopy.revealImageLocationFailed)
      notifyError(error, desktopCopy.revealImageLocationFailed)
    }
  }, [desktopCopy.revealImageLocationFailed, exitNativeFullscreen, resolvedFilePath, showFeedback])

  const clearDrag = useCallback(() => {
    dragRef.current = null
  }, [])

  const pulseWheelActive = useCallback(() => {
    setWheelActive(true)

    if (wheelTimerRef.current !== null) {
      window.clearTimeout(wheelTimerRef.current)
    }

    wheelTimerRef.current = window.setTimeout(() => {
      setWheelActive(false)
      wheelTimerRef.current = null
    }, 120)
  }, [])

  // Keep fullscreen state synced with browser/OS fullscreen transitions.
  useEffect(() => {
    const syncFullscreen = () => {
      const active = Boolean(stageNode && document.fullscreenElement === stageNode)
      setIsNativeFullscreen(active)

      if (active) {
        setExpandedFullscreen(false)
      }
    }

    document.addEventListener('fullscreenchange', syncFullscreen)
    syncFullscreen()

    return () => {
      document.removeEventListener('fullscreenchange', syncFullscreen)
    }
  }, [stageNode])

  // Reset view and leave fullscreen cleanly when closing or changing images.
  useEffect(() => {
    setTransform(IDENTITY_TRANSFORM)
    setPanning(false)
    clearDrag()

    if (!open) {
      setExpandedFullscreen(false)
      setFeedback(null)
      setCopied(false)

      if (stageNode && document.fullscreenElement === stageNode) {
        void exitNativeFullscreen()
      }
    }
  }, [clearDrag, exitNativeFullscreen, open, src, stageNode])

  // Clear timers on unmount.
  useEffect(() => {
    return () => {
      if (wheelTimerRef.current !== null) {
        window.clearTimeout(wheelTimerRef.current)
      }

      if (feedbackTimerRef.current !== null) {
        window.clearTimeout(feedbackTimerRef.current)
      }

      if (copiedTimerRef.current !== null) {
        window.clearTimeout(copiedTimerRef.current)
      }
    }
  }, [])

  // Non-passive wheel listener so wheel-to-zoom can preventDefault without browser warnings.
  useEffect(() => {
    if (!open || !stageNode) {
      return
    }

    const onWheel = (event: WheelEvent) => {
      event.preventDefault()

      if (isSmartZoomWheel(event)) {
        resetTransform()

        return
      }

      const rect = stageNode.getBoundingClientRect()
      const cx = event.clientX - rect.left - rect.width / 2
      const cy = event.clientY - rect.top - rect.height / 2

      const factor = event.ctrlKey
        ? Math.exp(-event.deltaY * 0.01)
        : event.deltaY < 0
          ? WHEEL_ZOOM_STEP
          : 1 / WHEEL_ZOOM_STEP

      pulseWheelActive()
      zoomByFactor(factor, cx, cy)
    }

    stageNode.addEventListener('wheel', onWheel, { passive: false })

    return () => {
      stageNode.removeEventListener('wheel', onWheel)
    }
  }, [open, pulseWheelActive, resetTransform, stageNode, zoomByFactor])

  // Keyboard shortcuts while the lightbox is open.
  useEffect(() => {
    if (!open) {
      return
    }

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.altKey) {
        return
      }

      const target = event.target as HTMLElement | null

      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) {
        return
      }

      const key = event.key

      if ((event.ctrlKey || event.metaKey) && key.toLowerCase() === 'c') {
        const selected = window.getSelection()?.toString()

        if (!selected) {
          event.preventDefault()
          void handleCopyImage()
        }

        return
      }

      if (event.ctrlKey || event.metaKey) {
        return
      }

      if (key === '+' || key === '=') {
        event.preventDefault()
        zoomIn()
      } else if (key === '-' || key === '_') {
        event.preventDefault()
        zoomOut()
      } else if (key === '0') {
        event.preventDefault()
        resetTransform()
      } else if (key.toLowerCase() === 'f') {
        event.preventDefault()
        void toggleFullscreen()
      }
    }

    window.addEventListener('keydown', onKeyDown)

    return () => {
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [handleCopyImage, open, resetTransform, toggleFullscreen, zoomIn, zoomOut])

  const handlePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) {
      return
    }

    if ((event.target as HTMLElement | null)?.closest('[data-lightbox-ui="true"]')) {
      return
    }

    if (transform.scale <= 1) {
      return
    }

    dragRef.current = {
      moved: false,
      pointerId: event.pointerId,
      startClientX: event.clientX,
      startClientY: event.clientY,
      startX: transform.x,
      startY: transform.y
    }
    event.currentTarget.setPointerCapture?.(event.pointerId)
    setPanning(true)
  }

  const handlePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current

    if (!drag) {
      return
    }

    const dx = event.clientX - drag.startClientX
    const dy = event.clientY - drag.startClientY

    if (!drag.moved && Math.hypot(dx, dy) > DRAG_THRESHOLD_PX) {
      drag.moved = true
    }

    setTransform(prev => ({
      ...prev,
      x: drag.startX + dx,
      y: drag.startY + dy
    }))
  }

  const endPointerDrag = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current

    if (!drag) {
      return
    }

    if (drag.moved) {
      suppressBackdropClickRef.current = true
    }

    if (event.currentTarget.hasPointerCapture?.(drag.pointerId)) {
      event.currentTarget.releasePointerCapture?.(drag.pointerId)
    }

    dragRef.current = null
    setPanning(false)
  }

  const handleStageClick = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (suppressBackdropClickRef.current) {
      suppressBackdropClickRef.current = false

      return
    }

    if (contextMenuOpenRef.current || Date.now() - contextMenuClosedAtRef.current < CONTEXT_MENU_DISMISS_GRACE_MS) {
      return
    }

    if ((event.target as HTMLElement | null)?.closest('[data-lightbox-ui="true"], img')) {
      return
    }

    handleClose()
  }

  const handleImageDoubleClick = (event: ReactMouseEvent<HTMLImageElement>) => {
    event.stopPropagation()

    if (!isAtDefaultView) {
      resetTransform()

      return
    }

    if (!stageNode) {
      zoomToScale(DOUBLE_CLICK_SCALE)

      return
    }

    const rect = stageNode.getBoundingClientRect()
    const cx = event.clientX - rect.left - rect.width / 2
    const cy = event.clientY - rect.top - rect.height / 2
    zoomToScale(DOUBLE_CLICK_SCALE, cx, cy)
  }

  const handleContextMenuOpenChange = (menuOpen: boolean) => {
    contextMenuOpenRef.current = menuOpen

    if (!menuOpen) {
      contextMenuClosedAtRef.current = Date.now()
    }
  }

  const handleEscapeKeyDown = (event: KeyboardEvent) => {
    if (contextMenuOpenRef.current) {
      return
    }

    if (document.fullscreenElement || expandedFullscreen) {
      event.preventDefault()

      if (document.fullscreenElement) {
        void exitNativeFullscreen()
      } else {
        setExpandedFullscreen(false)
      }
    }
  }

  const handleDialogOpenChange = (nextOpen: boolean) => {
    if (!nextOpen) {
      handleClose()

      return
    }

    onOpenChange(true)
  }

  return (
    <Dialog onOpenChange={handleDialogOpenChange} open={open}>
      <DialogContent
        bodyClassName="block h-full w-full overflow-hidden p-0"
        className="inset-0 left-0 top-0 h-screen w-screen max-h-none max-w-none translate-x-0 translate-y-0 rounded-none border-0 bg-transparent shadow-none duration-150 data-[state=closed]:zoom-out-100 data-[state=open]:zoom-in-100"
        onEscapeKeyDown={handleEscapeKeyDown}
        onOpenAutoFocus={preventCloseButtonAutoFocus}
        showCloseButton={false}
      >
        <DialogTitle className="sr-only">{alt || desktopCopy.openImage}</DialogTitle>
        <div
          className={cn(
            'relative flex h-full w-full touch-none select-none items-center justify-center overflow-hidden [-webkit-app-region:no-drag]',
            isFullscreen ? 'bg-black/95' : 'bg-black/80 backdrop-blur-md',
            transform.scale > 1 && (panning ? 'cursor-grabbing' : 'cursor-grab')
          )}
          data-fullscreen={isFullscreen ? 'true' : 'false'}
          data-slot="image-lightbox-stage"
          onClick={handleStageClick}
          onPointerCancel={endPointerDrag}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={endPointerDrag}
          ref={setStageNode}
        >
          <DialogPortalContainerContext.Provider value={stageNode}>
            <ContextMenu onOpenChange={handleContextMenuOpenChange}>
              <ContextMenuTrigger asChild>
                <div
                  className={cn('flex size-full items-center justify-center', isFullscreen ? 'p-0' : 'p-4 sm:p-6')}
                >
                  <img
                    alt={alt ?? ''}
                    className={cn(
                      'block origin-center select-none object-contain shadow-2xl',
                      isFullscreen
                        ? 'max-h-screen max-w-screen rounded-none'
                        : 'max-h-[calc(100vh-6rem)] max-w-[calc(100vw-4rem)] rounded-lg',
                      !panning && !wheelActive && 'transition-transform duration-150 ease-out',
                      transform.scale > 1 ? (panning ? 'cursor-grabbing' : 'cursor-grab') : 'cursor-zoom-in'
                    )}
                    draggable={false}
                    onDoubleClick={handleImageDoubleClick}
                    ref={imgRef}
                    src={src}
                    style={{
                      transform: `translate3d(${transform.x}px, ${transform.y}px, 0) scale(${transform.scale})`
                    }}
                  />
                </div>
              </ContextMenuTrigger>

              <ContextMenuContent
                className="z-(--z-over-modal) min-w-48"
                container={stageNode}
                data-lightbox-ui="true"
              >
                <ContextMenuItem onSelect={() => void handleCopyImage()}>
                  <Copy />
                  {desktopCopy.copyImage}
                </ContextMenuItem>
                {canRevealLocation && (
                  <ContextMenuItem onSelect={() => void handleRevealLocation()}>
                    <FolderOpen />
                    {desktopCopy.revealImageLocation}
                  </ContextMenuItem>
                )}
                {resolvedFilePath && (
                  <ContextMenuItem onSelect={() => void handleCopyPath()}>
                    <Link />
                    {desktopCopy.copyImagePath}
                  </ContextMenuItem>
                )}
                <ContextMenuItem disabled={saving} onSelect={() => void onClick()}>
                  <Download />
                  {saving ? copy.savingImage : copy.downloadImage}
                </ContextMenuItem>
                <ContextMenuSeparator />
                <ContextMenuItem onSelect={() => void toggleFullscreen()}>
                  {isFullscreen ? <Minimize /> : <Maximize />}
                  {isFullscreen ? desktopCopy.exitFullscreen : desktopCopy.enterFullscreen}
                </ContextMenuItem>
                <ContextMenuItem disabled={isAtDefaultView} onSelect={resetTransform}>
                  <RefreshCw />
                  {desktopCopy.resetZoom}
                </ContextMenuItem>
              </ContextMenuContent>
            </ContextMenu>

            {feedback && (
              <div
                className={cn(
                  'pointer-events-none absolute left-1/2 top-5 z-20 -translate-x-1/2 rounded-full border px-3 py-1 text-xs font-medium shadow-lg backdrop-blur-md',
                  feedback.kind === 'error'
                    ? 'border-destructive/40 bg-destructive/85 text-white'
                    : 'border-white/15 bg-black/75 text-white/95'
                )}
                data-lightbox-ui="true"
                role="status"
              >
                {feedback.text}
              </div>
            )}

            <Tip container={stageNode} label={zoomCopy.close}>
              <button
                aria-label={zoomCopy.close}
                className="absolute right-4 top-4 z-20 grid size-9 place-items-center rounded-full border border-white/15 bg-black/55 text-white/85 shadow-lg backdrop-blur-md transition-colors hover:bg-black/80 hover:text-white focus-visible:outline-2 focus-visible:outline-white/70"
                data-lightbox-ui="true"
                onClick={handleClose}
                type="button"
              >
                <X className="size-4" />
              </button>
            </Tip>

            <div
              className="absolute bottom-5 left-1/2 z-20 flex -translate-x-1/2 items-center gap-0.5 rounded-full border border-white/15 bg-black/65 p-1 text-white shadow-xl backdrop-blur-md"
              data-lightbox-ui="true"
              data-slot="image-lightbox-toolbar"
            >
              <LightboxToolbarButton
                container={stageNode}
                disabled={transform.scale <= MIN_SCALE + 0.001}
                label={zoomCopy.zoomOut}
                onClick={zoomOut}
              >
                <ZoomOut className="size-4" />
              </LightboxToolbarButton>

              <Tip container={stageNode} label={desktopCopy.resetZoom}>
                <button
                  aria-label={desktopCopy.resetZoom}
                  className="h-8 min-w-12 rounded-full px-2 text-xs font-medium tabular-nums text-white/90 transition-colors hover:bg-white/15 hover:text-white disabled:opacity-50"
                  disabled={isAtDefaultView}
                  onClick={resetTransform}
                  type="button"
                >
                  {zoomPercent}%
                </button>
              </Tip>

              <LightboxToolbarButton
                container={stageNode}
                disabled={transform.scale >= MAX_SCALE - 0.001}
                label={zoomCopy.zoomIn}
                onClick={zoomIn}
              >
                <ZoomIn className="size-4" />
              </LightboxToolbarButton>

              <span className="mx-1 h-4 w-px bg-white/15" />

              <LightboxToolbarButton
                container={stageNode}
                label={isFullscreen ? desktopCopy.exitFullscreen : desktopCopy.enterFullscreen}
                onClick={() => void toggleFullscreen()}
              >
                {isFullscreen ? <Minimize className="size-4" /> : <Maximize className="size-4" />}
              </LightboxToolbarButton>

              <LightboxToolbarButton
                container={stageNode}
                label={copied ? desktopCopy.imageCopied : desktopCopy.copyImage}
                onClick={() => void handleCopyImage()}
              >
                {copied ? <Check className="size-4 text-emerald-400" /> : <Copy className="size-4" />}
              </LightboxToolbarButton>

              {canRevealLocation && (
                <LightboxToolbarButton
                  container={stageNode}
                  label={desktopCopy.revealImageLocation}
                  onClick={() => void handleRevealLocation()}
                >
                  <FolderOpen className="size-4" />
                </LightboxToolbarButton>
              )}

              <LightboxToolbarButton
                container={stageNode}
                disabled={saving}
                label={saving ? copy.savingImage : copy.downloadImage}
                onClick={() => void onClick()}
              >
                <Download className={cn('size-4', saving && 'animate-pulse')} />
              </LightboxToolbarButton>
            </div>
          </DialogPortalContainerContext.Provider>
        </div>
      </DialogContent>
    </Dialog>
  )
}

function LightboxToolbarButton({
  children,
  container,
  disabled,
  label,
  onClick
}: {
  children: ReactNode
  container?: HTMLElement | null
  disabled?: boolean
  label: string
  onClick: () => void
}) {
  return (
    <Tip container={container} label={label}>
      <button
        aria-label={label}
        className="grid size-8 place-items-center rounded-full text-white/85 transition-colors hover:bg-white/15 hover:text-white disabled:pointer-events-none disabled:opacity-40"
        disabled={disabled}
        onClick={onClick}
        type="button"
      >
        {children}
      </button>
    </Tip>
  )
}

export function ImageActionButton({
  className,
  copy,
  onClick,
  saving
}: {
  className?: string
  copy: ImageActionCopy
  onClick: () => void
  saving: boolean
}) {
  const label = saving ? copy.savingImage : copy.downloadImage

  return (
    <Tip label={label}>
      <button
        aria-label={label}
        className={cn(
          'absolute right-2 top-2 grid size-8 place-items-center rounded-full border border-border/70 bg-background/80 text-muted-foreground opacity-0 shadow-sm backdrop-blur transition-opacity hover:bg-accent hover:text-foreground focus-visible:opacity-100 disabled:opacity-50',
          className
        )}
        disabled={saving}
        onClick={event => {
          event.stopPropagation()
          void onClick()
        }}
        type="button"
      >
        <Download className={cn('size-4', saving && 'animate-pulse')} />
      </button>
    </Tip>
  )
}
