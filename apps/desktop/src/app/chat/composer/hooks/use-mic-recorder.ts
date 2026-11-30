import { useEffect, useRef, useState } from 'react'

import { buildMicAudioConstraints } from '@/store/microphone'

type BrowserAudioContext = typeof AudioContext

export interface MicRecorderOptions {
  onLevel?: (level: number) => void
  onError?: (error: Error) => void
  onSilence?: () => void
  silenceLevel?: number
  silenceMs?: number
  idleSilenceMs?: number
}

export interface MicRecording {
  audio: Blob
  durationMs: number
  heardSpeech: boolean
}

export interface MicRecorderErrorCopy {
  microphoneAccessDenied: string
  microphoneConstraintsUnsupported: string
  microphoneInUse: string
  microphonePermissionDenied: string
  microphoneStartFailed: string
  microphoneUnsupported: string
  noMicrophone: string
}

interface MicRecorderHandle {
  start: (options?: MicRecorderOptions) => Promise<void>
  stop: () => Promise<MicRecording | null>
  cancel: () => void
}

function micError(error: unknown, copy: MicRecorderErrorCopy): Error {
  const name = error instanceof DOMException ? error.name : ''

  if (name === 'NotAllowedError' || name === 'SecurityError') {
    return new Error(copy.microphonePermissionDenied)
  }

  if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
    return new Error(copy.noMicrophone)
  }

  if (name === 'NotReadableError' || name === 'TrackStartError') {
    return new Error(copy.microphoneInUse)
  }

  if (name === 'OverconstrainedError') {
    return new Error(copy.microphoneConstraintsUnsupported)
  }

  if (error instanceof Error) {
    return error
  }

  return new Error(copy.microphoneStartFailed)
}

export function useMicRecorder(copy: MicRecorderErrorCopy): {
  handle: MicRecorderHandle
  level: number
  recording: boolean
} {
  const [level, setLevel] = useState(0)
  const [recording, setRecording] = useState(false)

  const recorderRef = useRef<MediaRecorder | null>(null)
  const streamRef = useRef<MediaStream | null>(null)
  const chunksRef = useRef<Blob[]>([])
  const audioContextRef = useRef<AudioContext | null>(null)
  const meterIntervalRef = useRef<number | null>(null)
  const startedAtRef = useRef(0)
  const heardSpeechRef = useRef(false)
  const silenceTriggeredRef = useRef(false)
  const silenceStartedAtRef = useRef<number | null>(null)
  const stopResolverRef = useRef<((recording: MicRecording | null) => void) | null>(null)
  const mountedRef = useRef(true)
  const startGenRef = useRef(0)
  const startingRef = useRef(false)

  const cleanup = () => {
    if (meterIntervalRef.current !== null) {
      window.clearInterval(meterIntervalRef.current)
      meterIntervalRef.current = null
    }

    const audioContext = audioContextRef.current
    audioContextRef.current = null

    if (audioContext) {
      void audioContext.close().catch(() => undefined)
    }

    const recorder = recorderRef.current
    recorderRef.current = null

    if (recorder) {
      recorder.ondataavailable = null
      recorder.onerror = null
      recorder.onstop = null

      if (recorder.state !== 'inactive') {
        try {
          recorder.stop()
        } catch {
          // Ignore stop errors during teardown.
        }
      }
    }

    streamRef.current?.getTracks().forEach(track => track.stop())
    streamRef.current = null
    silenceTriggeredRef.current = false

    if (mountedRef.current) {
      setLevel(0)
      setRecording(false)
    }
  }

  // eslint-disable-next-line no-restricted-syntax -- lifecycle mounted flag, not an atom mirror
  useEffect(() => {
    mountedRef.current = true

    return () => {
      mountedRef.current = false
      startGenRef.current += 1
      startingRef.current = false
      const resolver = stopResolverRef.current
      stopResolverRef.current = null
      cleanup()
      resolver?.(null)
    }
  }, [])

  const startMeter = (stream: MediaStream, options: MicRecorderOptions) => {
    const audioWindow = window as Window & { webkitAudioContext?: BrowserAudioContext }
    const AudioContextCtor = window.AudioContext || audioWindow.webkitAudioContext

    if (!AudioContextCtor) {
      return
    }

    let audioContext: AudioContext | null = null

    try {
      audioContext = new AudioContextCtor()

      if (audioContext.state === 'suspended') {
        void audioContext.resume().catch(() => undefined)
      }

      const analyser = audioContext.createAnalyser()
      const source = audioContext.createMediaStreamSource(stream)

      analyser.fftSize = 256
      const data = new Uint8Array(analyser.fftSize)

      source.connect(analyser)
      audioContextRef.current = audioContext

      const tick = () => {
        if (!mountedRef.current || audioContextRef.current !== audioContext) {
          if (meterIntervalRef.current !== null) {
            window.clearInterval(meterIntervalRef.current)
            meterIntervalRef.current = null
          }

          return
        }

        analyser.getByteTimeDomainData(data)

        let sum = 0

        for (const value of data) {
          const centered = value - 128
          sum += centered * centered
        }

        const rms = Math.sqrt(sum / data.length)
        const normalized = Math.min(1, rms / 42)
        const now = Date.now()

        setLevel(normalized)
        options.onLevel?.(normalized)

        const speechThreshold = options.silenceLevel ?? 0
        const silenceMs = options.silenceMs ?? 0
        const idleSilenceMs = options.idleSilenceMs ?? 0

        if (speechThreshold > 0 && options.onSilence && !silenceTriggeredRef.current) {
          if (normalized >= speechThreshold) {
            heardSpeechRef.current = true
            silenceStartedAtRef.current = null
          } else if (heardSpeechRef.current && silenceMs > 0) {
            silenceStartedAtRef.current ??= now

            if (now - silenceStartedAtRef.current >= silenceMs) {
              silenceTriggeredRef.current = true

              if (meterIntervalRef.current !== null) {
                window.clearInterval(meterIntervalRef.current)
                meterIntervalRef.current = null
              }

              options.onSilence()

              return
            }
          } else if (!heardSpeechRef.current && idleSilenceMs > 0 && now - startedAtRef.current >= idleSilenceMs) {
            silenceTriggeredRef.current = true

            if (meterIntervalRef.current !== null) {
              window.clearInterval(meterIntervalRef.current)
              meterIntervalRef.current = null
            }

            options.onSilence()

            return
          }
        }
      }

      tick()

      if (mountedRef.current && !silenceTriggeredRef.current && audioContextRef.current === audioContext) {
        meterIntervalRef.current = window.setInterval(tick, 50)
      }
    } catch {
      if (audioContext) {
        void audioContext.close().catch(() => undefined)

        if (audioContextRef.current === audioContext) {
          audioContextRef.current = null
        }
      }

      if (mountedRef.current) {
        setLevel(0)
      }
    }
  }

  const start: MicRecorderHandle['start'] = async (options = {}) => {
    if (recorderRef.current || startingRef.current) {
      return
    }

    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
      throw new Error(copy.microphoneUnsupported)
    }

    const gen = ++startGenRef.current
    startingRef.current = true
    const isStale = () => !mountedRef.current || gen !== startGenRef.current

    try {
      const permitted = await window.hermesDesktop?.requestMicrophoneAccess?.()

      if (isStale()) {
        return
      }

      if (permitted === false) {
        throw new Error(copy.microphoneAccessDenied)
      }

      let stream: MediaStream

      try {
        stream = await navigator.mediaDevices.getUserMedia({
          audio: buildMicAudioConstraints({ echoCancellation: true, noiseSuppression: true })
        })
      } catch (error) {
        if (isStale()) {
          return
        }

        throw micError(error, copy)
      }

      if (isStale()) {
        stream.getTracks().forEach(track => track.stop())

        return
      }

      const mimeType =
        ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus', 'audio/ogg', 'audio/wav'].find(
          type => MediaRecorder.isTypeSupported(type)
        ) ?? ''

      let recorder: MediaRecorder

      try {
        recorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined)
      } catch (error) {
        stream.getTracks().forEach(track => track.stop())
        throw micError(error, copy)
      }

      chunksRef.current = []
      streamRef.current = stream
      recorderRef.current = recorder
      heardSpeechRef.current = false
      silenceTriggeredRef.current = false
      silenceStartedAtRef.current = null
      startedAtRef.current = Date.now()

      recorder.ondataavailable = event => {
        if (event.data.size > 0) {
          chunksRef.current.push(event.data)
        }
      }

      recorder.onstop = () => {
        const chunks = chunksRef.current
        const recordingType = recorder.mimeType || mimeType || 'audio/webm'
        const durationMs = Date.now() - startedAtRef.current
        const heardSpeech = heardSpeechRef.current

        chunksRef.current = []
        cleanup()

        const resolver = stopResolverRef.current
        stopResolverRef.current = null

        if (!chunks.length) {
          resolver?.(null)

          return
        }

        resolver?.({
          audio: new Blob(chunks, { type: recordingType }),
          durationMs,
          heardSpeech
        })
      }

      recorder.onerror = event => {
        const error = micError((event as Event & { error?: unknown }).error, copy)
        const resolver = stopResolverRef.current
        stopResolverRef.current = null
        cleanup()
        options.onError?.(error)
        resolver?.(null)
      }

      try {
        recorder.start()
      } catch (error) {
        cleanup()
        throw micError(error, copy)
      }

      if (mountedRef.current) {
        setRecording(true)
      }

      startMeter(stream, options)
    } finally {
      if (gen === startGenRef.current) {
        startingRef.current = false
      }
    }
  }

  const stop: MicRecorderHandle['stop'] = () =>
    new Promise<MicRecording | null>(resolve => {
      startGenRef.current += 1
      startingRef.current = false
      const recorder = recorderRef.current

      if (!recorder || recorder.state === 'inactive') {
        cleanup()
        resolve(null)

        return
      }

      stopResolverRef.current = resolve
      recorder.stop()
    })

  const cancel: MicRecorderHandle['cancel'] = () => {
    startGenRef.current += 1
    startingRef.current = false
    const resolver = stopResolverRef.current
    stopResolverRef.current = null

    cleanup()
    resolver?.(null)
  }

  const handle: MicRecorderHandle = { start, stop, cancel }

  return { handle, level, recording }
}
