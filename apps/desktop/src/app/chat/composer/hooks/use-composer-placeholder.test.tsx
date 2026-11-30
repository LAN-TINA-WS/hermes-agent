import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { type I18nConfigClient, I18nProvider, type Locale, TRANSLATIONS, useI18n } from '@/i18n'
import { LOCALE_STORAGE_KEY } from '@/i18n/context'
import { browseBackward, dropBrowseState, isBrowsingHistory } from '@/store/composer-input-history'

import { useComposerPlaceholder } from './use-composer-placeholder'

function PlaceholderHarness({
  disabled = false,
  reconnecting = false,
  sessionId = null
}: {
  disabled?: boolean
  reconnecting?: boolean
  sessionId?: null | string
}) {
  const { locale, setLocale } = useI18n()
  const placeholder = useComposerPlaceholder({ disabled, reconnecting, sessionId })

  return (
    <div>
      <p data-testid="locale">{locale}</p>
      <p data-testid="placeholder">{placeholder}</p>
      <button onClick={() => void setLocale('zh')} type="button">
        to-zh
      </button>
      <button onClick={() => void setLocale('en')} type="button">
        to-en
      </button>
      <button onClick={() => void setLocale('ar')} type="button">
        to-ar
      </button>
    </div>
  )
}

describe('useComposerPlaceholder', () => {
  afterEach(() => {
    cleanup()
    window.localStorage.removeItem(LOCALE_STORAGE_KEY)
    dropBrowseState('sess-1')
    dropBrowseState('sess-2')
    vi.restoreAllMocks()
  })

  it('refreshes immediately when persisted zh locale hydrates on boot', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0)

    let resolveConfig!: (config: Record<string, unknown>) => void

    const configClient: I18nConfigClient = {
      getConfig: () =>
        new Promise(resolve => {
          resolveConfig = resolve
        }),
      saveConfig: vi.fn().mockResolvedValue({ ok: true })
    }

    render(
      <I18nProvider configClient={configClient}>
        <PlaceholderHarness sessionId="sess-1" />
      </I18nProvider>
    )

    // Initial mount before persisted config resolves starts in English.
    expect(screen.getByTestId('locale').textContent).toBe('en')
    expect(screen.getByTestId('placeholder').textContent).toBe(TRANSLATIONS.en.composer.followUpPlaceholders[0])

    // Persisted zh locale hydrates without any session switch.
    resolveConfig({ display: { language: 'zh-Hans' } })

    await waitFor(() => expect(screen.getByTestId('locale').textContent).toBe('zh'))
    expect(screen.getByTestId('placeholder').textContent).toBe(TRANSLATIONS.zh.composer.followUpPlaceholders[0])
  })

  it('switches locale cleanly across pools of different lengths without resetting input history browse state', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.6)
    browseBackward('sess-1', 'draft', ['older message'])
    expect(isBrowsingHistory('sess-1')).toBe(true)

    render(
      <I18nProvider configClient={null} initialLocale="en">
        <PlaceholderHarness sessionId="sess-1" />
      </I18nProvider>
    )

    const expectedFor = (locale: Locale) => {
      const pool = TRANSLATIONS[locale].composer.followUpPlaceholders

      return pool[Math.floor(0.6 * pool.length)]
    }

    expect(screen.getByTestId('placeholder').textContent).toBe(expectedFor('en'))

    fireEvent.click(screen.getByRole('button', { name: 'to-zh' }))
    await waitFor(() => expect(screen.getByTestId('locale').textContent).toBe('zh'))
    expect(screen.getByTestId('placeholder').textContent).toBe(expectedFor('zh'))

    // Arabic has fewer placeholder entries than English/Chinese.
    fireEvent.click(screen.getByRole('button', { name: 'to-ar' }))
    await waitFor(() => expect(screen.getByTestId('locale').textContent).toBe('ar'))
    expect(screen.getByTestId('placeholder').textContent).toBe(expectedFor('ar'))

    // Input history browse cursor was preserved across locale switches.
    expect(isBrowsingHistory('sess-1')).toBe(true)
  })

  it('keeps the new-session starter pool on null -> id persist and still translates on locale switch', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0)

    const { rerender } = render(
      <I18nProvider configClient={null} initialLocale="en">
        <PlaceholderHarness sessionId={null} />
      </I18nProvider>
    )

    expect(screen.getByTestId('placeholder').textContent).toBe(TRANSLATIONS.en.composer.newSessionPlaceholders[0])

    rerender(
      <I18nProvider configClient={null} initialLocale="en">
        <PlaceholderHarness sessionId="sess-1" />
      </I18nProvider>
    )

    // Still showing the starter pool rather than flipping to follow-up mid-stream.
    expect(screen.getByTestId('placeholder').textContent).toBe(TRANSLATIONS.en.composer.newSessionPlaceholders[0])

    fireEvent.click(screen.getByRole('button', { name: 'to-zh' }))
    await waitFor(() => expect(screen.getByTestId('locale').textContent).toBe('zh'))
    expect(screen.getByTestId('placeholder').textContent).toBe(TRANSLATIONS.zh.composer.newSessionPlaceholders[0])
  })

  it('re-rolls and resets browse state when switching to a different session', () => {
    const randomSpy = vi.spyOn(Math, 'random').mockReturnValue(0)
    browseBackward('sess-1', 'draft', ['first prompt'])
    expect(isBrowsingHistory('sess-1')).toBe(true)

    const { rerender } = render(
      <I18nProvider configClient={null} initialLocale="zh">
        <PlaceholderHarness sessionId="sess-1" />
      </I18nProvider>
    )

    expect(screen.getByTestId('placeholder').textContent).toBe(TRANSLATIONS.zh.composer.followUpPlaceholders[0])

    randomSpy.mockReturnValue(0.99)

    rerender(
      <I18nProvider configClient={null} initialLocale="zh">
        <PlaceholderHarness sessionId="sess-2" />
      </I18nProvider>
    )

    const zhFollowUp = TRANSLATIONS.zh.composer.followUpPlaceholders
    expect(screen.getByTestId('placeholder').textContent).toBe(zhFollowUp[zhFollowUp.length - 1])
    expect(isBrowsingHistory('sess-1')).toBe(false)
  })
})
