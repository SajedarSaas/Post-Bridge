import type { AccountGroup, AnalyticsRecord, CreatePostInput, Post, Provider, SocialConnection, WorkspaceMember, WorkspaceRole } from '@post-bridge/domain'

export interface DemoContext {
  workspace: { id: string; name: string; timezone: string }
  connections: SocialConnection[]
}

export interface ApiKeySummary { id: string; name: string; prefix: string; scopes: string[]; createdAt: string; lastUsedAt?: string }
export interface RecurringScheduleSummary { id: string; workspaceId: string; authorId: string; template: { caption: string; assetIds?: string[]; destinations: Array<{ connectionId: string; provider: Provider; textOverride?: string; configuration?: Record<string, unknown> }> }; frequency: 'daily' | 'weekly'; interval: number; nextRunAt: string; active: boolean; createdAt: string; updatedAt: string }
export interface AuthSessionSummary { user: { id: string; email: string; displayName: string }; workspaceIds: string[] }
export interface BillingSummary { subscription: { workspaceId: string; plan: 'free' | 'marketer' | 'operator'; status: string; accountCap: number | null; stripeCustomerId?: string; stripeSubscriptionId?: string; trialEndsAt?: string; currentPeriodEnd?: string }; accountLimit: string }

function consumeOAuthToken(): string | null {
  const hash = new URLSearchParams(window.location.hash.replace(/^#/, ''))
  const token = hash.get('auth_token')
  if (token) { window.history.replaceState({}, document.title, `${window.location.pathname}${window.location.search}`); return token }
  return null
}

let sessionToken = consumeOAuthToken() ?? window.localStorage.getItem('post_bridge_demo_session')
if (sessionToken && !window.localStorage.getItem('post_bridge_demo_session')) window.localStorage.setItem('post_bridge_demo_session', sessionToken)

function storeSession(token: string): void { sessionToken = token; window.localStorage.setItem('post_bridge_demo_session', token) }

export async function requestEmailCode(email: string, turnstileToken?: string): Promise<{ expiresAt: string; debugCode?: string }> {
  const response = await fetch('/api/auth/email/request', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, turnstileToken }) })
  const payload = await response.json()
  if (!response.ok) throw new Error(payload.error ?? 'Could not send sign-in code')
  return payload
}

export async function verifyEmailCode(email: string, code: string, turnstileToken?: string): Promise<void> {
  const response = await fetch('/api/auth/email/verify', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, code, turnstileToken }) })
  const payload = await response.json()
  if (!response.ok) throw new Error(payload.error ?? 'Could not verify sign-in code')
  storeSession(payload.token)
}

export async function passwordAuth(mode: 'register' | 'login', email: string, password: string, displayName?: string, turnstileToken?: string): Promise<void> {
  const response = await fetch(`/api/auth/password/${mode}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, password, displayName, turnstileToken }) })
  const payload = await response.json()
  if (!response.ok) throw new Error(payload.error ?? 'Password authentication failed')
  storeSession(payload.token)
}

export async function requestPasswordReset(email: string, turnstileToken?: string): Promise<{ expiresAt: string; debugCode?: string }> {
  const response = await fetch('/api/auth/password/reset/request', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, turnstileToken }) }); const payload = await response.json()
  if (!response.ok) throw new Error(payload.error ?? 'Could not request password reset')
  return payload
}

export async function confirmPasswordReset(email: string, code: string, password: string, turnstileToken?: string): Promise<void> {
  const response = await fetch('/api/auth/password/reset/confirm', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, code, password, turnstileToken }) }); const payload = await response.json()
  if (!response.ok) throw new Error(payload.error ?? 'Could not reset password')
}

export async function startGoogleSignIn(): Promise<void> {
  const response = await fetch('/api/auth/google/start')
  const payload = await response.json()
  if (!response.ok) throw new Error(payload.error ?? 'Google sign-in is unavailable')
  window.location.assign(payload.authorizationUrl)
}

export async function createDemoSession(): Promise<void> {
  const response = await fetch('/api/auth/demo', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'aayush@studio.com' }) })
  const payload = await response.json()
  if (!response.ok) throw new Error(payload.error ?? 'Could not create demo session')
  storeSession(payload.token)
}

export async function openBillingPortal(): Promise<void> {
  const response = await authorizedFetch('/api/billing/portal', { method: 'POST' })
  const payload = await response.json()
  if (!response.ok) throw new Error(payload.error ?? 'Could not open billing portal')
  window.location.assign(payload.portalUrl)
}

export async function getSession(): Promise<AuthSessionSummary> {
  const response = await authorizedFetch('/api/auth/session')
  const payload = await response.json()
  if (!response.ok) throw new Error(payload.error ?? 'Could not load session')
  return payload.session
}

export async function logout(): Promise<void> {
  try {
    if (sessionToken) await fetch('/api/auth/logout', { method: 'POST', headers: { authorization: `Bearer ${sessionToken}` } })
  } finally {
    sessionToken = null
    window.localStorage.removeItem('post_bridge_demo_session')
  }
}

export async function getBilling(): Promise<BillingSummary> {
  const response = await authorizedFetch('/api/billing')
  const payload = await response.json()
  if (!response.ok) throw new Error(payload.error ?? 'Could not load billing')
  return payload
}

export async function startBillingCheckout(plan: 'marketer' | 'operator', interval: 'month' | 'year' = 'month'): Promise<void> {
  const response = await authorizedFetch('/api/billing/checkout', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ plan, interval }) })
  const payload = await response.json()
  if (!response.ok) throw new Error(payload.error ?? 'Could not start checkout')
  window.location.assign(payload.checkoutUrl)
}

export async function startConnectLink(token: string, provider: 'facebook' | 'instagram'): Promise<{ authorizationUrl: string }> {
  const response = await fetch(`/api/connect-links/${encodeURIComponent(token)}/start`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ provider }) })
  const payload = await response.json()
  if (!response.ok) throw new Error(payload.error ?? 'Could not start account connection')
  return payload
}

export async function requestAccountDeletion(): Promise<{ purgeAfter: string }> {
  const response = await authorizedFetch('/api/account/deletion-request', { method: 'POST' })
  const payload = await response.json()
  if (!response.ok) throw new Error(payload.error ?? 'Could not schedule account deletion')
  return payload.request
}

export async function cancelAccountDeletion(): Promise<void> {
  const response = await authorizedFetch('/api/account/deletion-request', { method: 'DELETE' })
  if (!response.ok) { const payload = await response.json(); throw new Error(payload.error ?? 'Could not cancel account deletion') }
}

export async function submitSupportRequest(subject: string, message: string): Promise<void> {
  const response = await authorizedFetch('/api/support', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ subject, message }) })
  const payload = await response.json().catch(() => ({}))
  if (!response.ok) throw new Error(payload.error ?? 'Could not send support request')
}

export async function generateCaption(prompt: string, language = 'English', tone = 'clear and friendly', platform?: string): Promise<{ text: string; creditsRemaining: number }> {
  const response = await authorizedFetch('/api/ai/caption', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ prompt, language, tone, platform }) })
  const payload = await response.json().catch(() => ({}))
  if (!response.ok) throw new Error(payload.error ?? 'Could not generate caption')
  return payload
}

export async function validateSession(): Promise<boolean> {
  if (!sessionToken) return false
  try {
    const response = await fetch('/api/auth/session', { headers: { authorization: `Bearer ${sessionToken}` } })
    if (response.ok) return true
  } catch {
    // ignore network errors during check
  }
  sessionToken = null
  window.localStorage.removeItem('post_bridge_demo_session')
  return false
}

async function ensureSession(): Promise<string> {
  if (sessionToken) return sessionToken
  throw new Error('Authentication required')
}

async function authorizedFetch(input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
  const token = await ensureSession()
  const headers = new Headers(init.headers)
  headers.set('authorization', `Bearer ${token}`)
  const response = await fetch(input, { ...init, headers })
  if (response.status === 401) {
    sessionToken = null
    window.localStorage.removeItem('post_bridge_demo_session')
  }
  return response
}

export async function getDemoContext(): Promise<DemoContext> {
  const response = await authorizedFetch('/api/demo')
  if (!response.ok) throw new Error('Could not load workspace')
  return response.json()
}

export async function createPost(input: Omit<CreatePostInput, 'workspaceId' | 'authorId'>): Promise<Post> {
  const response = await authorizedFetch('/api/posts', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input) })
  const payload = await response.json()
  if (!response.ok) throw new Error(payload.error ?? 'Could not create post')
  return payload.post
}

export async function createBulkPosts(posts: Array<Omit<CreatePostInput, 'workspaceId' | 'authorId'>>): Promise<{ data: Post[]; errors: Array<{ index: number; error: string }>; summary: { requested: number; created: number; failed: number } }> {
  const response = await authorizedFetch('/api/posts/bulk', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ posts }) })
  const payload = await response.json()
  if (!response.ok && response.status !== 207) throw new Error(payload.error ?? 'Could not import posts')
  return payload
}

export async function getPosts(filters: { status?: string; from?: string; to?: string } = {}): Promise<Post[]> {
  const params = new URLSearchParams()
  Object.entries(filters).forEach(([key, value]) => value && params.set(key, value))
  const response = await authorizedFetch(`/api/posts?${params}`)
  const payload = await response.json()
  if (!response.ok) throw new Error(payload.error ?? 'Could not load posts')
  return payload.posts
}

export async function startOAuth(provider: Extract<Provider, 'facebook' | 'instagram' | 'youtube' | 'tiktok' | 'linkedin' | 'pinterest' | 'threads' | 'google-business' | 'x'>): Promise<{ authorizationUrl: string; state: string }> {
  const response = await authorizedFetch(`/api/oauth/${provider}/start`)
  const payload = await response.json()
  if (!response.ok) throw new Error(payload.error ?? 'OAuth configuration is not available yet')
  return payload
}

export async function connectBluesky(identifier: string, appPassword: string, serviceUrl?: string): Promise<SocialConnection> {
  const response = await authorizedFetch('/api/connections/bluesky', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ identifier, appPassword, serviceUrl }) }); const payload = await response.json()
  if (!response.ok) throw new Error(payload.error ?? 'Could not connect Bluesky')
  return payload.connection
}

export async function disconnectConnection(connectionId: string): Promise<void> {
  const response = await authorizedFetch(`/api/connections/${connectionId}`, { method: 'DELETE' })
  if (!response.ok) { const payload = await response.json(); throw new Error(payload.error ?? 'Could not disconnect account') }
}

export async function uploadMedia(file: File): Promise<{ assetId: string; objectKey: string; mimeType: string; kind: 'image' | 'video' }> {
  const signedResponse = await authorizedFetch('/api/media/upload-url', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ fileName: file.name, mimeType: file.type, byteSize: file.size }) })
  const signed = await signedResponse.json()
  if (!signedResponse.ok) throw new Error(signed.error ?? 'Could not prepare upload')
  if (signed.uploadMode === 'direct') {
    const directResponse = await fetch(signed.uploadUrl, { method: 'PUT', headers: { 'content-type': file.type }, body: file })
    if (!directResponse.ok) throw new Error('Could not upload media to object storage')
    const completeResponse = await authorizedFetch(`/api/media/${signed.assetId}/complete`, { method: 'POST' })
    const completed = await completeResponse.json()
    if (!completeResponse.ok) throw new Error(completed.error ?? 'Could not finalize media upload')
    return { assetId: signed.assetId, objectKey: signed.objectKey, mimeType: file.type, kind: file.type.startsWith('video/') ? 'video' : 'image' }
  }
  const chunkSize = 4 * 1024 * 1024
  for (let offset = 0; offset < file.size; offset += chunkSize) {
    const end = Math.min(offset + chunkSize, file.size) - 1
    const chunkUrl = signed.uploadUrl.replace('/upload?', '/chunks?').replace('http://localhost:8787', '')
    const uploadResponse = await authorizedFetch(chunkUrl, { method: 'PUT', headers: { 'content-type': file.type, 'content-range': `bytes ${offset}-${end}/${file.size}` }, body: file.slice(offset, end + 1) })
    const uploaded = await uploadResponse.json()
    if (!uploadResponse.ok) throw new Error(uploaded.error ?? 'Could not upload media chunk')
  }
  return { assetId: signed.assetId, objectKey: signed.objectKey, mimeType: file.type, kind: file.type.startsWith('video/') ? 'video' : 'image' }
}

export async function getAnalytics(provider?: Provider): Promise<AnalyticsRecord[]> {
  const response = await authorizedFetch(`/api/analytics${provider ? `?provider=${provider}` : ''}`)
  const payload = await response.json()
  if (!response.ok) throw new Error(payload.error ?? 'Could not load analytics')
  return payload.records
}

export async function syncAnalytics(provider: Provider): Promise<AnalyticsRecord[]> {
  const response = await authorizedFetch('/api/analytics/sync', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ provider }) })
  const payload = await response.json()
  if (!response.ok) throw new Error(payload.error ?? 'Could not sync analytics')
  return payload.records
}

export async function getApiKeys(): Promise<ApiKeySummary[]> {
  const response = await authorizedFetch('/api/keys')
  const payload = await response.json()
  if (!response.ok) throw new Error(payload.error ?? 'Could not load API keys')
  return payload.keys
}

export async function createApiKey(name: string, scopes: string[] = ['read', 'write', 'analytics']): Promise<{ key: ApiKeySummary; plaintextKey: string }> {
  const response = await authorizedFetch('/api/keys', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name, scopes }) })
  const payload = await response.json()
  if (!response.ok) throw new Error(payload.error ?? 'Could not create API key')
  return payload
}

export async function revokeApiKey(id: string): Promise<void> {
  const response = await authorizedFetch(`/api/keys/${id}`, { method: 'DELETE' })
  if (!response.ok) { const payload = await response.json(); throw new Error(payload.error ?? 'Could not revoke API key') }
}

export async function getGroups(): Promise<AccountGroup[]> {
  const response = await authorizedFetch('/api/groups')
  const payload = await response.json()
  if (!response.ok) throw new Error(payload.error ?? 'Could not load account groups')
  return payload.groups
}

export async function createGroup(name: string, connectionIds: string[]): Promise<AccountGroup> {
  const response = await authorizedFetch('/api/groups', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name, connectionIds }) })
  const payload = await response.json()
  if (!response.ok) throw new Error(payload.error ?? 'Could not create account group')
  return payload.group
}

export async function deleteGroup(id: string): Promise<void> {
  const response = await authorizedFetch(`/api/groups/${id}`, { method: 'DELETE' })
  if (!response.ok) { const payload = await response.json().catch(() => ({})); throw new Error(payload.error ?? 'Could not delete account group') }
}

export async function updatePost(id: string, patch: { caption?: string; scheduledFor?: string | null; isDraft?: boolean }): Promise<Post> {
  const response = await authorizedFetch(`/api/posts/${id}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(patch) })
  const payload = await response.json()
  if (!response.ok) throw new Error(payload.error ?? 'Could not update post')
  return payload.post
}

export async function getTeam(): Promise<WorkspaceMember[]> {
  const response = await authorizedFetch('/api/team'); const payload = await response.json()
  if (!response.ok) throw new Error(payload.error ?? 'Could not load team')
  return payload.members
}

export async function inviteTeamMember(input: { email: string; displayName?: string; role?: Exclude<WorkspaceRole, 'owner'> }): Promise<{ member: WorkspaceMember; inviteUrl: string; inviteToken: string }> {
  const response = await authorizedFetch('/api/team/invite', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input) }); const payload = await response.json()
  if (!response.ok) throw new Error(payload.error ?? 'Could not invite team member')
  return { member: payload.member, inviteUrl: payload.inviteUrl, inviteToken: payload.inviteToken }
}

export async function acceptTeamInvite(token: string): Promise<WorkspaceMember> {
  const response = await authorizedFetch('/api/team/invitations/accept', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token }) }); const payload = await response.json()
  if (!response.ok) throw new Error(payload.error ?? 'Could not accept invitation')
  return payload.member
}

export async function removeTeamMember(id: string): Promise<void> {
  const response = await authorizedFetch(`/api/team/members/${id}`, { method: 'DELETE' })
  if (!response.ok) { const payload = await response.json(); throw new Error(payload.error ?? 'Could not remove team member') }
}

export async function cancelPost(id: string): Promise<Post> {
  const response = await authorizedFetch(`/api/posts/${id}/cancel`, { method: 'POST' }); const payload = await response.json()
  if (!response.ok) throw new Error(payload.error ?? 'Could not cancel post')
  return payload.post
}

export async function deletePost(id: string): Promise<void> {
  const response = await authorizedFetch(`/api/posts/${id}`, { method: 'DELETE' })
  if (!response.ok) { const payload = await response.json().catch(() => ({})); throw new Error(payload.error ?? 'Could not delete post') }
}

export async function retryDestination(postId: string, destinationId: string): Promise<Post> {
  const response = await authorizedFetch(`/api/posts/${postId}/destinations/${destinationId}/retry`, { method: 'POST' }); const payload = await response.json()
  if (!response.ok) throw new Error(payload.error ?? 'Could not retry destination')
  return payload.post
}

export async function getRecurringSchedules(): Promise<RecurringScheduleSummary[]> {
  const response = await authorizedFetch('/api/recurring-schedules'); const payload = await response.json()
  if (!response.ok) throw new Error(payload.error ?? 'Could not load recurring schedules')
  return payload.schedules
}

export async function createRecurringSchedule(input: { caption: string; assetIds?: string[]; destinations: Array<{ connectionId: string; provider: Provider; textOverride?: string; configuration?: Record<string, unknown> }>; frequency: 'daily' | 'weekly'; interval: number; nextRunAt: string }): Promise<RecurringScheduleSummary> {
  const response = await authorizedFetch('/api/recurring-schedules', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input) }); const payload = await response.json()
  if (!response.ok) throw new Error(payload.error ?? 'Could not create recurring schedule')
  return payload.schedule
}

export async function toggleRecurringSchedule(id: string, active: boolean): Promise<RecurringScheduleSummary> {
  const response = await authorizedFetch(`/api/recurring-schedules/${id}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ active }) }); const payload = await response.json()
  if (!response.ok) throw new Error(payload.error ?? 'Could not update recurring schedule')
  return payload.schedule
}

export async function deleteRecurringSchedule(id: string): Promise<void> {
  const response = await authorizedFetch(`/api/recurring-schedules/${id}`, { method: 'DELETE' })
  if (!response.ok) { const payload = await response.json(); throw new Error(payload.error ?? 'Could not delete recurring schedule') }
}
