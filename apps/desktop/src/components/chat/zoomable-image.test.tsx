import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { I18nProvider } from '@/i18n/context'
import { en } from '@/i18n/en'
import { $connection } from '@/store/session'

import { ImageLightbox, resolveLocalImageFilePath } from './zoomable-image'

const DATA_URL = 'data:image/png;base64,iVBORw0KGgoAAAANS'
const LOCAL_PATH = 'D:\\Deploy\\hermes\\reimu.png'

async function renderWithI18n(ui: ReactNode) {
  let result: ReturnType<typeof render>
  await act(async () => {
    result = render(
      <I18nProvider configClient={{ getConfig: async () => ({}), saveConfig: async () => ({ ok: true }) }}>
        {ui}
      </I18nProvider>
    )
  })

  return result!
}

describe('resolveLocalImageFilePath', () => {
  it('resolves explicit local paths and file/hermes-media URLs while ignoring remote/data URLs', () => {
    expect(resolveLocalImageFilePath(LOCAL_PATH, DATA_URL)).toBe(LOCAL_PATH)
    expect(resolveLocalImageFilePath(undefined, 'file:///D:/Deploy/hermes/pic.png')).toBe('D:/Deploy/hermes/pic.png')
    expect(resolveLocalImageFilePath(undefined, 'hermes-media://stream/D%3A%5Cpic.png')).toBe('D:\\pic.png')
    expect(resolveLocalImageFilePath(undefined, 'https://example.com/pic.png')).toBeNull()
    expect(resolveLocalImageFilePath(undefined, DATA_URL)).toBeNull()
  })
})

describe('ImageLightbox', () => {
  let originalDesktop: typeof window.hermesDesktop
  let fullscreenEl: Element | null = null
  const copyImageFromUrl = vi.fn(async () => true)
  const revealPath = vi.fn(async () => true)
  const writeClipboard = vi.fn(async () => true)

  const exitFullscreen = vi.fn(async () => {
    fullscreenEl = null
    window.document.dispatchEvent(new Event('fullscreenchange'))
  })

  beforeEach(() => {
    fullscreenEl = null
    copyImageFromUrl.mockClear()
    revealPath.mockClear()
    writeClipboard.mockClear()
    exitFullscreen.mockClear()
    originalDesktop = window.hermesDesktop
    Object.defineProperty(window, 'hermesDesktop', {
      configurable: true,
      value: { copyImageFromUrl, revealPath, writeClipboard }
    })
    Object.defineProperty(window.document, 'fullscreenElement', {
      configurable: true,
      get: () => fullscreenEl
    })
    Object.defineProperty(window.document, 'exitFullscreen', {
      configurable: true,
      value: exitFullscreen
    })
    $connection.set({ mode: 'local', profile: 'default' } as never)
  })

  afterEach(() => {
    cleanup()
    $connection.set(null)
    Object.defineProperty(window, 'hermesDesktop', {
      configurable: true,
      value: originalDesktop
    })
  })

  it('supports button zoom, wheel zoom, double-click zoom, drag panning, and reset', async () => {
    const onOpenChange = vi.fn()

    await renderWithI18n(
      <ImageLightbox
        alt="Reimu"
        copy={en.desktop}
        filePath={LOCAL_PATH}
        onClick={vi.fn()}
        onOpenChange={onOpenChange}
        open
        saving={false}
        src={DATA_URL}
      />
    )

    const img = await screen.findByRole('img', { name: 'Reimu' })
    const stage = window.document.querySelector<HTMLElement>('[data-slot="image-lightbox-stage"]')!

    expect(screen.getByText('100%')).toBeDefined()

    // Zoom in via button
    fireEvent.click(screen.getByRole('button', { name: en.ui.zoom.zoomIn }))
    expect(screen.getByText('125%')).toBeDefined()

    // Wheel zoom in
    fireEvent(stage, new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: -120 }))
    expect(screen.getByText('144%')).toBeDefined()

    // Drag pan while zoomed; releasing drag must not close the lightbox.
    fireEvent.pointerDown(stage, { button: 0, clientX: 100, clientY: 100, pointerId: 1 })
    fireEvent.pointerMove(stage, { clientX: 145, clientY: 130, pointerId: 1 })
    fireEvent.pointerUp(stage, { clientX: 145, clientY: 130, pointerId: 1 })
    fireEvent.click(stage)

    expect(img.style.transform).toContain('translate3d(45px, 30px, 0)')
    expect(onOpenChange).not.toHaveBeenCalled()

    // Double-click resets back to 100%, then double-click again zooms to 220%.
    fireEvent.doubleClick(img)
    expect(screen.getByText('100%')).toBeDefined()

    fireEvent.doubleClick(img)
    expect(screen.getByText('220%')).toBeDefined()

    // Reset via keyboard '0'
    fireEvent.keyDown(window, { key: '0' })
    expect(screen.getByText('100%')).toBeDefined()
  })

  it('toggles native HTML5 fullscreen and exits fullscreen before closing on Escape', async () => {
    const onOpenChange = vi.fn()

    await renderWithI18n(
      <ImageLightbox
        alt="Reimu"
        copy={en.desktop}
        filePath={LOCAL_PATH}
        onClick={vi.fn()}
        onOpenChange={onOpenChange}
        open
        saving={false}
        src={DATA_URL}
      />
    )

    const stage = window.document.querySelector<HTMLElement>('[data-slot="image-lightbox-stage"]')!

    const requestFullscreen = vi.fn(async () => {
      fullscreenEl = stage
      window.document.dispatchEvent(new Event('fullscreenchange'))
    })

    Object.defineProperty(stage, 'requestFullscreen', { configurable: true, value: requestFullscreen })

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: en.desktop.enterFullscreen }))
    })

    expect(requestFullscreen).toHaveBeenCalledTimes(1)
    expect(stage.getAttribute('data-fullscreen')).toBe('true')

    // First Escape exits fullscreen without closing the dialog.
    await act(async () => {
      fireEvent.keyDown(window.document, { key: 'Escape' })
    })

    expect(exitFullscreen).toHaveBeenCalledTimes(1)
    expect(onOpenChange).not.toHaveBeenCalled()
    expect(stage.getAttribute('data-fullscreen')).toBe('false')

    // Second Escape closes the lightbox.
    await act(async () => {
      fireEvent.keyDown(window.document, { key: 'Escape' })
    })

    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it('portals context menu inside the fullscreen stage and runs copy image & reveal location', async () => {
    const onOpenChange = vi.fn()

    await renderWithI18n(
      <ImageLightbox
        alt="Reimu"
        copy={en.desktop}
        filePath={LOCAL_PATH}
        onClick={vi.fn()}
        onOpenChange={onOpenChange}
        open
        saving={false}
        src={DATA_URL}
      />
    )

    const stage = window.document.querySelector<HTMLElement>('[data-slot="image-lightbox-stage"]')!
    const img = await screen.findByRole('img', { name: 'Reimu' })

    const requestFullscreen = vi.fn(async () => {
      fullscreenEl = stage
      window.document.dispatchEvent(new Event('fullscreenchange'))
    })

    Object.defineProperty(stage, 'requestFullscreen', { configurable: true, value: requestFullscreen })

    // Enter fullscreen first
    await act(async () => {
      fireEvent.keyDown(window, { key: 'f' })
    })
    expect(stage.getAttribute('data-fullscreen')).toBe('true')

    // Open right-click menu on the image while in fullscreen
    await act(async () => {
      fireEvent.contextMenu(img)
    })

    const copyItem = await screen.findByRole('menuitem', { name: en.desktop.copyImage })
    const revealItem = screen.getByRole('menuitem', { name: en.desktop.revealImageLocation })

    // Context menu MUST live inside the fullscreen stage so Chromium's Top Layer renders it.
    expect(stage.contains(copyItem)).toBe(true)
    expect(stage.contains(revealItem)).toBe(true)

    // Copy image stays in fullscreen and keeps lightbox open.
    await act(async () => {
      fireEvent.click(copyItem)
    })

    await waitFor(() => expect(copyImageFromUrl).toHaveBeenCalledWith(DATA_URL))
    expect(onOpenChange).not.toHaveBeenCalled()

    // Re-open context menu and click Open image location: exits fullscreen and reveals path.
    await act(async () => {
      fireEvent.contextMenu(img)
    })
    const revealAgain = await screen.findByRole('menuitem', { name: en.desktop.revealImageLocation })
    await act(async () => {
      fireEvent.click(revealAgain)
    })

    await waitFor(() => expect(revealPath).toHaveBeenCalledWith(LOCAL_PATH))
    expect(exitFullscreen).toHaveBeenCalledTimes(1)
  })

  it('hides reveal-location for remote URLs without a local file path', async () => {
    await renderWithI18n(
      <ImageLightbox
        alt="Remote"
        copy={en.desktop}
        onClick={vi.fn()}
        onOpenChange={vi.fn()}
        open
        saving={false}
        src="https://example.com/photo.png"
      />
    )

    const img = await screen.findByRole('img', { name: 'Remote' })

    expect(screen.queryByRole('button', { name: en.desktop.revealImageLocation })).toBeNull()

    await act(async () => {
      fireEvent.contextMenu(img)
    })

    expect(await screen.findByRole('menuitem', { name: en.desktop.copyImage })).toBeDefined()
    expect(screen.queryByRole('menuitem', { name: en.desktop.revealImageLocation })).toBeNull()
  })
})
