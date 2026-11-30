import { useEffect, useRef, useState } from 'react'

import { deleteEnvVar, getEnvVars, revealEnvVar, setEnvVar } from '@/hermes'
import { useI18n } from '@/i18n'
import { type IconComponent } from '@/lib/icons'
import { notify, notifyError } from '@/store/notifications'
import type { EnvVarInfo } from '@/types/hermes'

import { useOnProfileSwitch } from '../hooks/use-on-profile-switch'

import { asText, includesQuery, redactedValue, withoutKey } from './helpers'
import { Pill } from './primitives'
import type { EnvRowProps } from './types'

// Shared filter used by every credential surface (Providers + Keys pages):
// category gate first, then a free-text match across key name + description.
export function filterEnv(info: EnvVarInfo, key: string, q: string, cat: string, extra?: string): boolean {
  if (asText(info.category) !== cat) {
    return false
  }

  if (!q) {
    return true
  }

  return (
    key.toLowerCase().includes(q) ||
    includesQuery(info.description, q) ||
    Boolean(extra && extra.toLowerCase().includes(q))
  )
}

export function SettingsCategoryHeading({ count, icon: Icon, title }: CategoryHeadingProps) {
  return (
    <div className="mb-3 flex items-center gap-2 text-[length:var(--conversation-text-font-size)] font-medium">
      <Icon className="size-4 text-muted-foreground" />
      <span>{title}</span>
      {count && <Pill>{count}</Pill>}
    </div>
  )
}

// Owns the env-var fetch + the edit/reveal/save/delete lifecycle so multiple
// credential pages (Providers, Keys) share one source of truth and one set of
// mutation handlers instead of duplicating the plumbing.
export function useEnvCredentials(): UseEnvCredentials {
  const { t } = useI18n()
  const credentials = t.settings.credentials
  const toolsets = t.settings.toolsets
  const [vars, setVars] = useState<Record<string, EnvVarInfo> | null>(null)
  const [edits, setEdits] = useState<Record<string, string>>({})
  const [revealed, setRevealed] = useState<Record<string, string>>({})
  const [saving, setSaving] = useState<string | null>(null)
  const profileEpochRef = useRef(0)
  const [reloadTick, setReloadTick] = useState(0)

  // Best-effort cleanup of a retired localStorage flag (global "Show
  // advanced" toggle) — everything in these views is configuration-level.
  useEffect(() => {
    try {
      window.localStorage.removeItem('desktop.settings.keys.show_advanced')
    } catch {
      // Ignore — old key cleanup is best-effort.
    }
  }, [])

  useOnProfileSwitch(() => {
    profileEpochRef.current += 1
    setVars(null)
    setEdits({})
    setRevealed({})
    setSaving(null)
    setReloadTick(tick => tick + 1)
  })

  useEffect(() => {
    let cancelled = false
    const epoch = profileEpochRef.current

    void (async () => {
      try {
        const next = await getEnvVars()

        if (!cancelled && profileEpochRef.current === epoch) {
          setVars(next)
        }
      } catch (err) {
        if (!cancelled && profileEpochRef.current === epoch) {
          notifyError(err, t.settings.keys.failedLoad)
        }
      }
    })()

    return () => void (cancelled = true)
    // eslint-disable-next-line react-hooks/exhaustive-deps -- load on mount and profile switch; copy is stable
  }, [reloadTick])

  function patchVar(key: string, patch: Partial<Pick<EnvVarInfo, 'is_set' | 'redacted_value'>>) {
    setVars(c => (c ? { ...c, [key]: { ...c[key], ...patch } } : c))
  }

  function clearLocalState(key: string) {
    setEdits(c => withoutKey(c, key))
    setRevealed(c => withoutKey(c, key))
  }

  async function handleSave(key: string) {
    const value = edits[key]

    if (!value) {
      return
    }

    const epoch = profileEpochRef.current
    setSaving(key)

    try {
      await setEnvVar(key, value)

      if (profileEpochRef.current !== epoch) {
        return
      }

      patchVar(key, { is_set: true, redacted_value: redactedValue(value) })
      clearLocalState(key)
      notify({ kind: 'success', title: toolsets.savedTitle, message: toolsets.savedMessage(key) })
    } catch (err) {
      if (profileEpochRef.current === epoch) {
        notifyError(err, toolsets.failedSave(key))
      }
    } finally {
      if (profileEpochRef.current === epoch) {
        setSaving(null)
      }
    }
  }

  // Direct save for a known value (no edit-state round-trip) — used by the
  // onboarding-style key form, which owns its own input. Returns a result so
  // the form can surface inline errors instead of only toasting.
  async function saveValue(key: string, value: string): Promise<{ message?: string; ok: boolean }> {
    const trimmed = value.trim()

    if (!trimmed) {
      return { message: credentials.enterValueFirst, ok: false }
    }

    const epoch = profileEpochRef.current
    setSaving(key)

    try {
      await setEnvVar(key, trimmed)

      if (profileEpochRef.current !== epoch) {
        return { ok: false }
      }

      patchVar(key, { is_set: true, redacted_value: redactedValue(trimmed) })
      clearLocalState(key)
      notify({ kind: 'success', message: toolsets.savedMessage(key), title: toolsets.savedTitle })

      return { ok: true }
    } catch (err) {
      if (profileEpochRef.current === epoch) {
        notifyError(err, toolsets.failedSave(key))
      }

      return { message: err instanceof Error ? err.message : credentials.couldNotSave, ok: false }
    } finally {
      if (profileEpochRef.current === epoch) {
        setSaving(null)
      }
    }
  }

  async function handleClear(key: string) {
    if (!window.confirm(toolsets.removeConfirm(key))) {
      return
    }

    const epoch = profileEpochRef.current
    setSaving(key)

    try {
      await deleteEnvVar(key)

      if (profileEpochRef.current !== epoch) {
        return
      }

      patchVar(key, { is_set: false, redacted_value: null })
      clearLocalState(key)
      notify({ kind: 'success', title: toolsets.removedTitle, message: toolsets.removedMessage(key) })
    } catch (err) {
      if (profileEpochRef.current === epoch) {
        notifyError(err, toolsets.failedRemove(key))
      }
    } finally {
      if (profileEpochRef.current === epoch) {
        setSaving(null)
      }
    }
  }

  async function handleReveal(key: string) {
    if (revealed[key]) {
      setRevealed(c => withoutKey(c, key))

      return
    }

    const epoch = profileEpochRef.current

    try {
      const result = await revealEnvVar(key)

      if (profileEpochRef.current === epoch) {
        setRevealed(c => ({ ...c, [key]: result.value }))
      }
    } catch (err) {
      if (profileEpochRef.current === epoch) {
        notifyError(err, toolsets.failedReveal(key))
      }
    }
  }

  return {
    saveValue,
    vars,
    rowProps: {
      edits,
      revealed,
      saving,
      setEdits,
      onSave: handleSave,
      onClear: handleClear,
      onReveal: handleReveal
    }
  }
}

interface CategoryHeadingProps {
  count?: string
  icon: IconComponent
  title: string
}

interface UseEnvCredentials {
  rowProps: Omit<EnvRowProps, 'varKey' | 'info'>
  saveValue: (key: string, value: string) => Promise<{ message?: string; ok: boolean }>
  vars: Record<string, EnvVarInfo> | null
}
