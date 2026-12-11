# Post Bridge Nepal: Project Structure

## 1. Product definition

### Working name

Post Bridge Nepal is a localized social media scheduler for Nepali creators, restaurants, hotels, online shops, and small agencies.

### Core promise

Write or upload content once, adapt it for each connected channel, and publish it at the right time from one dashboard.

### Source interpretation

The supplied TrustMRR document is reference material. Its Idea 4 describes a Post Bridge-like scheduler and suggests Facebook, Instagram, and YouTube as the initial integrations, with Nepali captions and Nepal-based scheduling. Its recommendation to choose another idea and interview customers is advice inside the document, not a replacement for the user's request to work on this project.

The reference product currently presents three central workflows: cross-posting, scheduling, and content management. It supports multiple social platforms, official account authentication, multiple connected accounts, and separate plans for individual marketers and larger operators. See [Post Bridge](https://www.post-bridge.com/) for the reference workflow and positioning.

## 2. Target users

### Primary user

One person marketing a business: a shop owner, creator, hotel operator, restaurant manager, or freelancer.

### Secondary users

- A small agency managing several client pages
- A content assistant publishing for a business owner
- A local brand posting in both Nepali and English

### Main pain

The user repeats the same work across several apps, forgets posting times, and cannot easily see what is scheduled or what failed.

## 3. MVP scope

### In scope

1. **Accounts and workspaces**
   - Email/social login
   - One workspace per user initially
   - Nepal Standard Time as the default time zone

2. **Social connections**
   - Facebook Pages
   - Instagram Professional accounts connected through Meta
   - YouTube channels
   - OAuth token storage and refresh handling
   - Connection health and reconnect states

3. **Composer**
   - Upload image or video
   - Write caption and optional first comment
   - Select one or more connected destinations
   - Per-platform text preview and editing
   - Draft saving

4. **Publishing**
   - Publish now
   - Schedule once
   - Schedule with a date, time, and destination list
   - Background worker for due posts
   - Per-destination success and failure status

5. **Content management**
   - Calendar view
   - List view for drafts, scheduled, published, and failed posts
   - Edit or cancel scheduled posts
   - Retry failed destinations without duplicating successful ones

6. **Localization**
   - Nepali and English interface copy
   - Caption suggestions in Nepali and English as an optional assistant
   - NPR pricing later; keep the currency and plan model configurable now

### Explicitly out of scope for the first release

- Ten-platform parity
- Automated engagement, comments, or direct messages
- Team approvals and role permissions
- Advanced analytics
- AI-generated videos or images
- Automatic posting through unofficial browser automation
- Full agency billing and client reporting

## 4. Application structure

```text
post-bridge-nepal/
├── apps/
│   ├── web/                    # Dashboard, composer, calendar, settings
│   └── worker/                 # Scheduled publishing and retry jobs
├── packages/
│   ├── ui/                     # Shared design system and components
│   ├── domain/                 # Post, destination, workspace, and status rules
│   ├── integrations/           # Meta, YouTube, and future platform adapters
│   └── config/                 # Environment, feature flags, time zones
├── server/
│   ├── api/                    # Authenticated API routes
│   ├── services/               # Composer, scheduling, publishing, media
│   └── db/                     # Schema, migrations, repositories
├── docs/
│   ├── PROJECT-STRUCTURE.md
│   ├── API-INTEGRATIONS.md
│   └── PRODUCT-ROADMAP.md
└── README.md
```

The exact framework can be selected after checking the developer's preferred stack. The boundaries above are more important than the framework choice: UI, domain rules, integrations, and background publishing should remain separable.

## 5. Core domain model

### Workspace

`id`, `name`, `owner_id`, `timezone`, `locale`, `created_at`

### SocialConnection

`id`, `workspace_id`, `provider`, `provider_account_id`, `display_name`, `access_token_encrypted`, `refresh_token_encrypted`, `expires_at`, `status`, `scopes`

### Post

`id`, `workspace_id`, `author_id`, `body`, `status`, `scheduled_for`, `created_at`, `updated_at`

### PostAsset

`id`, `post_id`, `storage_key`, `mime_type`, `width`, `height`, `duration_seconds`, `checksum`

### PostDestination

`id`, `post_id`, `social_connection_id`, `platform_text_override`, `status`, `provider_post_id`, `error_code`, `error_message`, `published_at`, `attempt_count`

### PublishingJob

`id`, `post_destination_id`, `run_at`, `status`, `locked_at`, `last_error`, `attempt_count`

The destination is a separate record from the post so one platform can fail while the others succeed, and retrying does not duplicate successful publications.

## 6. API and integration boundary

Each social network should implement the same adapter contract:

```text
connect()       -> OAuth URL and state
refresh()       -> refreshed credentials
validate()      -> connection health and capabilities
publish()       -> provider post ID and permalink
deleteOrCancel() -> provider-specific result where supported
```

The domain layer should ask an adapter to publish a normalized `PostDestination`; it should not contain Meta- or YouTube-specific logic. Every provider response must be mapped into a safe internal error code and a user-readable message.

Before implementation, verify current API permissions and supported media types for each provider. Access restrictions—especially around video, reels, pages, and account types—must be treated as product constraints rather than hidden implementation details.

## 7. Main screens

1. **Onboarding** — create workspace, choose language/time zone, connect first account
2. **Dashboard** — upcoming posts, recent results, connection warnings
3. **Composer** — media upload, caption, destinations, per-platform previews, publish/schedule
4. **Calendar** — month/week view and drag-to-reschedule later
5. **Posts** — filterable list of drafts, scheduled, published, failed
6. **Connections** — add, reconnect, inspect permissions, disconnect
7. **Settings** — profile, workspace, locale, time zone, plan placeholder

## 8. Publishing state machine

```text
DRAFT
  └─ schedule/publish ─> QUEUED
                         ├─> PUBLISHING ─> PUBLISHED
                         ├─> PUBLISHING ─> FAILED ─> RETRYING ─> PUBLISHED
                         └─> CANCELLED
```

State must be tracked per destination, not only at the parent post level.

## 9. Reliability and safety requirements

- Encrypt provider tokens at rest and never expose them to the browser after OAuth completion.
- Use idempotency keys so worker retries cannot create duplicate posts.
- Store provider request IDs and sanitized errors for support debugging.
- Make publishing jobs observable with status, attempts, and timestamps.
- Show partial success clearly: for example, “Facebook published; YouTube failed.”
- Respect each provider's official API terms and rate limits.
- Require explicit confirmation before disconnecting an account or deleting scheduled content.

## 10. Recommended delivery sequence

### Phase 0: Validate the product

- Speak with 5–10 Nepali creators or businesses from the target segments.
- Confirm the first two channels they use most.
- Collect real examples of image, video, caption, and scheduling needs.
- Confirm which account types they can connect through official APIs.

### Phase 1: Skeleton

- Set up the repository and application boundaries.
- Add authentication, workspace, database migrations, and basic design system.
- Add local timezone handling and environment configuration.

### Phase 2: First publishing loop

- Implement Meta connection flow.
- Add composer, media storage, draft creation, and immediate publishing.
- Add post and destination status reporting.

### Phase 3: Scheduling

- Add YouTube connection and publishing.
- Add scheduling UI, worker queue, retries, idempotency, and calendar/list views.

### Phase 4: Nepal differentiation

- Add Nepali/English caption assistant.
- Add local scheduling presets and NPR plan configuration.
- Add onboarding templates for restaurants, hotels, shops, and creators.

### Phase 5: Expansion

- Evaluate TikTok, Instagram video/reels, LinkedIn, and X based on verified API access and customer demand.
- Add analytics, multi-user workspaces, billing, and agency features only after the publishing loop is stable.

## 11. First success metric

The first release should optimize for one measurable outcome: a new user connects an account and successfully schedules a post to publish within five minutes. Track connection completion, first scheduled post, successful publication rate, failed job rate, and weekly active workspaces.
