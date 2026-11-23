import fs from 'node:fs'
import path from 'node:path'

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { clearProjectDirCache, readProjectDir } from '@/app/right-sidebar/files/ipc'
import {
  deleteAgentTerminalStream,
  registerAgentTerminalWriter,
  writeAgentTerminalChunk
} from '@/app/right-sidebar/terminal/agent-terminal-stream'
import { VirtualSessionList } from '@/app/chat/sidebar/virtual-session-list'
import { ReviewPane } from '@/app/right-sidebar/review'
import SocialEmbedRenderer from '@/components/assistant-ui/embeds/social-embed'
import { messageLayoutElement } from '@/components/assistant-ui/thread/timeline'
import { PendingToolApproval } from '@/components/assistant-ui/tool/approval'
import type { ToolPart } from '@/components/assistant-ui/tool/fallback-model'
import { isPreviewableTarget, looksLikePath } from '@/components/assistant-ui/tool/fallback-model/targets'
import { __resetElapsedTimerRegistryForTests, useElapsedSeconds } from '@/components/chat/activity-timer'
import { FileDiffPanel } from '@/components/chat/diff-lines'
import { GeneratedImage } from '@/components/chat/generated-image-result'
import { DiffusionCanvas } from '@/components/chat/image-generation-placeholder'
import { PaneGroupContext, PaneVisibleContext } from '@/components/pane-shell/pane-visibility'
import { noteActiveTreeGroup } from '@/components/pane-shell/tree/store'
import type { HermesGateway } from '@/hermes'
import { useResizeObserver } from '@/hooks/use-resize-observer'
import { localPreviewTarget } from '@/lib/local-preview'
import { filePathFromMediaPath, mediaExternalUrl, mediaName } from '@/lib/media'
import { fileUrlToPath, normalizePathKey, pathToFileUrl } from '@/lib/path-url'
import { previewName } from '@/lib/preview-targets'
import { $repoChangeByPath, $repoStatusByCwd, repoChangeKindForPath } from '@/store/coding-status'
import { $gateway } from '@/store/gateway'
import { clearAllPrompts, setApprovalRequest } from '@/store/prompts'
import { $reviewDiff, $reviewFiles, $reviewIsRepo, $reviewSelectedPath } from '@/store/review'
import { $activeSessionId, $currentCwd } from '@/store/session'
import { $toolInlineDiff, recordToolDiff } from '@/store/tool-diffs'
import { $toolRowDismissed, dismissToolRow } from '@/store/tool-dismiss'
import { $anyToolDisclosureOpen, $toolDisclosureStates, setToolDisclosureOpen } from '@/store/tool-view'
import { consumeWorkspaceChange, notifyWorkspaceChanged } from '@/store/workspace-events'

afterEach(() => {
  cleanup()
  clearAllPrompts()
  $activeSessionId.set(null)
  $gateway.set(null)
  noteActiveTreeGroup(null)
  __resetElapsedTimerRegistryForTests()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('P0-1: SocialEmbedRenderer isolation & renderer CSP', () => {
  it('renders Twitter & Instagram inside an isolated sandboxed <webview> without injecting <script>', () => {
    const beforeScripts = document.querySelectorAll('script').length

    const { container, rerender } = render(
      <SocialEmbedRenderer
        descriptor={{
          id: 'twitter:123456',
          label: 'X',
          provider: 'twitter',
          renderer: 'tweet',
          sourceUrl: 'https://x.com/user/status/123456',
          tweetId: '123456'
        }}
      />
    )

    const tweetWebview = container.querySelector('webview')
    expect(tweetWebview).not.toBeNull()
    expect(tweetWebview?.getAttribute('partition')).toBe('persist:hermes-embeds')
    expect(tweetWebview?.getAttribute('webpreferences')).toBe('contextIsolation=yes,nodeIntegration=no,sandbox=yes')
    expect(tweetWebview?.hasAttribute('preload')).toBe(false)
    expect(tweetWebview?.getAttribute('src')).toContain('https://platform.twitter.com/embed/Tweet.html')
    expect(document.querySelectorAll('script').length).toBe(beforeScripts)

    rerender(
      <SocialEmbedRenderer
        descriptor={{
          embedUrl: 'https://www.instagram.com/p/abc123/embed',
          height: 450,
          id: 'instagram:abc123',
          label: 'Instagram',
          provider: 'instagram',
          renderer: 'frame',
          sourceUrl: 'https://www.instagram.com/p/abc123/'
        }}
      />
    )

    const igWebview = container.querySelector('webview')
    expect(igWebview?.getAttribute('src')).toBe('https://www.instagram.com/p/abc123/embed')
    expect(document.querySelectorAll('script').length).toBe(beforeScripts)
  })

  it('sets a strict CSP meta policy in index.html blocking remote scripts', () => {
    const indexHtml = fs.readFileSync(path.resolve(__dirname, '../index.html'), 'utf8')
    const cspMatch = indexHtml.match(/http-equiv="Content-Security-Policy"\s+content="([^"]+)"/i)

    expect(cspMatch).not.toBeNull()
    const csp = cspMatch![1]
    const scriptSrc = csp.split(';').find(d => d.trim().startsWith('script-src')) ?? ''
    expect(scriptSrc).toContain("'self'")
    expect(scriptSrc).not.toContain('https:')
    expect(scriptSrc).not.toContain('http:')
    expect(csp).toContain('hermes-media:')
    expect(csp).toContain('ws: wss: http: https:')
  })
})

describe('P0-2 & P1-11: ReviewPane height & FileDiffPanel gutter alignment', () => {
  it('gives ReviewPane selected-file diff container explicit height and keeps FileDiffPanel normal-flow with py-3 parity', () => {
    $reviewIsRepo.set(true)
    $reviewFiles.set([
      { added: 1, path: 'src/app.ts', removed: 0, staged: false, status: 'M' }
    ])
    $reviewSelectedPath.set('src/app.ts')
    $reviewDiff.set('@@ -1,1 +1,2 @@\n const a = 1\n+const b = 2')

    const { container } = render(<ReviewPane />)
    const diffWrapper = container.querySelector('[class*="h-[55%]"]')
    expect(diffWrapper).not.toBeNull()

    const diffPanel = container.querySelector('[data-slot="file-diff-panel"]')!
    expect(diffPanel.className).toContain('flex-col')
    expect(diffPanel.firstElementChild?.className).not.toContain('absolute')
    expect(diffPanel.firstElementChild?.className).toContain('flex-auto')

    cleanup()

    const { container: numContainer } = render(
      <FileDiffPanel diff={'@@ -1,1 +1,2 @@\n const a = 1\n+const b = 2'} showLineNumbers />
    )
    const grid = numContainer.querySelector('.grid')!
    expect(grid.children[0]?.className).toContain('py-3')
    expect(grid.children[1]?.className).toContain('py-3')
  })
})

describe('P0-4: ApprovalBar ownership, single bar, and overlay/xterm/input guards', () => {
  const termPart = { toolName: 'terminal', type: 'tool-terminal' } as unknown as ToolPart

  it('mounts only one inline ApprovalBar when parallel terminal tool calls are pending', () => {
    $activeSessionId.set('sess-p04')
    setApprovalRequest({ command: 'ls -la', description: 'list', sessionId: 'sess-p04' })

    const { container } = render(
      <>
        <PendingToolApproval part={termPart} />
        <PendingToolApproval part={termPart} />
      </>
    )

    expect(container.querySelectorAll('[data-slot="tool-approval-inline"]').length).toBe(1)
  })

  it('ignores Escape/Cmd+Enter when a Radix menu/dialog is open, xterm is focused, or another pane is active', async () => {
    const request = vi.fn().mockResolvedValue({ resolved: true })
    $gateway.set({ request } as unknown as HermesGateway)
    $activeSessionId.set('sess-p04-keys')
    setApprovalRequest({ command: 'echo hi', description: 'echo', sessionId: 'sess-p04-keys' })
    noteActiveTreeGroup('grp-chat')

    render(
      <PaneVisibleContext.Provider value={true}>
        <PaneGroupContext.Provider value="grp-chat">
          <div data-tree-group="grp-chat">
            <PendingToolApproval part={termPart} />
          </div>
        </PaneGroupContext.Provider>
      </PaneVisibleContext.Provider>
    )

    // 1) Radix popper/menu open -> Escape must not deny.
    const menu = document.createElement('div')
    menu.setAttribute('data-radix-popper-content-wrapper', '')
    document.body.appendChild(menu)
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(request).not.toHaveBeenCalled()
    menu.remove()

    // 2) Focus inside xterm -> Escape (vim) & Ctrl+Enter must not approve/deny.
    const xterm = document.createElement('div')
    xterm.className = 'xterm'
    const xtermInput = document.createElement('textarea')
    xtermInput.className = 'xterm-helper-textarea'
    xterm.appendChild(xtermInput)
    document.body.appendChild(xterm)
    xtermInput.focus()
    fireEvent.keyDown(xtermInput, { key: 'Escape' })
    fireEvent.keyDown(xtermInput, { ctrlKey: true, key: 'Enter' })
    expect(request).not.toHaveBeenCalled()
    xterm.remove()

    // 3) Another pane active -> Ctrl+Enter must not approve.
    noteActiveTreeGroup('grp-terminal')
    fireEvent.keyDown(window, { ctrlKey: true, key: 'Enter' })
    expect(request).not.toHaveBeenCalled()

    // 4) Active chat pane with no overlay/editable focus -> Ctrl+Enter approves once.
    noteActiveTreeGroup('grp-chat')
    await act(async () => {
      fireEvent.keyDown(window, { ctrlKey: true, key: 'Enter' })
    })
    expect(request).toHaveBeenCalledWith('approval.respond', { choice: 'once', session_id: 'sess-p04-keys' })
  })
})

describe('P0-5: DiffusionCanvas deterministic unmount & hidden pause', () => {
  it('unmounts DiffusionCanvas after loaded via fallback timer even if onTransitionEnd never fires', () => {
    vi.useFakeTimers()
    const { container } = render(<GeneratedImage result={{ image: 'data:image/png;base64,AA==' }} />)

    expect(container.querySelector('canvas')).not.toBeNull()
    const img = container.querySelector('img')!
    fireEvent.load(img)

    act(() => {
      vi.advanceTimersByTime(600)
    })

    expect(container.querySelector('canvas')).toBeNull()
  })

  it('pauses DiffusionCanvas rAF loop when document visibilityState becomes hidden', () => {
    const raf = vi.fn(() => 42)
    const cancelRaf = vi.fn()
    vi.stubGlobal('requestAnimationFrame', raf)
    vi.stubGlobal('cancelAnimationFrame', cancelRaf)

    // Mock 2d canvas context in jsdom.
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
      clearRect: vi.fn(),
      createRadialGradient: () => ({ addColorStop: vi.fn() }),
      fillRect: vi.fn(),
      fillText: vi.fn(),
      setTransform: vi.fn()
    } as unknown as CanvasRenderingContext2D)

    render(<DiffusionCanvas />)
    expect(raf).toHaveBeenCalled()

    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' })
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'))
    })

    expect(cancelRaf).toHaveBeenCalledWith(42)

    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' })
  })
})

describe('P1-6 & P1-7: Windows path/URL normalization & coding status/workspace events', () => {
  it('handles Windows file:///C:/..., UNC, and C:\\... paths cleanly across all helpers', () => {
    expect(fileUrlToPath('file:///C:/Users/a/b%20c.png')).toBe('C:/Users/a/b c.png')
    expect(fileUrlToPath('file://server/share/a.png')).toBe('\\\\server\\share\\a.png')
    expect(pathToFileUrl('C:\\Users\\a b\\c.png')).toBe('file:///C:/Users/a%20b/c.png')
    expect(pathToFileUrl('\\\\server\\share\\a b.png')).toBe('file://server/share/a%20b.png')

    expect(filePathFromMediaPath('file:///C:/Users/a/song.mp3')).toBe('C:/Users/a/song.mp3')
    expect(mediaName('C:\\Users\\a\\song.mp3')).toBe('song.mp3')
    expect(mediaExternalUrl('C:\\Users\\a\\song.mp3')).toBe('file:///C:/Users/a/song.mp3')

    const winPreview = localPreviewTarget('C:\\Users\\a\\index.html', 'D:\\ws')
    expect(winPreview?.path).toBe('C:\\Users\\a\\index.html')
    expect(winPreview?.url).toBe('file:///C:/Users/a/index.html')

    expect(previewName('C:\\Users\\a\\report.html')).toBe('report.html')
    expect(looksLikePath('C:\\Users\\a\\report.html')).toBe(true)
    expect(looksLikePath('\\\\server\\share\\report.html')).toBe(true)
    expect(isPreviewableTarget('C:\\Users\\a\\report.html')).toBe(true)
    expect(isPreviewableTarget('\\\\server\\share\\report.html')).toBe(true)
  })

  it('normalizes Windows paths for workspace events and repoChangeKindForPath', () => {
    expect(normalizePathKey('D:\\Repo\\Src\\File.ts')).toBe('d:/repo/src/file.ts')

    notifyWorkspaceChanged('D:\\Repo\\Src\\File.ts')
    const drained = consumeWorkspaceChange()
    expect(drained.full).toBe(false)
    expect(drained.dirs).toEqual(['D:/Repo/Src'])

    $currentCwd.set('D:\\Repo')
    $repoStatusByCwd.set({
      'D:\\Repo': {
        added: 1,
        ahead: 0,
        behind: 0,
        branch: 'main',
        changed: 1,
        conflicted: 0,
        defaultBranch: 'main',
        detached: false,
        files: [{ conflicted: false, path: 'src/a.ts', staged: false, unstaged: true, untracked: false }],
        removed: 0,
        staged: 0,
        unstaged: 1,
        untracked: 0
      }
    })

    expect($repoChangeByPath.get().get('d:/repo/src/a.ts')).toBe('modified')
    expect(repoChangeKindForPath('d:\\Repo\\src\\a.ts').get()).toBe('modified')
  })
})

describe('P1-8: Bounded caches & activity-timer active guard', () => {
  it('evicts old procIds in agent-terminal-stream and frees on delete', () => {
    for (let i = 0; i < 80; i += 1) {
      writeAgentTerminalChunk(`proc-${i}`, `out-${i}`)
    }

    const replayedOld: string[] = []
    const unsubOld = registerAgentTerminalWriter('proc-0', chunk => replayedOld.push(chunk))
    expect(replayedOld).toEqual([])
    unsubOld()

    const replayedRecent: string[] = []
    const unsubRecent = registerAgentTerminalWriter('proc-79', chunk => replayedRecent.push(chunk))
    expect(replayedRecent).toEqual(['out-79'])
    unsubRecent()

    deleteAgentTerminalStream('proc-79')
    const afterDelete: string[] = []
    registerAgentTerminalWriter('proc-79', chunk => afterDelete.push(chunk))()
    expect(afterDelete).toEqual([])
  })

  it('caps tool-diffs, tool-view, tool-dismiss, and skips startedAt insertion when inactive', () => {
    for (let i = 0; i < 260; i += 1) {
      recordToolDiff(`tc-${i}`, `diff-${i}`)
    }
    expect($toolInlineDiff('tc-0').get()).toBe('')
    expect($toolInlineDiff('tc-259').get()).toBe('diff-259')

    for (let i = 0; i < 280; i += 1) {
      setToolDisclosureOpen(`td-${i}`, true)
    }
    expect(Object.keys($toolDisclosureStates.get()).length).toBeLessThanOrEqual(240)
    expect($anyToolDisclosureOpen(['td-279']).get()).toBe(true)

    for (let i = 0; i < 520; i += 1) {
      dismissToolRow(`row-${i}`)
    }
    expect($toolRowDismissed('row-0').get()).toBe(false)
    expect($toolRowDismissed('row-519').get()).toBe(true)

    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'))
    function InactiveProbe() {
      const s = useElapsedSeconds(false, 'historical-never-started')
      return <span data-testid="inactive-s">{s}</span>
    }
    const { unmount } = render(<InactiveProbe />)
    unmount()
    act(() => {
      vi.advanceTimersByTime(5_000)
    })
    function ActiveProbe() {
      const s = useElapsedSeconds(true, 'historical-never-started')
      return <span data-testid="active-s">{s}</span>
    }
    render(<ActiveProbe />)
    expect(screen.getByTestId('active-s').textContent).toBe('0')
  })
})

describe('P1-13 & P1-14: Timeline non-sticky target & VirtualSessionList compact/overflow guard', () => {
  it('resolves non-sticky turn-pair ancestor over sticky user message node', () => {
    document.body.innerHTML = `
      <div data-slot="aui_turn-pair" id="turn-pair">
        <div data-message-id="m-1" id="msg-sticky"></div>
      </div>
    `
    const msg = document.getElementById('msg-sticky')!
    expect(messageLayoutElement(msg)?.id).toBe('turn-pair')
  })

  it('strips compact:* and overflow-* overrides on VirtualSessionList scroller', () => {
    const { container } = render(
      <VirtualSessionList
        activeSessionId={null}
        className="max-h-[50vh] overflow-visible compact:max-h-none compact:overflow-visible"
        onArchiveSession={vi.fn()}
        onDeleteSession={vi.fn()}
        onResumeSession={vi.fn()}
        onTogglePin={vi.fn()}
        pinned
        rows={[]}
        sortable={false}
        workingSessionIdSet={new Set()}
      />
    )
    const scroller = container.firstElementChild!
    expect(scroller.className).toContain('overflow-y-auto')
    expect(scroller.className).not.toContain('overflow-visible')
    expect(scroller.className).not.toContain('compact:')
  })
})

describe('P2-15 & P2-16: useResizeObserver co-observers/conditional refs & files/ipc cache eviction', () => {
  it('delivers cached initial entry to co-observers and observes conditionally mounted refs', () => {
    const rafQueue: FrameRequestCallback[] = []
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      rafQueue.push(cb)
      return rafQueue.length
    })
    vi.stubGlobal('cancelAnimationFrame', vi.fn())

    let roCb!: ResizeObserverCallback
    const observed: Element[] = []
    class FakeRO {
      constructor(cb: ResizeObserverCallback) {
        roCb = cb
      }
      observe(el: Element) {
        observed.push(el)
      }
      unobserve() {}
      disconnect() {}
    }
    vi.stubGlobal('ResizeObserver', FakeRO)

    const el = document.createElement('div')
    const sharedRef = { current: el }
    const cb1 = vi.fn()
    const cb2 = vi.fn()

    function First() {
      useResizeObserver(cb1, sharedRef)
      return null
    }
    function Second() {
      useResizeObserver(cb2, sharedRef)
      return null
    }

    render(<First />)
    expect(observed).toEqual([el])
    roCb([{ target: el } as unknown as ResizeObserverEntry], {} as ResizeObserver)
    expect(cb1).toHaveBeenCalledTimes(1)

    render(<Second />)
    while (rafQueue.length) {
      rafQueue.shift()!(0)
    }
    expect(cb2).toHaveBeenCalledTimes(1)

    // Conditional ref mount: null on initial render, Element on rerender.
    const condRef: { current: HTMLDivElement | null } = { current: null }
    const condCb = vi.fn()
    function Conditional({ ready }: { ready: boolean }) {
      useResizeObserver(condCb, condRef)
      return ready ? <div ref={node => { condRef.current = node }} /> : null
    }
    const { rerender } = render(<Conditional ready={false} />)
    expect(observed.length).toBe(1)
    rerender(<Conditional ready={true} />)
    expect(observed.length).toBe(2)
  })

  it('prefix-evicts nested .gitignore caches and drops rejected gitRoot promises', async () => {
    const gitRoot = vi
      .fn()
      .mockRejectedValueOnce(new Error('transient'))
      .mockResolvedValue('/repo')
    const readDir = vi.fn(async (dir: string) => ({
      entries: dir.endsWith('src')
        ? [
            { isDirectory: false, name: '.gitignore', path: `${dir}/.gitignore` },
            { isDirectory: false, name: 'a.ts', path: `${dir}/a.ts` }
          ]
        : [{ isDirectory: true, name: 'src', path: `${dir}/src` }]
    }))
    const readFileDataUrl = vi.fn(async () => 'data:text/plain,*.log')

    window.hermesDesktop = {
      gitRoot,
      readDir,
      readFileDataUrl
    } as never

    clearProjectDirCache()
    await expect(readProjectDir('/repo/src', '/repo')).rejects.toThrow('transient')
    // Rejected promise was evicted, so retry succeeds.
    await readProjectDir('/repo/src', '/repo')
    expect(readFileDataUrl).toHaveBeenCalledTimes(1)

    // Subsequent read hits cache.
    await readProjectDir('/repo/src', '/repo')
    expect(readFileDataUrl).toHaveBeenCalledTimes(1)

    // Prefix-evict from root clears nested `/repo/src` .gitignore cache.
    clearProjectDirCache('/repo')
    await readProjectDir('/repo/src', '/repo')
    expect(readFileDataUrl).toHaveBeenCalledTimes(2)
  })
})
