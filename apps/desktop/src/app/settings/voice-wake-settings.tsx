import { useStore } from '@nanostores/react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Separator } from '@/components/ui/separator'
import { Tip } from '@/components/ui/tooltip'
import { saveHermesConfig } from '@/hermes'
import { useI18n } from '@/i18n'
import { triggerHaptic } from '@/lib/haptics'
import { Activity, Ear, Mic, RefreshCw } from '@/lib/icons'
import { cn } from '@/lib/utils'
import { $gateway } from '@/store/gateway'
import {
  $preferredMicDeviceId,
  type BrowserAudioInputDevice,
  buildMicAudioConstraints,
  enumerateBrowserAudioInputs,
  setPreferredMicDeviceId
} from '@/store/microphone'
import { notifyError } from '@/store/notifications'
import {
  $wakeWord,
  fetchWakeInputDevices,
  refreshWakeStatus,
  restartWakeWord,
  resumeWakeAfterVoice,
  stopClientCapture,
  toggleWakeWord,
  type WakeDevicesResponse,
  type WakeNoticeCode,
  type WakeStatusResponse
} from '@/store/wake-word'
import type { HermesConfigRecord } from '@/types/hermes'

import { setHermesConfigCache } from '../hooks/use-config-record'

import { getNested, setNested } from './helpers'
import { ListRow, Pill, SettingsSection, ToggleRow } from './primitives'

const DEFAULT_SELECT_SENTINEL = '__default__'
const OWW_CUSTOM_SENTINEL = '__custom__'
const OWW_BUILTIN_MODELS = ['hey_hermes', 'hey_jarvis', 'alexa', 'hey_mycroft'] as const
const VIRTUAL_MIC_RE = /\b(todesk|virtual|vb-audio|voicemeeter|cable output|stereo mix|sound mapper)\b/i

function normalizeProvider(raw: unknown): 'openwakeword' | 'porcupine' | 'sherpa' {
  const val = String(raw ?? '')
    .trim()
    .toLowerCase()

  if (val === 'sherpa' || val === 'sherpa-onnx' || val === 'kws' || val === 'open') {
    return 'sherpa'
  }

  if (val === 'porcupine') {
    return 'porcupine'
  }

  return 'openwakeword'
}

function normalizeSherpaLang(raw: unknown): 'auto' | 'en' | 'zh' {
  const val = String(raw ?? '')
    .trim()
    .toLowerCase()

  if (val === 'zh' || val === 'zh-cn' || val === 'zh-tw' || val === 'chinese' || val === 'cn') {
    return 'zh'
  }

  if (val === 'en' || val === 'en-us' || val === 'english') {
    return 'en'
  }

  return 'auto'
}

function compactHostApi(hostapi: string): string {
  return hostapi
    .replace(/^Windows\s+/i, '')
    .replace(/^Core\s+Audio$/i, 'CoreAudio')
    .trim()
}

function isBuiltInOwwModel(model: string): boolean {
  const lower = model.trim().toLowerCase()

  return !lower || (OWW_BUILTIN_MODELS as readonly string[]).includes(lower)
}

function localizedWakeNotice(
  code: WakeNoticeCode | null,
  rawNotice: string,
  copy: {
    armingInstall: string
    clickToEnable: string
    openMicFailed: string
    ownedByOtherSurface: string
    scopedOtherSurface: string
    unavailable: string
  }
): string {
  switch (code) {
    case 'arming':
      return copy.armingInstall

    case 'client_mic_failed':
      return copy.openMicFailed

    case 'disabled':
      return copy.clickToEnable

    case 'disabled_for_surface':
      return copy.scopedOtherSurface

    case 'not_owner':

    case 'owned':
      return copy.ownedByOtherSurface

    case 'unavailable':
      return copy.unavailable

    default:
      return rawNotice
  }
}

export function VoiceWakeSettings({
  config,
  onUpdateConfig
}: {
  config: HermesConfigRecord
  onUpdateConfig: (next: HermesConfigRecord) => void
}) {
  const { t } = useI18n()
  const v = t.settings.voiceStudio
  const wake = useStore($wakeWord)
  const preferredMicId = useStore($preferredMicDeviceId)

  // Browser audio inputs (dictation / voice chat / barge-in / client wake).
  const [browserDevices, setBrowserDevices] = useState<BrowserAudioInputDevice[]>([])
  const [browserNeedsPermission, setBrowserNeedsPermission] = useState(false)
  const [refreshingDevices, setRefreshingDevices] = useState(false)

  // Backend PortAudio audio inputs (local wake-word engine).
  const [portAudioResp, setPortAudioResp] = useState<WakeDevicesResponse | null>(null)
  const [liveStatus, setLiveStatus] = useState<WakeStatusResponse | null>(null)
  const [dirtyWakeConfig, setDirtyWakeConfig] = useState(false)
  const [applyingRestart, setApplyingRestart] = useState(false)

  // Live microphone volume tester state.
  const [testingMic, setTestingMic] = useState(false)
  const [testLevel, setTestLevel] = useState(0)
  const testerCleanupRef = useRef<(() => void) | null>(null)
  const mountedRef = useRef(true)
  const micTestSeqRef = useRef(0)

  // Read wake_word fields from config draft with clean defaults.
  // Preserve untrimmed text during typing so users can enter spaces in Windows
  // device names or custom .onnx file paths; trim on blur instead.
  const wakeEnabledCfg = Boolean(getNested(config, 'wake_word.enabled') ?? wake.enabled)
  const provider = normalizeProvider(getNested(config, 'wake_word.provider'))
  const phrase = String(getNested(config, 'wake_word.phrase') ?? 'hey hermes')
  const owwModelRaw = String(getNested(config, 'wake_word.openwakeword.model') ?? 'hey_hermes')
  const owwModelTrimmed = owwModelRaw.trim()
  const owwIsBuiltin = isBuiltInOwwModel(owwModelTrimmed)
  const [owwCustomMode, setOwwCustomMode] = useState(!owwIsBuiltin)
  const sherpaLang = normalizeSherpaLang(getNested(config, 'wake_word.sherpa.language'))
  const porcupineKeyword = String(getNested(config, 'wake_word.porcupine.keyword') ?? 'jarvis')
  const porcupineModelPath = String(getNested(config, 'wake_word.porcupine.model_path') ?? '')
  const inputDeviceCfg = getNested(config, 'wake_word.input_device')

  const inputDeviceValue = inputDeviceCfg === null || inputDeviceCfg === undefined ? '' : String(inputDeviceCfg)
  const inputDeviceTrimmed = inputDeviceValue.trim()

  const sensitivityRaw = Number(getNested(config, 'wake_word.sensitivity') ?? 0.6)
  const sensitivity = Number.isFinite(sensitivityRaw) ? Math.min(0.95, Math.max(0.1, sensitivityRaw)) : 0.6
  const startNewSession = getNested(config, 'wake_word.start_new_session') !== false

  const refreshAllDevices = useCallback(async ({ preserveErrorNotice = false } = {}) => {
    setRefreshingDevices(true)

    try {
      const skipStatusRefresh = preserveErrorNotice && !$wakeWord.get().listening && Boolean($wakeWord.get().notice)

      const [browserRes, paRes, statusRes] = await Promise.all([
        enumerateBrowserAudioInputs(),
        fetchWakeInputDevices(),
        skipStatusRefresh ? Promise.resolve(null) : refreshWakeStatus()
      ])

      if (!mountedRef.current) {
        return
      }

      setBrowserDevices(browserRes.devices)
      setBrowserNeedsPermission(browserRes.needsPermission)
      setPortAudioResp(paRes)

      if (statusRes !== null) {
        setLiveStatus(statusRes)
      }
    } finally {
      if (mountedRef.current) {
        setRefreshingDevices(false)
      }
    }
  }, [])

  // eslint-disable-next-line no-restricted-syntax -- mount guard ref, not an atom mirror
  useEffect(() => {
    mountedRef.current = true
    void refreshAllDevices()

    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.addEventListener) {
      return () => {
        mountedRef.current = false
      }
    }

    const handleDeviceChange = () => {
      void refreshAllDevices()
    }

    navigator.mediaDevices.addEventListener('devicechange', handleDeviceChange)

    return () => {
      mountedRef.current = false
      navigator.mediaDevices.removeEventListener('devicechange', handleDeviceChange)
    }
  }, [refreshAllDevices])

  const stopMicTest = useCallback(() => {
    micTestSeqRef.current += 1
    testerCleanupRef.current?.()
    testerCleanupRef.current = null

    if (mountedRef.current) {
      setTestingMic(false)
      setTestLevel(0)
    }
  }, [])

  useEffect(() => stopMicTest, [stopMicTest])

  const startMicTest = useCallback(async () => {
    stopMicTest()
    const seq = ++micTestSeqRef.current

    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
      notifyError(new Error(t.settings.misc.getUserMediaUnavailable), v.micTestFailed)

      return
    }

    const pausedWake = $wakeWord.get().listening

    if (pausedWake) {
      stopClientCapture()

      try {
        await $gateway.get()?.request('wake.pause', {})
      } catch {
        // Best-effort pause while probing mic level.
      }
    }

    if (!mountedRef.current || micTestSeqRef.current !== seq) {
      if (pausedWake) {
        void resumeWakeAfterVoice()
      }

      return
    }

    let stream: MediaStream | null = null
    let ctx: AudioContext | null = null
    let rafId = 0

    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: buildMicAudioConstraints({ echoCancellation: true, noiseSuppression: true }),
        video: false
      })

      if (!mountedRef.current || micTestSeqRef.current !== seq) {
        stream.getTracks().forEach(track => track.stop())

        if (pausedWake) {
          void resumeWakeAfterVoice()
        }

        return
      }

      const AudioContextCtor =
        window.AudioContext || (window as Window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext

      ctx = AudioContextCtor ? new AudioContextCtor() : null
      const analyser = ctx ? ctx.createAnalyser() : null

      if (ctx && analyser) {
        if (ctx.state === 'suspended') {
          void ctx.resume().catch(() => undefined)
        }

        analyser.fftSize = 256
        ctx.createMediaStreamSource(stream).connect(analyser)
        const buf = new Uint8Array(analyser.fftSize)

        const tick = () => {
          if (!mountedRef.current || micTestSeqRef.current !== seq) {
            return
          }

          analyser.getByteTimeDomainData(buf)
          let sumSq = 0

          for (const sample of buf) {
            const norm = (sample - 128) / 128
            sumSq += norm * norm
          }

          const rms = Math.sqrt(sumSq / buf.length)
          setTestLevel(Math.min(1, rms * 4.2))
          rafId = window.requestAnimationFrame(tick)
        }

        rafId = window.requestAnimationFrame(tick)
      }

      const activeStream = stream
      const activeCtx = ctx

      testerCleanupRef.current = () => {
        if (rafId) {
          window.cancelAnimationFrame(rafId)
          rafId = 0
        }

        activeStream.getTracks().forEach(track => track.stop())
        void activeCtx?.close().catch(() => undefined)

        if (pausedWake) {
          void resumeWakeAfterVoice()
        }
      }

      setTestingMic(true)

      // Opening the mic also unlocks browser device labels if they were hidden.
      if (browserNeedsPermission) {
        void refreshAllDevices()
      }
    } catch (err) {
      if (rafId) {
        window.cancelAnimationFrame(rafId)
      }

      stream?.getTracks().forEach(track => track.stop())
      void ctx?.close().catch(() => undefined)

      if (pausedWake) {
        void resumeWakeAfterVoice()
      }

      if (mountedRef.current && micTestSeqRef.current === seq) {
        notifyError(err, v.micTestFailed)
      }
    }
  }, [browserNeedsPermission, refreshAllDevices, stopMicTest, t.settings.misc.getUserMediaUnavailable, v.micTestFailed])

  const unlockBrowserDeviceNames = useCallback(async () => {
    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
      return
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false })
      stream.getTracks().forEach(track => track.stop())
      await refreshAllDevices()
    } catch (err) {
      notifyError(err, v.micTestFailed)
    }
  }, [refreshAllDevices, v.micTestFailed])

  const patchWakeFields = useCallback(
    (patches: Array<[string, unknown]>) => {
      const next = patches.reduce<HermesConfigRecord>((acc, [path, value]) => setNested(acc, path, value), config)
      onUpdateConfig(next)
      setDirtyWakeConfig(true)
    },
    [config, onUpdateConfig]
  )

  const patchWakeField = useCallback(
    (path: string, value: unknown) => {
      patchWakeFields([[path, value]])
    },
    [patchWakeFields]
  )

  const applyAndRestartWake = useCallback(async () => {
    setApplyingRestart(true)

    try {
      const saved = await saveHermesConfig(config)

      if (saved.ok) {
        setHermesConfigCache(config)
      }

      await restartWakeWord()
      setDirtyWakeConfig(false)
      await refreshAllDevices({ preserveErrorNotice: true })
    } catch (err) {
      notifyError(err, t.settings.config.autosaveFailed)
    } finally {
      setApplyingRestart(false)
    }
  }, [config, refreshAllDevices, t.settings.config.autosaveFailed])

  const handleToggleWakeEnabled = useCallback(
    async (checked: boolean) => {
      const next = setNested(config, 'wake_word.enabled', checked)
      onUpdateConfig(next)

      // Flush config first so any edited phrase/device/provider is saved before arming.
      try {
        const saved = await saveHermesConfig(next)

        if (saved.ok) {
          setHermesConfigCache(next)
        }
      } catch {
        // Autosave will still retry if needed.
      }

      if (checked !== wake.listening) {
        await toggleWakeWord()
      }

      setDirtyWakeConfig(false)
      await refreshAllDevices({ preserveErrorNotice: true })
    },
    [config, onUpdateConfig, refreshAllDevices, wake.listening]
  )

  const portAudioDevices = portAudioResp?.devices ?? null
  const currentDeviceInfo = portAudioResp?.current ?? liveStatus?.input_device
  const currentDeviceName = currentDeviceInfo?.name?.trim() ?? ''
  const currentDeviceHostApi = currentDeviceInfo?.hostapi ? compactHostApi(currentDeviceInfo.hostapi) : ''

  const currentDeviceLabel = currentDeviceName
    ? `${currentDeviceName}${currentDeviceHostApi ? ` (${currentDeviceHostApi})` : ''}`
    : ''

  const looksVirtualDefault = !inputDeviceTrimmed && Boolean(currentDeviceName) && VIRTUAL_MIC_RE.test(currentDeviceName)

  const selectedBrowserSelectValue = useMemo(() => {
    if (!preferredMicId) {
      return DEFAULT_SELECT_SENTINEL
    }

    return browserDevices.some(d => d.deviceId === preferredMicId) ? preferredMicId : DEFAULT_SELECT_SENTINEL
  }, [browserDevices, preferredMicId])

  const selectedPortAudioSelectValue = inputDeviceTrimmed || DEFAULT_SELECT_SENTINEL

  const wakeNoticeText = localizedWakeNotice(wake.noticeCode, wake.notice, t.storeNotices.wakeWord)

  const wakeStatusPill = wake.pending || applyingRestart
    ? { label: applyingRestart ? v.restarting : v.statusPending, tone: 'muted' as const }
    : liveStatus?.audio_silent
      ? { label: v.statusSilent, tone: 'warn' as const }
      : wake.listening
        ? { label: v.statusListening, tone: 'primary' as const }
        : { label: v.statusOff, tone: 'muted' as const }

  return (
    <div className="mb-4">
      <SettingsSection
        aside={
          <Tip label={v.refreshDevices}>
            <Button
              aria-label={v.refreshDevices}
              disabled={refreshingDevices}
              onClick={() => {
                triggerHaptic('selection')
                void refreshAllDevices()
              }}
              size="sm"
              type="button"
              variant="ghost"
            >
              <RefreshCw className={cn('size-3.5', refreshingDevices && 'animate-spin')} />
              <span className="text-[12px]">{v.refreshDevices}</span>
            </Button>
          </Tip>
        }
        icon={Mic}
        title={v.micSectionTitle}
      >
        <div className="grid gap-1">
          <ListRow
            action={
              <div className="flex flex-wrap items-center justify-end gap-2">
                <Select
                  onValueChange={val => {
                    triggerHaptic('selection')
                    setPreferredMicDeviceId(val === DEFAULT_SELECT_SENTINEL ? '' : val)

                    if (testingMic) {
                      stopMicTest()
                    }

                    const captureMode = (liveStatus?.capture ?? '').toLowerCase()

                    if (
                      $wakeWord.get().listening &&
                      (captureMode === 'client' || captureMode === 'remote' || captureMode === 'external')
                    ) {
                      void restartWakeWord()
                    }
                  }}
                  value={selectedBrowserSelectValue}
                >
                  <SelectTrigger aria-label={v.browserMicTitle} className="w-60 max-w-full" size="sm">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value={DEFAULT_SELECT_SENTINEL}>{v.systemDefaultMic}</SelectItem>
                    {browserDevices.map((dev, index) => (
                      <SelectItem key={dev.deviceId} value={dev.deviceId}>
                        {dev.label || `${v.browserMicTitle} #${index + 1}`}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                {browserNeedsPermission && (
                  <Button
                    onClick={() => void unlockBrowserDeviceNames()}
                    size="sm"
                    type="button"
                    variant="outline"
                  >
                    {v.grantMicLabel}
                  </Button>
                )}
                <Button
                  onClick={() => {
                    triggerHaptic('selection')

                    if (testingMic) {
                      stopMicTest()
                    } else {
                      void startMicTest()
                    }
                  }}
                  size="sm"
                  type="button"
                  variant={testingMic ? 'secondary' : 'outline'}
                >
                  <Activity className="size-3.5" />
                  <span>{testingMic ? v.stopTestMic : v.testMic}</span>
                </Button>
              </div>
            }
            description={
              <div className="flex flex-col gap-1.5">
                <span>{v.browserMicDesc}</span>
                {testingMic && (
                  <div className="flex items-center gap-2">
                    <div className="h-2 w-44 overflow-hidden rounded-full bg-(--ui-bg-tertiary)">
                      <div
                        className="h-full rounded-full bg-primary transition-[width] duration-75"
                        style={{ width: `${Math.max(4, Math.round(testLevel * 100))}%` }}
                      />
                    </div>
                    <span className="font-mono text-[11px] text-(--ui-text-tertiary)">
                      {Math.round(testLevel * 100)}%
                    </span>
                  </div>
                )}
              </div>
            }
            title={v.browserMicTitle}
          />

          <ListRow
            action={
              portAudioDevices ? (
                <Select
                  onValueChange={val => {
                    triggerHaptic('selection')
                    patchWakeField('wake_word.input_device', val === DEFAULT_SELECT_SENTINEL ? null : val)
                  }}
                  value={selectedPortAudioSelectValue}
                >
                  <SelectTrigger aria-label={v.wakeMicTitle} className="w-72 max-w-full" size="sm">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value={DEFAULT_SELECT_SENTINEL}>{v.wakeMicAuto}</SelectItem>
                    {inputDeviceTrimmed && !portAudioDevices.some(d => d.selector === inputDeviceTrimmed) && (
                      <SelectItem value={inputDeviceTrimmed}>{inputDeviceTrimmed}</SelectItem>
                    )}
                    {portAudioDevices.map(dev => {
                      const tags = [
                        compactHostApi(dev.hostapi),
                        dev.recommended_16k
                          ? v.wakeMicRecommended16k
                          : dev.default_samplerate > 0
                            ? `${Math.round(dev.default_samplerate / 1000)} kHz`
                            : '',
                        dev.is_default ? v.wakeMicDefaultTag : ''
                      ].filter(Boolean)

                      return (
                        <SelectItem key={`${dev.index}-${dev.selector}`} value={dev.selector}>
                          {dev.name}
                          {tags.length > 0 ? ` · ${tags.join(' · ')}` : ''}
                        </SelectItem>
                      )
                    })}
                  </SelectContent>
                </Select>
              ) : (
                <Input
                  aria-label={v.wakeMicTitle}
                  className="w-72 max-w-full"
                  onBlur={() => {
                    if (inputDeviceTrimmed !== inputDeviceValue) {
                      patchWakeField('wake_word.input_device', inputDeviceTrimmed || null)
                    }
                  }}
                  onChange={event => {
                    patchWakeField('wake_word.input_device', event.target.value || null)
                  }}
                  placeholder={v.wakeMicFallbackPlaceholder}
                  value={inputDeviceValue}
                />
              )
            }
            description={
              <div className="flex flex-col gap-1">
                <span>{v.wakeMicDesc}</span>
                {currentDeviceLabel && (
                  <span className="text-[11px] text-(--ui-text-tertiary)">
                    {v.wakeMicCurrentLabel(currentDeviceLabel)}
                  </span>
                )}
                {looksVirtualDefault && (
                  <span className="text-[11px] text-amber-700 dark:text-amber-400">
                    {v.wakeMicVirtualWarning(currentDeviceName)}
                  </span>
                )}
              </div>
            }
            title={v.wakeMicTitle}
          />
        </div>
      </SettingsSection>

      <SettingsSection
        aside={
          <div className="flex items-center gap-2">
            <Pill tone={wakeStatusPill.tone}>{wakeStatusPill.label}</Pill>
            {(wake.listening || dirtyWakeConfig) && wakeEnabledCfg && (
              <Button
                disabled={applyingRestart || wake.pending}
                onClick={() => {
                  triggerHaptic('selection')
                  void applyAndRestartWake()
                }}
                size="sm"
                type="button"
                variant={dirtyWakeConfig ? 'default' : 'outline'}
              >
                {applyingRestart ? v.restarting : v.applyRestart}
              </Button>
            )}
          </div>
        }
        icon={Ear}
        title={v.wakeSectionTitle}
      >
        <div className="grid gap-1">
          <ToggleRow
            checked={wake.listening || wakeEnabledCfg}
            description={v.enableWakeDesc}
            disabled={wake.pending || applyingRestart}
            label={v.enableWakeTitle}
            onChange={checked => void handleToggleWakeEnabled(checked)}
          />
          {wakeNoticeText && !wake.listening && wake.noticeCode !== 'disabled' && (
            <div className="-mt-1 pb-2 text-[11px] text-amber-700 dark:text-amber-400">{wakeNoticeText}</div>
          )}

          <ListRow
            action={
              <Select
                onValueChange={val => {
                  triggerHaptic('selection')
                  patchWakeField('wake_word.provider', val)
                }}
                value={provider}
              >
                <SelectTrigger aria-label={v.providerTitle} className="w-72 max-w-full" size="sm">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="openwakeword">{v.providerOpenWakeWord}</SelectItem>
                  <SelectItem value="sherpa">{v.providerSherpa}</SelectItem>
                  <SelectItem value="porcupine">{v.providerPorcupine}</SelectItem>
                </SelectContent>
              </Select>
            }
            description={v.providerDesc}
            title={v.providerTitle}
          />

          {provider === 'openwakeword' && (
            <ListRow
              action={
                <div className="flex flex-col items-end gap-2">
                  <Select
                    onValueChange={val => {
                      triggerHaptic('selection')

                      if (val === OWW_CUSTOM_SENTINEL) {
                        setOwwCustomMode(true)
                      } else {
                        setOwwCustomMode(false)
                        patchWakeFields([
                          ['wake_word.openwakeword.model', val],
                          ['wake_word.phrase', val.replace(/_/g, ' ')]
                        ])
                      }
                    }}
                    value={owwCustomMode || !owwIsBuiltin ? OWW_CUSTOM_SENTINEL : owwModelTrimmed || 'hey_hermes'}
                  >
                    <SelectTrigger aria-label={v.owwModelTitle} className="w-60 max-w-full" size="sm">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {OWW_BUILTIN_MODELS.map(modelName => (
                        <SelectItem key={modelName} value={modelName}>
                          {modelName.replace(/_/g, ' ')} ({modelName})
                        </SelectItem>
                      ))}
                      <SelectItem value={OWW_CUSTOM_SENTINEL}>{v.owwModelCustomOption}</SelectItem>
                    </SelectContent>
                  </Select>
                  {(owwCustomMode || !owwIsBuiltin) && (
                    <Input
                      aria-label={v.owwModelCustomOption}
                      className="w-72 max-w-full"
                      onBlur={() => {
                        if (owwModelTrimmed !== owwModelRaw) {
                          patchWakeField('wake_word.openwakeword.model', owwModelTrimmed)
                        }
                      }}
                      onChange={event => patchWakeField('wake_word.openwakeword.model', event.target.value)}
                      placeholder={v.owwCustomPathPlaceholder}
                      value={owwModelRaw}
                    />
                  )}
                </div>
              }
              description={v.owwModelDesc}
              title={v.owwModelTitle}
            />
          )}

          {provider === 'sherpa' && (
            <>
              <ListRow
                action={
                  <Input
                    aria-label={v.phraseTitle}
                    className="w-64 max-w-full"
                    onChange={event => patchWakeField('wake_word.phrase', event.target.value)}
                    placeholder={v.phrasePlaceholder}
                    value={phrase}
                  />
                }
                description={v.phraseDescSherpa}
                title={v.phraseTitle}
              />

              <ListRow
                action={
                  <Select
                    onValueChange={val => {
                      triggerHaptic('selection')
                      patchWakeField('wake_word.sherpa.language', val)
                    }}
                    value={sherpaLang}
                  >
                    <SelectTrigger aria-label={v.sherpaLangTitle} className="w-64 max-w-full" size="sm">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="auto">{v.sherpaLangAuto}</SelectItem>
                      <SelectItem value="zh">{v.sherpaLangZh}</SelectItem>
                      <SelectItem value="en">{v.sherpaLangEn}</SelectItem>
                    </SelectContent>
                  </Select>
                }
                description={v.sherpaLangDesc}
                title={v.sherpaLangTitle}
              />
            </>
          )}

          {provider === 'porcupine' && (
            <>
              <ListRow
                action={
                  <Input
                    aria-label={v.porcupineKeywordTitle}
                    className="w-64 max-w-full"
                    onChange={event => patchWakeField('wake_word.porcupine.keyword', event.target.value)}
                    placeholder="jarvis"
                    value={porcupineKeyword}
                  />
                }
                description={v.porcupineKeywordDesc}
                title={v.porcupineKeywordTitle}
              />

              <ListRow
                action={
                  <Input
                    aria-label={v.porcupineModelPathTitle}
                    className="w-64 max-w-full"
                    onChange={event => patchWakeField('wake_word.porcupine.model_path', event.target.value)}
                    placeholder="porcupine_params_zh.pv"
                    value={porcupineModelPath}
                  />
                }
                description={v.porcupineModelPathDesc}
                title={v.porcupineModelPathTitle}
              />

              <ListRow
                action={
                  <Input
                    aria-label={v.phraseTitle}
                    className="w-64 max-w-full"
                    onChange={event => patchWakeField('wake_word.phrase', event.target.value)}
                    placeholder={v.phrasePlaceholder}
                    value={phrase}
                  />
                }
                description={v.phraseDescLabel}
                title={v.phraseTitle}
              />
            </>
          )}

          <ListRow
            action={
              <div className="flex items-center gap-2.5">
                <span className="text-[11px] text-(--ui-text-tertiary)">{v.sensitivityLoose}</span>
                <input
                  aria-label={v.sensitivityTitle}
                  className="h-1.5 w-32 cursor-pointer accent-primary"
                  max={0.95}
                  min={0.1}
                  onChange={event => patchWakeField('wake_word.sensitivity', Number(event.target.value))}
                  step={0.05}
                  type="range"
                  value={sensitivity}
                />
                <span className="text-[11px] text-(--ui-text-tertiary)">{v.sensitivityStrict}</span>
                <span className="w-9 text-right font-mono text-[12px] text-(--ui-text-secondary)">
                  {sensitivity.toFixed(2)}
                </span>
              </div>
            }
            description={v.sensitivityDesc}
            title={v.sensitivityTitle}
          />

          <ToggleRow
            checked={startNewSession}
            description={v.startNewSessionDesc}
            label={v.startNewSessionTitle}
            onChange={checked => patchWakeField('wake_word.start_new_session', checked)}
          />
        </div>
      </SettingsSection>

      <Separator className="my-4 opacity-50" />
    </div>
  )
}
