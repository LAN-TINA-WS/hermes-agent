/**
 * Accent swatches and the ids the agent and the picker use for them.
 *
 * A swatch can paint differently per surface (Mono is black on light, white on
 * dark), so callers resolve an id against the rendered mode at the moment of
 * the pick. `custom:#rrggbb` names a colour that is not a swatch.
 */

import { getRuntimeI18nLocale } from '@/i18n/runtime'

export const NOUS_ACCENT = '#0053fd'

export const CUSTOM_ACCENT_PREFIX = 'custom:'

interface Swatch {
  dark: string
  id: string
  light: string
  name: string
  zh: string
  zhHant: string
}

const SWATCHES: readonly Swatch[] = [
  { id: 'mono', name: 'Mono', zh: '单色', zhHant: '單色', light: '#000000', dark: '#ffffff' },
  { id: 'green', name: 'GitHub green', zh: 'GitHub 绿', zhHant: 'GitHub 綠', light: '#2ea043', dark: '#2ea043' },
  { id: 'cyan', name: 'Cyber cyan', zh: '赛博青', zhHant: '賽博青', light: '#00d5ff', dark: '#00d5ff' },
  { id: 'nous', name: 'Nous blue', zh: 'Nous 蓝', zhHant: 'Nous 藍', light: NOUS_ACCENT, dark: NOUS_ACCENT },
  { id: 'violet', name: 'Ultraviolet', zh: '紫外紫', zhHant: '紫外紫', light: '#8a2be2', dark: '#8a2be2' },
  { id: 'pink', name: 'Barbie pink', zh: '芭比粉', zhHant: '芭比粉', light: '#e0218a', dark: '#e0218a' },
  { id: 'red', name: 'Electric red', zh: '电光红', zhHant: '電光紅', light: '#ff073a', dark: '#ff073a' },
  { id: 'orange', name: 'Safety orange', zh: '安全橙', zhHant: '安全橘', light: '#ff6a00', dark: '#ff6a00' }
]

function localizedSwatchName(swatch: Swatch): string {
  const locale = getRuntimeI18nLocale()
  if (locale === 'zh') return swatch.zh
  if (locale === 'zh-hant') return swatch.zhHant
  return swatch.name
}

export const ACCENT_SWATCH_IDS: readonly string[] = SWATCHES.map(swatch => swatch.id)

export interface AccentSwatchSpec {
  hex: string
  id: string
  name: string
}

export const accentsFor = (dark: boolean): AccentSwatchSpec[] =>
  SWATCHES.map(swatch => ({ hex: dark ? swatch.dark : swatch.light, id: swatch.id, name: localizedSwatchName(swatch) }))

/** A pick the agent or a card names: its hex on this surface and the id reported back (`null` = the theme's own). */
export interface ResolvedAccent {
  hex: null | string
  id: null | string
}

/**
 * Resolve `theme`, a swatch id, `#rrggbb` or `custom:#rrggbb` to what gets painted. Nous blue is the default
 * skin's accent, so it resolves to the theme's own (`null`), the same as `theme`. Unknown input → `undefined`.
 */
export function resolveAccentPick(value: string, dark: boolean): ResolvedAccent | undefined {
  if (value === 'theme' || value === 'nous') {
    return { hex: null, id: null }
  }

  const swatch = accentsFor(dark).find(candidate => candidate.id === value)

  if (swatch) {
    return { hex: swatch.hex, id: swatch.id }
  }

  const raw = value.startsWith(CUSTOM_ACCENT_PREFIX) ? value.slice(CUSTOM_ACCENT_PREFIX.length) : value

  if (!/^#[0-9a-f]{6}$/i.test(raw)) {
    return undefined
  }

  const hex = raw.toLowerCase()

  return hex === NOUS_ACCENT ? { hex: null, id: null } : { hex, id: `${CUSTOM_ACCENT_PREFIX}${hex}` }
}

/** The name a settled card shows for a reported accent id. */
export function accentName(id: string): string {
  const swatch = SWATCHES.find(candidate => candidate.id === id)
  return swatch ? localizedSwatchName(swatch) : id.replace(CUSTOM_ACCENT_PREFIX, '')
}
