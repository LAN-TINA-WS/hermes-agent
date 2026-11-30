import { useStore } from '@nanostores/react'

import { ModelVisibilityDialog } from '@/components/model-visibility-dialog'
import type { HermesGateway } from '@/hermes'
import { $modelVisibilityOpen, setModelVisibilityOpen } from '@/store/model-visibility'
import { $activeSessionId, $gatewayState } from '@/store/session'

interface ModelVisibilityOverlayProps {
  gateway?: HermesGateway
  onOpenProviders: () => void
  profile: string
}

export function ModelVisibilityOverlay(props: ModelVisibilityOverlayProps) {
  const open = useStore($modelVisibilityOpen)

  if (!open) {
    return null
  }

  return <ModelVisibilityOverlayInner {...props} />
}

function ModelVisibilityOverlayInner({ gateway, onOpenProviders, profile }: ModelVisibilityOverlayProps) {
  const activeSessionId = useStore($activeSessionId)
  const gatewayOpen = useStore($gatewayState) === 'open'

  if (!gatewayOpen) {
    return null
  }

  return (
    <ModelVisibilityDialog
      gw={gateway}
      onOpenChange={setModelVisibilityOpen}
      onOpenProviders={onOpenProviders}
      open
      profile={profile}
      sessionId={activeSessionId}
    />
  )
}
