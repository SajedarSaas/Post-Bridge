export type Provider = 'x' | 'instagram' | 'linkedin' | 'facebook' | 'tiktok' | 'youtube' | 'bluesky' | 'threads' | 'pinterest' | 'google-business'

export type PostStatus = 'draft' | 'queued' | 'publishing' | 'published' | 'partially_published' | 'failed' | 'cancelled'

export type DestinationStatus = 'pending' | 'publishing' | 'published' | 'failed' | 'cancelled'

export type MediaKind = 'image' | 'video'

export type PostSource = 'dashboard' | 'api' | 'mcp' | 'cli'

export type PlanId = 'free' | 'marketer' | 'operator'

export interface Subscription {
  workspaceId: string
  plan: PlanId
  status: 'active' | 'trialing' | 'past_due' | 'cancelled'
  accountCap: number | null
  trialEndsAt?: string
  currentPeriodEnd?: string
  stripeCustomerId?: string
  stripeSubscriptionId?: string
  xLinkAddon?: boolean
}

export type WorkspaceRole = 'owner' | 'admin' | 'member' | 'viewer'

export interface WorkspaceMember {
  workspaceId: string
  userId: string
  email: string
  displayName: string
  role: WorkspaceRole
  status: 'active' | 'invited' | 'removed'
  invitedAt?: string
  joinedAt?: string
}

export interface AccountGroup {
  id: string
  workspaceId: string
  name: string
  connectionIds: string[]
  createdAt: string
  updatedAt: string
}

export interface AnalyticsRecord {
  id: string
  workspaceId: string
  postId?: string
  destinationId?: string
  socialAccountId?: string
  provider: Provider
  views: number
  likes: number
  comments: number
  shares: number
  recordedAt: string
  syncedAt: string
}

export interface PlatformConfiguration {
  caption?: string
  firstComment?: string
  threadCaptions?: string[]
  title?: string
  description?: string
  tags?: string[]
  privacy?: 'public' | 'private' | 'unlisted' | 'friends'
  category?: string
  madeForKids?: boolean
  boardId?: string
  destinationLink?: string
  shareToFeed?: boolean
  trialReel?: boolean
  reelCoverAssetId?: string
  collaborators?: string[]
  tiktokDraft?: boolean
  allowComments?: boolean
  allowDuet?: boolean
  allowStitch?: boolean
  brandedContent?: boolean
  aiGeneratedContent?: boolean
  postType?: 'standard' | 'story' | 'reel' | 'short' | 'event' | 'offer'
  callToAction?: 'book' | 'order' | 'shop' | 'learn-more' | 'call' | 'sign-up'
}

export interface Workspace {
  id: string
  name: string
  ownerId: string
  timezone: string
  locale: 'en' | 'ne'
  createdAt: string
}

export interface SocialConnection {
  id: string
  workspaceId: string
  provider: Provider
  providerAccountId: string
  displayName: string
  status: 'active' | 'needs_reconnect' | 'revoked'
  expiresAt: string | null
  scopes: string[]
  username?: string
  serviceUrl?: string
  externalReference?: string
  credentials?: {
    accessToken: string
    refreshToken?: string
  }
}

export interface PostAsset {
  id: string
  storageKey: string
  kind: MediaKind
  mimeType: string
  byteSize: number
  width?: number
  height?: number
  durationSeconds?: number
}

export interface PostDestination {
  id: string
  postId: string
  connectionId: string
  provider: Provider
  textOverride?: string
  configuration?: PlatformConfiguration
  status: DestinationStatus
  providerPostId?: string
  providerUrl?: string
  errorCode?: string
  errorMessage?: string
  attemptCount: number
  publishedAt?: string
}

export interface Post {
  id: string
  workspaceId: string
  authorId: string
  caption: string
  status: PostStatus
  scheduledFor: string | null
  assets: PostAsset[]
  destinations: PostDestination[]
  source?: PostSource
  isDraft?: boolean
  createdAt: string
  updatedAt: string
}

export interface CreatePostInput {
  workspaceId: string
  authorId: string
  caption: string
  scheduledFor?: string | null
  assetIds?: string[]
  assets?: PostAsset[]
  destinations: Array<{
    connectionId: string
    provider: Provider
    textOverride?: string
    configuration?: PlatformConfiguration
  }>
  source?: PostSource
  isDraft?: boolean
}

export const PROVIDERS: Provider[] = ['x', 'instagram', 'linkedin', 'facebook', 'tiktok', 'youtube', 'bluesky', 'threads', 'pinterest', 'google-business']

export const PLATFORM_LIMITS: Record<Provider, { captionLength: number; mediaRequired?: boolean; maxImages?: number }> = {
  x: { captionLength: 280 },
  instagram: { captionLength: 2200, mediaRequired: true, maxImages: 10 },
  linkedin: { captionLength: 3000 },
  facebook: { captionLength: 63206 },
  tiktok: { captionLength: 2200, mediaRequired: true },
  youtube: { captionLength: 5000, mediaRequired: true },
  bluesky: { captionLength: 300, maxImages: 4 },
  threads: { captionLength: 500 },
  pinterest: { captionLength: 500, mediaRequired: true, maxImages: 1 },
  'google-business': { captionLength: 1500 },
}

export const RATE_LIMITS = {
  apiRequestsPerSecond: 10,
  postCreationsPerFiveMinutes: 100,
  postCreationsPerHour: 400,
  analyticsSyncMinutes: 30,
} as const

export interface ValidationIssue {
  provider: Provider
  code: 'CAPTION_TOO_LONG' | 'MEDIA_REQUIRED' | 'TOO_MANY_IMAGES' | 'MEDIA_TYPE_INVALID' | 'MEDIA_DURATION_INVALID' | 'CONFIGURATION_INVALID'
  message: string
}

export function validatePostForDestinations(input: { caption: string; assets: PostAsset[]; destinations: Array<{ provider: Provider; textOverride?: string; configuration?: PlatformConfiguration }> }): ValidationIssue[] {
  const issues: ValidationIssue[] = []
  for (const destination of input.destinations) {
    const limits = PLATFORM_LIMITS[destination.provider]
    const caption = destination.textOverride ?? input.caption
    if (caption.length > limits.captionLength) {
      issues.push({ provider: destination.provider, code: 'CAPTION_TOO_LONG', message: `Caption exceeds ${limits.captionLength} characters for ${destination.provider}` })
    }
    if (limits.mediaRequired && input.assets.length === 0) {
      issues.push({ provider: destination.provider, code: 'MEDIA_REQUIRED', message: `${destination.provider} requires at least one media asset` })
    }
    if (limits.maxImages && input.assets.filter((asset) => asset.kind === 'image').length > limits.maxImages) {
      issues.push({ provider: destination.provider, code: 'TOO_MANY_IMAGES', message: `${destination.provider} supports at most ${limits.maxImages} images in one post` })
    }
    const hasVideo = input.assets.some((asset) => asset.kind === 'video' || asset.mimeType.startsWith('video/'))
    const hasImage = input.assets.some((asset) => asset.kind === 'image' || asset.mimeType.startsWith('image/'))
    const invalid = (message: string) => issues.push({ provider: destination.provider, code: 'MEDIA_TYPE_INVALID', message })
    if (destination.provider === 'instagram' && input.assets.some((asset) => !asset.mimeType.startsWith('image/') && !asset.mimeType.startsWith('video/'))) invalid('Instagram accepts image and video media only')
    if (destination.provider === 'tiktok' && !hasVideo) invalid('TikTok publishing currently requires at least one video asset')
    if (destination.provider === 'youtube' && !hasVideo) invalid('YouTube publishing requires a video asset')
    if (destination.provider === 'pinterest' && !hasImage) invalid('Pinterest Pins require an image asset')
    if (destination.provider === 'google-business' && input.assets.some((asset) => !asset.mimeType.startsWith('image/'))) invalid('Google Business media must be an image')
    if (destination.provider === 'threads' && input.assets.some((asset) => !asset.mimeType.startsWith('image/') && !asset.mimeType.startsWith('video/'))) invalid('Threads accepts image and video media only')
    if (destination.provider === 'threads' && input.assets.length > 1) invalid('Threads supports one image or video asset per post')
    if (destination.provider === 'linkedin' && input.assets.some((asset) => !asset.mimeType.startsWith('image/') && asset.mimeType !== 'application/pdf')) invalid('LinkedIn accepts image or PDF media')
    if (destination.provider === 'linkedin' && input.assets.length > 1) invalid('LinkedIn supports one image or PDF media asset per post')
    if (destination.provider === 'tiktok' && input.assets.some((asset) => asset.durationSeconds !== undefined && asset.durationSeconds > 600)) issues.push({ provider: destination.provider, code: 'MEDIA_DURATION_INVALID', message: 'TikTok videos must be 10 minutes or shorter' })
    if (destination.provider === 'youtube' && destination.configuration?.postType === 'short' && input.assets.some((asset) => asset.durationSeconds !== undefined && asset.durationSeconds > 180)) issues.push({ provider: destination.provider, code: 'MEDIA_DURATION_INVALID', message: 'YouTube Shorts must be 3 minutes or shorter' })
    if (destination.provider === 'instagram' && ['reel', 'story'].includes(destination.configuration?.postType ?? '') && !hasVideo && !hasImage) issues.push({ provider: destination.provider, code: 'CONFIGURATION_INVALID', message: `${destination.configuration?.postType} posts require media` })
  }
  return issues
}

export function derivePostStatus(destinations: PostDestination[], scheduledFor: string | null): PostStatus {
  if (destinations.length === 0) return scheduledFor ? 'queued' : 'draft'
  if (destinations.every((destination) => destination.status === 'published')) return 'published'
  if (destinations.some((destination) => destination.status === 'published')) return 'partially_published'
  if (destinations.some((destination) => destination.status === 'publishing')) return 'publishing'
  if (destinations.every((destination) => destination.status === 'failed')) return 'failed'
  return scheduledFor ? 'queued' : 'draft'
}
