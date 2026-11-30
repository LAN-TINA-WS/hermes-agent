import { useEffect, useRef, useState } from 'react'

import { useI18n } from '@/i18n'
import { $gateway } from '@/store/gateway'
import { notify, notifyError } from '@/store/notifications'
import { $wakeWord, resumeWakeAfterVoice, stopClientCapture } from '@/store/wake-word'

import type { VoiceActivityState, VoiceStatus } from '../types'

import { useMicRecorder } from './use-mic-recorder'

interface VoiceRecorderOptions {
  maxRecordingSeconds: number
  onTranscribeAudio?: (audio: Blob) => Promise<string>
  focusInput: () => void
  onTranscript: (text: string) => void
}

export function useVoiceRecorder({
  maxRecordingSeconds,
  onTranscribeAudio,
  focusInput,
  onTranscript
}: VoiceRecorderOptions) {
  const { t } = useI18n()
  const voiceCopy = t.notifications.voice
  const { handle, level, recording } = useMicRecorder(voiceCopy)
  const [voiceStatus, setVoiceStatus] = useState<VoiceStatus>('idle')
  const [elapsedSeconds, setElapsedSeconds] = useState(0)
  const startedAtRef = useRef(0)
  const intervalRef = useRef<number | null>(null)
  const timeoutRef = useRef<number | null>(null)
  const wakePausedRef = useRef(false)
  const mountedRef = useRef(true)
  const startGenRef = useRef(0)
  const startingRef = useRef(false)
  const handleRef = useRef(handle)
  handleRef.current = handle

  const clearTimers = () => {
    if (intervalRef.current) {
      window.clearInterval(intervalRef.current)
      intervalRef.current = null
    }

    if (timeoutRef.current) {
      window.clearTimeout(timeoutRef.current)
      timeoutRef.current = null
    }
  }

  const releaseWakePause = () => {
    if (!wakePausedRef.current) {
      return
    }

    wakePausedRef.current = false
    void resumeWakeAfterVoice()
  }

  // eslint-disable-next-line no-restricted-syntax -- lifecycle mounted flag, not an atom mirror
  useEffect(() => {
    mountedRef.current = true

    return () => {
      mountedRef.current = false
      startGenRef.current += 1
      startingRef.current = false
      clearTimers()
      handleRef.current.cancel()
      releaseWakePause()
    }
  }, [])

  const stop = async () => {
    startGenRef.current += 1
    startingRef.current = false
    clearTimers()
    const result = await handle.stop()

    releaseWakePause()

    if (!mountedRef.current) {
      return
    }

    if (!result) {
      setVoiceStatus('idle')

      return
    }

    if (!onTranscribeAudio) {
      setVoiceStatus('idle')

      return
    }

    setVoiceStatus('transcribing')

    try {
      const transcript = (await onTranscribeAudio(result.audio)).trim()

      if (!mountedRef.current) {
        return
      }

      if (!transcript) {
        notify({ kind: 'warning', title: voiceCopy.noSpeechDetected, message: voiceCopy.tryRecordingAgain })
      } else {
        onTranscript(transcript)
      }
    } catch (error) {
      if (mountedRef.current) {
        notifyError(error, voiceCopy.transcriptionFailed)
      }
    } finally {
      if (mountedRef.current) {
        setVoiceStatus('idle')
        focusInput()
      }
    }
  }

  const start = async () => {
    if (startingRef.current || recording || voiceStatus !== 'idle') {
      return
    }

    if (!onTranscribeAudio) {
      notify({ kind: 'warning', title: voiceCopy.unavailable, message: voiceCopy.transcriptionUnavailable })

      return
    }

    const gen = ++startGenRef.current
    startingRef.current = true
    const isStale = () => !mountedRef.current || gen !== startGenRef.current

    try {
      if ($wakeWord.get().listening) {
        wakePausedRef.current = true
        stopClientCapture()

        try {
          await $gateway.get()?.request('wake.pause', {})
        } catch {
          // Best-effort mic yield before opening dictation capture.
        }
      }

      if (isStale()) {
        releaseWakePause()

        return
      }

      await handle.start({ onError: error => notifyError(error, voiceCopy.recordingFailed) })

      if (isStale()) {
        handle.cancel()
        releaseWakePause()

        return
      }

      startedAtRef.current = Date.now()
      setElapsedSeconds(0)
      setVoiceStatus('recording')
      intervalRef.current = window.setInterval(() => setElapsedSeconds((Date.now() - startedAtRef.current) / 1000), 250)
      const cap = Math.max(1, Math.min(Math.trunc(maxRecordingSeconds), 600))
      timeoutRef.current = window.setTimeout(() => void stop(), cap * 1000)
    } catch (error) {
      releaseWakePause()

      if (!isStale()) {
        setVoiceStatus('idle')
        notifyError(error, voiceCopy.recordingFailed)
      }
    } finally {
      if (gen === startGenRef.current) {
        startingRef.current = false
      }
    }
  }

  const dictate = () => {
    if (startingRef.current) {
      startGenRef.current += 1
      startingRef.current = false
      clearTimers()
      handle.cancel()
      releaseWakePause()
      setVoiceStatus('idle')
    } else if (recording) {
      void stop()
    } else if (voiceStatus === 'idle') {
      void start()
    }
  }

  const voiceActivityState: VoiceActivityState = {
    elapsedSeconds,
    level,
    status: voiceStatus
  }

  return { dictate, voiceActivityState, voiceStatus }
}
