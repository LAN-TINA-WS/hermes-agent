import { atom } from 'nanostores'

const STORAGE_KEY = 'hermes.desktop.microphoneDeviceId'

function readStoredDeviceId(): string {
  try {
    return window.localStorage.getItem(STORAGE_KEY)?.trim() ?? ''
  } catch {
    return ''
  }
}

/**
 * Preferred browser/WebRTC audio input deviceId for dictation, hands-free voice
 * conversation, barge-in detection, and remote client wake capture.
 * Empty string means "follow the OS/browser default microphone".
 */
export const $preferredMicDeviceId = atom<string>(readStoredDeviceId())

export function setPreferredMicDeviceId(deviceId: string): void {
  const next = deviceId.trim()
  $preferredMicDeviceId.set(next)

  try {
    if (next) {
      window.localStorage.setItem(STORAGE_KEY, next)
    } else {
      window.localStorage.removeItem(STORAGE_KEY)
    }
  } catch {
    // Ignore storage failures in restricted contexts.
  }
}

// Keep secondary windows in sync when the user changes microphone in Settings.
if (typeof window !== 'undefined') {
  window.addEventListener('storage', event => {
    if (event.key === STORAGE_KEY) {
      $preferredMicDeviceId.set(event.newValue?.trim() ?? '')
    }
  })
}

/**
 * Merge the user's preferred microphone deviceId into getUserMedia audio
 * constraints. Uses `{ ideal }` (never `{ exact }`) so unplugging a headset
 * falls back smoothly to the system default microphone instead of throwing
 * OverconstrainedError.
 */
export function buildMicAudioConstraints(base: MediaTrackConstraints = {}): MediaTrackConstraints {
  const deviceId = $preferredMicDeviceId.get()

  return deviceId ? { ...base, deviceId: { ideal: deviceId } } : { ...base }
}

export interface BrowserAudioInputDevice {
  deviceId: string
  groupId: string
  label: string
}

/** Enumerate browser-visible audio input devices, filtering virtual aliases. */
export async function enumerateBrowserAudioInputs(): Promise<{
  devices: BrowserAudioInputDevice[]
  needsPermission: boolean
}> {
  if (typeof navigator === 'undefined' || !navigator.mediaDevices?.enumerateDevices) {
    return { devices: [], needsPermission: false }
  }

  const all = await navigator.mediaDevices.enumerateDevices()
  const inputs = all.filter(device => device.kind === 'audioinput')
  const seen = new Set<string>()
  const devices: BrowserAudioInputDevice[] = []
  let hasEmptyLabels = false

  for (const input of inputs) {
    const id = input.deviceId.trim()

    if (!id || id === 'default' || id === 'communications' || seen.has(id)) {
      continue
    }

    seen.add(id)
    const label = input.label.trim()

    if (!label) {
      hasEmptyLabels = true
    }

    devices.push({
      deviceId: id,
      groupId: input.groupId,
      label
    })
  }

  return {
    devices,
    needsPermission: inputs.length > 0 && hasEmptyLabels && devices.every(d => !d.label)
  }
}
