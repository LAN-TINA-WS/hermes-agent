import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { $preferredMicDeviceId, buildMicAudioConstraints, setPreferredMicDeviceId } from '@/store/microphone'
import { resetWakeWordState } from '@/store/wake-word'
import type { HermesConfigRecord } from '@/types/hermes'

import { VoiceWakeSettings } from './voice-wake-settings'

vi.mock('@/hermes', () => ({
  saveHermesConfig: vi.fn(async () => ({ ok: true }))
}))

describe('microphone store & VoiceWakeSettings', () => {
  beforeEach(() => {
    setPreferredMicDeviceId('')
    resetWakeWordState()
  })

  afterEach(() => {
    cleanup()
    setPreferredMicDeviceId('')
    resetWakeWordState()
    vi.restoreAllMocks()
  })

  it('builds ideal deviceId constraints when a preferred microphone is chosen', () => {
    expect(buildMicAudioConstraints({ echoCancellation: true })).toEqual({ echoCancellation: true })

    setPreferredMicDeviceId('mic-p3-pro')
    expect($preferredMicDeviceId.get()).toBe('mic-p3-pro')
    expect(buildMicAudioConstraints({ echoCancellation: true })).toEqual({
      echoCancellation: true,
      deviceId: { ideal: 'mic-p3-pro' }
    })
  })

  it('renders sherpa Chinese/English wake phrase editor and updates config draft', () => {
    const onUpdateConfig = vi.fn()

    const config = {
      wake_word: {
        enabled: false,
        provider: 'sherpa',
        phrase: 'hey hermes',
        sensitivity: 0.6,
        sherpa: { language: 'auto' }
      }
    } as unknown as HermesConfigRecord

    render(<VoiceWakeSettings config={config} onUpdateConfig={onUpdateConfig} />)

    const phraseInput = screen.getByDisplayValue('hey hermes')
    fireEvent.change(phraseInput, { target: { value: '你好星猫' } })

    expect(onUpdateConfig).toHaveBeenCalledWith(
      expect.objectContaining({
        wake_word: expect.objectContaining({
          phrase: '你好星猫'
        })
      })
    )
  })
})
