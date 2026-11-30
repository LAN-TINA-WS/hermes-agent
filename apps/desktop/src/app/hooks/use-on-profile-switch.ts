import { useStore } from '@nanostores/react'
import { useEffect, useRef } from 'react'

import { $activeGatewayProfile } from '@/store/profile'

/** Run `onSwitch` when the active gateway profile changes — never on first
 *  mount. For dropping per-profile view state (probes, cached usage, drafts)
 *  when the backend the app talks to swaps underneath a still-mounted view. */
export function useOnProfileSwitch(onSwitch: () => void): void {
  const profile = useStore($activeGatewayProfile)
  const lastProfileRef = useRef(profile)

  // Compare against the last seen profile rather than a boolean `first` ref:
  // under React StrictMode (or concurrent effect re-invocation), a boolean ref
  // flips on pass 1 and falsely triggers `onSwitch()` on initial mount, wiping
  // cached settings drafts back to null.
  // eslint-disable-next-line no-restricted-syntax -- legitimate non-atom ref write (see eslint rule comment)
  useEffect(() => {
    if (lastProfileRef.current === profile) {
      return
    }

    lastProfileRef.current = profile
    onSwitch()
    // Fire on profile change only; onSwitch identity is intentionally ignored.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [profile])
}
