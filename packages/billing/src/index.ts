import { createHmac, timingSafeEqual } from 'node:crypto'
import type { PlanId, Subscription } from '@post-bridge/domain'

export const PLANS: Record<PlanId, { name: string; monthlyUsd: number; annualUsd: number; accountCap: number | null; teams: boolean }> = {
  free: { name: 'Free', monthlyUsd: 0, annualUsd: 0, accountCap: 1, teams: false },
  marketer: { name: 'Marketer', monthlyUsd: 39, annualUsd: 390, accountCap: 15, teams: false },
  operator: { name: 'Operator', monthlyUsd: 99, annualUsd: 990, accountCap: null, teams: true },
}

export function defaultSubscription(workspaceId: string): Subscription { return { workspaceId, plan: 'free', status: 'active', accountCap: PLANS.free.accountCap } }
export function canConnectAccount(subscription: Subscription, currentCount: number): boolean { return subscription.accountCap === null || currentCount < subscription.accountCap }
export function accountLimitMessage(subscription: Subscription): string { return subscription.accountCap === null ? 'Your plan has no account limit.' : `${PLANS[subscription.plan].name} includes ${subscription.accountCap} connected account${subscription.accountCap === 1 ? '' : 's'}.` }
export interface CheckoutRequest { workspaceId: string; plan: Exclude<PlanId, 'free'>; interval: 'month' | 'year' }
export async function createStripeCheckout(request: CheckoutRequest): Promise<{ checkoutUrl: string }> {
  const stripeKey = process.env.STRIPE_SECRET_KEY
  const priceId = process.env[`STRIPE_${request.plan.toUpperCase()}_${request.interval.toUpperCase()}_PRICE_ID`]
  if (!stripeKey || !priceId) throw new Error('Stripe billing is not configured')
  const body = new URLSearchParams({ mode: 'subscription', client_reference_id: request.workspaceId, 'metadata[workspace_id]': request.workspaceId, 'subscription_data[metadata][workspace_id]': request.workspaceId, 'line_items[0][price]': priceId, 'line_items[0][quantity]': '1', success_url: `${process.env.APP_ORIGIN ?? 'http://localhost:5173'}/app?billing=success`, cancel_url: `${process.env.APP_ORIGIN ?? 'http://localhost:5173'}/app?billing=cancelled` })
  const response = await fetch('https://api.stripe.com/v1/checkout/sessions', { method: 'POST', headers: { authorization: `Bearer ${stripeKey}`, 'content-type': 'application/x-www-form-urlencoded' }, body })
  if (!response.ok) throw new Error(`Stripe checkout failed: ${await response.text()}`)
  const session = await response.json() as { url?: string }
  if (!session.url) throw new Error('Stripe did not return a checkout URL')
  return { checkoutUrl: session.url }
}

export async function createStripePortalSession(customerId: string): Promise<{ portalUrl: string }> {
  const stripeKey = process.env.STRIPE_SECRET_KEY
  if (!stripeKey) throw new Error('Stripe billing is not configured')
  const body = new URLSearchParams({ customer: customerId, return_url: `${process.env.APP_ORIGIN ?? 'http://localhost:5173'}/app` })
  const response = await fetch('https://api.stripe.com/v1/billing_portal/sessions', { method: 'POST', headers: { authorization: `Bearer ${stripeKey}`, 'content-type': 'application/x-www-form-urlencoded' }, body })
  if (!response.ok) throw new Error(`Stripe portal session failed: ${await response.text()}`)
  const session = await response.json() as { url?: string }
  if (!session.url) throw new Error('Stripe did not return a portal URL')
  return { portalUrl: session.url }
}

export function verifyStripeWebhookSignature(payload: string, signature: string, secret: string, toleranceSeconds = 300): void {
  const parts = Object.fromEntries(signature.split(',').map((part) => part.split('='))) as { t?: string; v1?: string }
  if (!parts.t || !parts.v1) throw new Error('Invalid Stripe signature header')
  const timestamp = Number(parts.t)
  if (!Number.isFinite(timestamp) || Math.abs(Date.now() / 1000 - timestamp) > toleranceSeconds) throw new Error('Stripe webhook signature is outside the allowed time window')
  const expected = createHmac('sha256', secret).update(`${parts.t}.${payload}`).digest('hex')
  const actual = Buffer.from(parts.v1, 'hex'); const computed = Buffer.from(expected, 'hex')
  if (actual.length !== computed.length || !timingSafeEqual(actual, computed)) throw new Error('Stripe webhook signature mismatch')
}

export function subscriptionFromStripeEvent(event: any): Subscription | null {
  const object = event?.data?.object
  const workspaceId = object?.metadata?.workspace_id ?? object?.client_reference_id
  if (!workspaceId) return null
  const priceId = object?.items?.data?.[0]?.price?.id ?? ''
  const plan: PlanId = priceId === process.env.STRIPE_OPERATOR_MONTH_PRICE_ID || priceId === process.env.STRIPE_OPERATOR_YEAR_PRICE_ID ? 'operator' : 'marketer'
  const status = event.type === 'customer.subscription.deleted' ? 'cancelled' : event.type === 'invoice.payment_failed' ? 'past_due' : event.type === 'checkout.session.completed' ? 'trialing' : (object.status === 'trialing' ? 'trialing' : object.status === 'active' ? 'active' : 'past_due')
  return { workspaceId, plan, status, accountCap: PLANS[plan].accountCap, stripeCustomerId: object.customer ?? undefined, stripeSubscriptionId: object.id ?? undefined, trialEndsAt: object.trial_end ? new Date(object.trial_end * 1000).toISOString() : undefined, currentPeriodEnd: object.current_period_end ? new Date(object.current_period_end * 1000).toISOString() : undefined }
}
