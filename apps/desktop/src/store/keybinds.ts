import { atom, computed } from 'nanostores'

import { getAreaVersionAtom } from '@/contrib/registry'
import {
  allKeybindActions,
  defaultBindings,
  keybindAction,
  type KeybindBindings,
  KEYBINDS_AREA
} from '@/lib/keybinds/actions'
import { canonicalizeCombo } from '@/lib/keybinds/combo'
import { arraysEqual, persistString, storedString } from '@/lib/storage'

const $keybindsAreaVersion = getAreaVersionAtom(KEYBINDS_AREA)

const STORAGE_KEY = 'hermes.desktop.keybinds'

// The user's raw stored overrides. Kept verbatim so an action CONTRIBUTED
// after module init (plugins register late) still resolves its saved rebind —
// `bindingsFor` consults this before falling back to shipped defaults.
function readStoredOverrides(): Record<string, string[]> {
  const raw = storedString(STORAGE_KEY)

  if (!raw) {
    return {}
  }

  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>
    const out: Record<string, string[]> = {}

    for (const [id, value] of Object.entries(parsed)) {
      if (Array.isArray(value)) {
        out[id] = value.filter((combo): combo is string => typeof combo === 'string')
      }
    }

    return out
  } catch {
    // Corrupt storage falls back to defaults.
    return {}
  }
}

const storedOverrides = readStoredOverrides()

// Defaults overlaid with the user's stored overrides. Actions added in a later
// release pick up their shipped default; late-registered or temporarily
// disabled contributed actions keep their saved entries in `storedOverrides`
// and resolve via `bindingsFor`.
function loadBindings(): KeybindBindings {
  const base = defaultBindings()

  for (const id of Object.keys(base)) {
    if (Object.hasOwn(storedOverrides, id)) {
      base[id] = [...storedOverrides[id]!]
    }
  }

  return base
}

// Persist only the actions whose combos differ from their shipped default, so
// changing a default never gets shadowed by a stored snapshot. Stored overrides
// for actions that have not registered yet (e.g. late-loaded or disabled
// plugins) are preserved verbatim rather than dropped on startup or unrelated
// edits.
function persistBindings(bindings: KeybindBindings): void {
  const defaults = defaultBindings()
  const diff: KeybindBindings = {}
  const registeredIds = new Set<string>()

  for (const action of allKeybindActions()) {
    registeredIds.add(action.id)
    const current = bindingsFor(action.id, bindings)

    if (!arraysEqual(current, defaults[action.id] ?? [])) {
      diff[action.id] = [...current]
    }
  }

  for (const [id, combos] of Object.entries(storedOverrides)) {
    if (!registeredIds.has(id)) {
      diff[id] = [...combos]
    }
  }

  persistString(STORAGE_KEY, JSON.stringify(diff))
}

export const $bindings = atom<KeybindBindings>(loadBindings())

// Listen (not subscribe) so boot never rewrites storage before late plugins
// register their contributed actions.
$bindings.listen(persistBindings)

/** Live combos for an action: explicit binding → stored override → default. */
export function bindingsFor(id: string, bindings: KeybindBindings = $bindings.get()): string[] {
  if (Object.hasOwn(bindings, id) && bindings[id] !== undefined) {
    return bindings[id]!
  }

  if (Object.hasOwn(storedOverrides, id) && storedOverrides[id] !== undefined) {
    return storedOverrides[id]!
  }

  return [...(keybindAction(id)?.defaults ?? [])]
}

// Reverse lookup combo → actionId for dispatch. First action wins on conflict;
// the panel/edit overlay surface conflicts so users can resolve them. Keys go
// through `canonicalizeCombo` so a `ctrl+…` binding resolves everywhere.
// Recomputes only on `keybinds` area mutations so pane/title churn never rebuilds it.
export const $comboIndex = computed([$bindings, $keybindsAreaVersion], bindings => {
  const index = new Map<string, string>()

  for (const action of allKeybindActions()) {
    for (const combo of bindingsFor(action.id, bindings)) {
      const key = canonicalizeCombo(combo)

      if (!index.has(key)) {
        index.set(key, action.id)
      }
    }
  }

  return index
})

export function setBinding(actionId: string, combos: string[]): void {
  const action = keybindAction(actionId)

  if (!action) {
    return
  }

  const next = [...combos]

  if (arraysEqual(next, [...action.defaults])) {
    delete storedOverrides[actionId]
  } else {
    storedOverrides[actionId] = next
  }

  $bindings.set({ ...$bindings.get(), [actionId]: next })
}

export function resetBinding(actionId: string): void {
  const action = keybindAction(actionId)

  if (!action) {
    return
  }

  delete storedOverrides[actionId]
  $bindings.set({ ...$bindings.get(), [actionId]: [...action.defaults] })
}

export function resetAllBindings(): void {
  for (const id of Object.keys(storedOverrides)) {
    delete storedOverrides[id]
  }

  $bindings.set(defaultBindings())
}

// Other actions that already use `combo` (excluding `actionId` itself).
export function conflictsFor(actionId: string, combo: string): string[] {
  const bindings = $bindings.get()
  const target = canonicalizeCombo(combo)

  return allKeybindActions()
    .map(action => action.id)
    .filter(id => id !== actionId && bindingsFor(id, bindings).some(c => canonicalizeCombo(c) === target))
}

// ── Capture ─────────────────────────────────────────────────────────────────
// `$capture` is the action currently listening for its next keypress (a panel
// row armed for rebinding). Session-only — never persisted.

export const $capture = atom<string | null>(null)

export function beginCapture(actionId: string): void {
  $capture.set(actionId)
}

export function endCapture(): void {
  $capture.set(null)
}
