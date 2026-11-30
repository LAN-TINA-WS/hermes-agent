import { TRANSLATIONS, type Translations } from '@/i18n'
import { getRuntimeI18nLocale } from '@/i18n/runtime'

import type { BillingRefusal } from './api'

export interface BillingRefusalPresentation {
  action: { type: 'none' } | { type: 'portal'; url?: string } | { type: 'retry' } | { type: 'step_up' }
  message: string
  title: string
}

type BillingErrorsCopy = Translations['settings']['billing']['errors']

const defaultErrorsCopy = (): BillingErrorsCopy => TRANSLATIONS[getRuntimeI18nLocale()].settings.billing.errors

const portalAction = (url?: string): BillingRefusalPresentation['action'] => ({ type: 'portal', url })

const retrySuffix = (refusal: BillingRefusal, copy: BillingErrorsCopy): string =>
  refusal.retryAfter ? copy.tryAgainInMins(Math.max(1, Math.round(refusal.retryAfter / 60))) : ''

export const resolveRefusal = (
  refusal: BillingRefusal,
  copy: BillingErrorsCopy = defaultErrorsCopy()
): BillingRefusalPresentation => {
  switch (refusal.kind) {
    case 'consent_required':
      return {
        action: portalAction(refusal.portalUrl),
        message: copy.cardConfirmationBody,
        title: copy.cardConfirmationTitle
      }

    case 'insufficient_scope':
      return {
        action: { type: 'step_up' },
        message: copy.remoteSpendingApprovalBody,
        title: copy.remoteSpendingApprovalTitle
      }
    case 'remote_spending_revoked': {
      const who = refusal.actor === 'admin' ? copy.adminStoppedRemote : copy.youStoppedRemote

      return {
        action: portalAction(refusal.portalUrl),
        message: copy.remoteStoppedBody(who),
        title: copy.remoteStoppedTitle
      }
    }

    case 'session_revoked':
      return {
        action: portalAction(refusal.portalUrl),
        message: copy.sessionLoggedOutBody,
        title: copy.sessionLoggedOutTitle
      }

    case 'cli_billing_disabled':

    case 'remote_spending_disabled':
      return {
        action: portalAction(refusal.portalUrl),
        message: copy.remoteSpendingOffBody,
        title: copy.remoteSpendingOffTitle
      }

    case 'role_required':
      return {
        action: portalAction(refusal.portalUrl),
        message: copy.adminRoleRequiredBody,
        title: copy.adminRoleRequiredTitle
      }

    case 'idempotency_conflict':
      return {
        action: { type: 'none' },
        message: copy.freshTopUpBody,
        title: copy.freshTopUpTitle
      }

    case 'no_payment_method':
      return {
        action: portalAction(refusal.portalUrl),
        message: copy.noSavedCardBody,
        title: copy.noSavedCardTitle
      }

    case 'org_access_denied':
      return {
        action: { type: 'none' },
        message: copy.orgAccessDeniedBody,
        title: copy.orgAccessDeniedTitle
      }
    case 'monthly_cap_exceeded': {
      const remaining = refusal.payload?.remainingUsd

      return {
        action: portalAction(refusal.portalUrl),
        message: remaining != null ? copy.spendCapReachedWithHeadroom(String(remaining)) : copy.spendCapReachedBody,
        title: copy.spendCapReachedTitle
      }
    }

    case 'rate_limited':

    case 'temporarily_unavailable':
      return {
        action: { type: 'retry' },
        message: copy.tooManyChargesBody(retrySuffix(refusal, copy)),
        title: copy.tooManyChargesTitle
      }

    case 'stripe_unavailable':
      return {
        action: { type: 'retry' },
        message: copy.stripeTroubleBody(retrySuffix(refusal, copy)),
        title: copy.stripeTroubleTitle
      }

    case 'upgrade_cap_exceeded':
      return {
        action: { type: 'none' },
        message: copy.dailyPlanLimitBody,
        title: copy.dailyPlanLimitTitle
      }

    case 'endpoint_unavailable':
      return {
        action: { type: 'retry' },
        message: refusal.message || copy.endpointUnavailableBody,
        title: copy.endpointUnavailableTitle
      }

    case 'timeout':
      return {
        action: { type: 'retry' },
        message: refusal.message || copy.timedOutBody,
        title: copy.timedOutTitle
      }

    case 'transport':
      return {
        action: { type: 'retry' },
        message: refusal.message || copy.connectionFailedBody,
        title: copy.connectionFailedTitle
      }

    default:
      return {
        action: { type: 'none' },
        message: refusal.message || copy.requestFailedBody,
        title: copy.requestFailedTitle
      }
  }
}
