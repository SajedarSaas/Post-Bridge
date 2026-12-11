import { Pool } from 'pg'
import type { AccountGroup, CreatePostInput, Post, PostAsset, PostDestination, SocialConnection } from '@post-bridge/domain'
import type { AccountGroupRepository, ConnectionRepository, PostRepository } from '@post-bridge/server-services'
import type { PublishingJob, PublishingJobStore } from '@post-bridge/server-services'
import type { RecurringSchedule, RecurringScheduleRepository } from '@post-bridge/server-services'
import { nextOccurrence } from '@post-bridge/server-services'
import { TokenCipher } from '@post-bridge/auth'

type PostRow = {
  id: string
  workspace_id: string
  author_id: string
  caption: string
  status: Post['status']
  scheduled_at: string | null
  source: Post['source']
  is_draft: boolean
  created_at: string
  updated_at: string
}

export class PostgresStore implements PostRepository, ConnectionRepository, PublishingJobStore, AccountGroupRepository, RecurringScheduleRepository {
  readonly pool: Pool
  private readonly tokenCipher: TokenCipher

  constructor(connectionString: string) {
    this.pool = new Pool({ connectionString, max: 10, connectionTimeoutMillis: 5000 })
    if (!process.env.AUTH_SECRET) throw new Error('AUTH_SECRET is required when using PostgreSQL')
    this.tokenCipher = new TokenCipher(process.env.AUTH_SECRET)
  }

  async create(input: CreatePostInput): Promise<Post> {
    const client = await this.pool.connect()
    try {
      await client.query('begin')
      const postResult = await client.query<PostRow>(
        `insert into post (workspace_id, author_id, caption, status, source, is_draft, scheduled_at)
         values ($1, $2, $3, $4, $5, $6, $7) returning *`,
        [input.workspaceId, input.authorId, input.caption, input.isDraft ? 'draft' : input.scheduledFor ? 'queued' : 'publishing', input.source ?? 'dashboard', input.isDraft ?? false, input.scheduledFor ?? null],
      )
      const row = postResult.rows[0]
      for (const destination of input.destinations) {
        await client.query(
          `insert into post_target (post_id, social_account_id, provider, caption_override, configuration)
           values ($1, $2, $3, $4, $5::jsonb)`,
          [row.id, destination.connectionId, destination.provider, destination.textOverride ?? null, JSON.stringify(destination.configuration ?? {})],
        )
      }
      for (const [sortOrder, assetId] of (input.assetIds ?? input.assets?.map((asset) => asset.id) ?? []).entries()) {
        await client.query('insert into post_asset (post_id, media_asset_id, sort_order) values ($1, $2, $3)', [row.id, assetId, sortOrder])
      }
      await client.query('commit')
      return this.getById(row.id).then((post) => { if (!post) throw new Error('Created post could not be reloaded'); return post })
    } catch (error) {
      await client.query('rollback')
      throw error
    } finally {
      client.release()
    }
  }

  async getById(postId: string): Promise<Post | null> {
    const postResult = await this.pool.query<PostRow>('select * from post where id = $1', [postId])
    const row = postResult.rows[0]
    if (!row) return null
    const [targets, assets] = await Promise.all([
      this.pool.query(`select id, post_id, social_account_id as connection_id, provider, caption_override as text_override, configuration, status, provider_post_id, provider_url, error_code, error_message, attempt_count, published_at from post_target where post_id = $1 order by id`, [postId]),
      this.pool.query(`select m.id, m.storage_key, m.kind, m.mime_type, m.byte_size, m.width, m.height, m.duration_seconds from media_asset m join post_asset pa on pa.media_asset_id = m.id where pa.post_id = $1 order by pa.sort_order`, [postId]),
    ])
    return {
      id: row.id, workspaceId: row.workspace_id, authorId: row.author_id, caption: row.caption, status: row.status,
      scheduledFor: row.scheduled_at, source: row.source, isDraft: row.is_draft,
      assets: assets.rows.map((asset): PostAsset => ({ id: asset.id, storageKey: asset.storage_key, kind: asset.kind, mimeType: asset.mime_type, byteSize: Number(asset.byte_size), width: asset.width ?? undefined, height: asset.height ?? undefined, durationSeconds: asset.duration_seconds ? Number(asset.duration_seconds) : undefined })),
      destinations: targets.rows.map((target): PostDestination => ({ id: target.id, postId: target.post_id, connectionId: target.connection_id, provider: target.provider, textOverride: target.text_override ?? undefined, configuration: target.configuration ?? {}, status: target.status, providerPostId: target.provider_post_id ?? undefined, providerUrl: target.provider_url ?? undefined, errorCode: target.error_code ?? undefined, errorMessage: target.error_message ?? undefined, attemptCount: target.attempt_count, publishedAt: target.published_at ?? undefined })),
      createdAt: row.created_at, updatedAt: row.updated_at,
    }
  }

  async list(workspaceId: string, filters: { status?: Post['status']; from?: string; to?: string; limit?: number; offset?: number } = {}): Promise<Post[]> {
    const values: unknown[] = [workspaceId]
    const conditions = ['workspace_id = $1']
    if (filters.status) { values.push(filters.status); conditions.push(`status = $${values.length}`) }
    if (filters.from) { values.push(filters.from); conditions.push(`(scheduled_at is null or scheduled_at >= $${values.length})`) }
    if (filters.to) { values.push(filters.to); conditions.push(`(scheduled_at is null or scheduled_at <= $${values.length})`) }
    const limit = Math.min(Math.max(Math.trunc(filters.limit ?? 50), 1), 100)
    const offset = Math.max(Math.trunc(filters.offset ?? 0), 0)
    values.push(limit, offset)
    const result = await this.pool.query<PostRow>(`select id from post where ${conditions.join(' and ')} order by coalesce(scheduled_at, created_at) desc limit $${values.length - 1} offset $${values.length}`, values)
    const posts = await Promise.all(result.rows.map((row) => this.getById(row.id)))
    return posts.filter((post): post is Post => Boolean(post))
  }

  async updatePost(postId: string, workspaceId: string, update: { caption?: string; scheduledFor?: string | null; isDraft?: boolean }): Promise<Post | null> {
    const values: unknown[] = []
    const assignments: string[] = []
    const add = (column: string, value: unknown) => { values.push(value); assignments.push(`${column} = $${values.length}`) }
    if (update.caption !== undefined) add('caption', update.caption)
    if (update.scheduledFor !== undefined) add('scheduled_at', update.scheduledFor)
    if (update.isDraft !== undefined) { add('is_draft', update.isDraft); add('status', update.isDraft ? 'draft' : update.scheduledFor ? 'queued' : 'publishing') }
    if (!assignments.length) return this.getById(postId)
    values.push(postId, workspaceId)
    await this.pool.query(`update post set ${assignments.join(', ')}, updated_at = now() where id = $${values.length - 1} and workspace_id = $${values.length}`, values)
    return this.getById(postId)
  }

  async deletePost(postId: string, workspaceId: string): Promise<boolean> {
    const result = await this.pool.query('delete from post where id = $1 and workspace_id = $2', [postId, workspaceId])
    return (result.rowCount ?? 0) > 0
  }

  async updateDestination(destinationId: string, update: Partial<PostDestination>): Promise<PostDestination> {
    const values: unknown[] = []
    const assignments: string[] = []
    const add = (column: string, value: unknown) => { values.push(value); assignments.push(`${column} = $${values.length}`) }
    if (update.status !== undefined) add('status', update.status)
    if (update.providerPostId !== undefined) add('provider_post_id', update.providerPostId)
    if (update.providerUrl !== undefined) add('provider_url', update.providerUrl)
    if (update.errorCode !== undefined) add('error_code', update.errorCode)
    if (update.errorMessage !== undefined) add('error_message', update.errorMessage)
    if (update.attemptCount !== undefined) add('attempt_count', update.attemptCount)
    if (update.publishedAt !== undefined) add('published_at', update.publishedAt)
    if (!assignments.length) throw new Error('No destination update supplied')
    values.push(destinationId)
    const result = await this.pool.query(`update post_target set ${assignments.join(', ')} where id = $${values.length} returning *`, values)
    const row = result.rows[0]
    if (!row) throw new Error('Destination not found')
    return { id: row.id, postId: row.post_id, connectionId: row.social_account_id, provider: row.provider, textOverride: row.caption_override ?? undefined, configuration: row.configuration ?? {}, status: row.status, providerPostId: row.provider_post_id ?? undefined, providerUrl: row.provider_url ?? undefined, errorCode: row.error_code ?? undefined, errorMessage: row.error_message ?? undefined, attemptCount: row.attempt_count, publishedAt: row.published_at ?? undefined }
  }

  async updateStatus(postId: string, status: Post['status']): Promise<void> {
    await this.pool.query('update post set status = $1, updated_at = now() where id = $2', [status, postId])
  }

  async createSchedule(input: Omit<RecurringSchedule, 'id' | 'createdAt' | 'updatedAt'>): Promise<RecurringSchedule> {
    const result = await this.pool.query(
      `insert into recurring_schedule (workspace_id, author_id, template, frequency, interval_count, next_run_at, active, last_error)
       values ($1, $2, $3::jsonb, $4, $5, $6, $7, $8) returning *`,
      [input.workspaceId, input.authorId, JSON.stringify(input.template), input.frequency, input.interval, input.nextRunAt, input.active, input.lastError ?? null],
    )
    return this.scheduleFromRow(result.rows[0])
  }

  async listSchedules(workspaceId: string): Promise<RecurringSchedule[]> {
    const result = await this.pool.query('select * from recurring_schedule where workspace_id = $1 order by next_run_at asc', [workspaceId])
    return result.rows.map((row) => this.scheduleFromRow(row))
  }

  async getSchedule(id: string, workspaceId: string): Promise<RecurringSchedule | null> {
    const result = await this.pool.query('select * from recurring_schedule where id = $1 and workspace_id = $2', [id, workspaceId])
    return result.rows[0] ? this.scheduleFromRow(result.rows[0]) : null
  }

  async updateSchedule(id: string, workspaceId: string, update: Partial<Pick<RecurringSchedule, 'template' | 'frequency' | 'interval' | 'nextRunAt' | 'active'>>): Promise<RecurringSchedule | null> {
    const values: unknown[] = []
    const assignments: string[] = []
    const add = (column: string, value: unknown) => { values.push(value); assignments.push(`${column} = $${values.length}`) }
    if (update.template !== undefined) add('template', JSON.stringify(update.template))
    if (update.frequency !== undefined) add('frequency', update.frequency)
    if (update.interval !== undefined) add('interval_count', update.interval)
    if (update.nextRunAt !== undefined) add('next_run_at', update.nextRunAt)
    if (update.active !== undefined) add('active', update.active)
    if (!assignments.length) return this.getSchedule(id, workspaceId)
    values.push(id, workspaceId)
    await this.pool.query(`update recurring_schedule set ${assignments.join(', ')}, updated_at = now() where id = $${values.length - 1} and workspace_id = $${values.length}`, values)
    return this.getSchedule(id, workspaceId)
  }

  async deleteSchedule(id: string, workspaceId: string): Promise<boolean> {
    const result = await this.pool.query('delete from recurring_schedule where id = $1 and workspace_id = $2', [id, workspaceId])
    return (result.rowCount ?? 0) > 0
  }

  async claimDueSchedules(now: string, limit: number): Promise<RecurringSchedule[]> {
    const client = await this.pool.connect()
    try {
      await client.query('begin')
      const result = await client.query('select * from recurring_schedule where active = true and next_run_at <= $1 order by next_run_at for update skip locked limit $2', [now, limit])
      for (const row of result.rows) {
        const nextRunAt = nextOccurrence(row.next_run_at, row.frequency, row.interval_count)
        await client.query('update recurring_schedule set next_run_at = $1, updated_at = now() where id = $2', [nextRunAt, row.id])
      }
      await client.query('commit')
      return result.rows.map((row) => this.scheduleFromRow(row))
    } catch (error) { await client.query('rollback'); throw error } finally { client.release() }
  }

  private scheduleFromRow(row: any): RecurringSchedule {
    return { id: row.id, workspaceId: row.workspace_id, authorId: row.author_id, template: row.template, frequency: row.frequency, interval: row.interval_count, nextRunAt: row.next_run_at, active: row.active, lastError: row.last_error ?? undefined, createdAt: row.created_at, updatedAt: row.updated_at }
  }

  async getConnectionById(connectionId: string): Promise<SocialConnection | null> {
    const result = await this.pool.query('select id, workspace_id, provider, provider_account_id, display_name, username, service_url, status, token_expires_at, scopes, external_reference, access_token_ciphertext, refresh_token_ciphertext from social_account where id = $1', [connectionId])
    const row = result.rows[0]
    if (!row) return null
    return { id: row.id, workspaceId: row.workspace_id, provider: row.provider, providerAccountId: row.provider_account_id, displayName: row.display_name, username: row.username ?? undefined, serviceUrl: row.service_url ?? undefined, status: row.status, expiresAt: row.token_expires_at, scopes: row.scopes ?? [], externalReference: row.external_reference ?? undefined, credentials: { accessToken: this.tokenCipher.decrypt(row.access_token_ciphertext), refreshToken: row.refresh_token_ciphertext ? this.tokenCipher.decrypt(row.refresh_token_ciphertext) : undefined } }
  }

  async listConnections(workspaceId: string): Promise<SocialConnection[]> {
    const result = await this.pool.query('select id from social_account where workspace_id = $1 and status <> $2 order by created_at', [workspaceId, 'revoked'])
    const connections = await Promise.all(result.rows.map((row) => this.getConnectionById(row.id)))
    return connections.filter((connection): connection is SocialConnection => Boolean(connection))
  }

  async deleteConnection(connectionId: string, workspaceId: string): Promise<boolean> { const result = await this.pool.query(`update social_account set status = 'revoked', updated_at = now() where id = $1 and workspace_id = $2`, [connectionId, workspaceId]); return (result.rowCount ?? 0) > 0 }

  async listGroups(workspaceId: string): Promise<AccountGroup[]> {
    const result = await this.pool.query('select g.id, g.workspace_id, g.name, g.created_at, g.created_at as updated_at, coalesce(array_agg(m.social_account_id) filter (where m.social_account_id is not null), \'{}\') as connection_ids from account_group g left join account_group_member m on m.group_id = g.id where g.workspace_id = $1 group by g.id order by g.created_at desc', [workspaceId])
    return result.rows.map((row) => ({ id: row.id, workspaceId: row.workspace_id, name: row.name, connectionIds: row.connection_ids ?? [], createdAt: row.created_at, updatedAt: row.updated_at }))
  }

  async createGroup(workspaceId: string, name: string, connectionIds: string[]): Promise<AccountGroup> {
    const client = await this.pool.connect()
    try {
      await client.query('begin')
      const valid = await client.query('select id from social_account where workspace_id = $1 and id = any($2::uuid[])', [workspaceId, connectionIds])
      if (valid.rowCount !== connectionIds.length) throw new Error('One or more accounts do not belong to this workspace')
      const created = await client.query('insert into account_group (workspace_id, name) values ($1, $2) returning id, workspace_id, name, created_at', [workspaceId, name])
      const group = created.rows[0]
      for (const connectionId of connectionIds) await client.query('insert into account_group_member (group_id, social_account_id) values ($1, $2)', [group.id, connectionId])
      await client.query('commit')
      return { id: group.id, workspaceId: group.workspace_id, name: group.name, connectionIds, createdAt: group.created_at, updatedAt: group.created_at }
    } catch (error) { await client.query('rollback'); throw error } finally { client.release() }
  }

  async deleteGroup(workspaceId: string, groupId: string): Promise<boolean> { const result = await this.pool.query('delete from account_group where id = $1 and workspace_id = $2', [groupId, workspaceId]); return (result.rowCount ?? 0) > 0 }

  async saveConnection(connection: SocialConnection): Promise<void> {
    if (!connection.credentials?.accessToken) throw new Error('Cannot persist a connection without an access token')
    await this.pool.query(
      `insert into social_account (id, workspace_id, provider, provider_account_id, display_name, username, service_url, access_token_ciphertext, refresh_token_ciphertext, token_expires_at, status, scopes, external_reference)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
       on conflict (workspace_id, provider, provider_account_id) do update set display_name = excluded.display_name, username = excluded.username, service_url = excluded.service_url, access_token_ciphertext = excluded.access_token_ciphertext, refresh_token_ciphertext = excluded.refresh_token_ciphertext, status = excluded.status, scopes = excluded.scopes, updated_at = now()`,
      [connection.id, connection.workspaceId, connection.provider, connection.providerAccountId, connection.displayName, connection.username ?? null, connection.serviceUrl ?? null, this.tokenCipher.encrypt(connection.credentials.accessToken), connection.credentials.refreshToken ? this.tokenCipher.encrypt(connection.credentials.refreshToken) : null, connection.expiresAt, connection.status, connection.scopes, connection.externalReference ?? null],
    )
  }

  async enqueue(input: Omit<PublishingJob, 'id' | 'status' | 'attemptCount'>): Promise<PublishingJob> {
    const result = await this.pool.query(`insert into publishing_job (post_target_id, run_at, status, idempotency_key) values ($1, $2, 'queued', $3) on conflict (idempotency_key) do update set idempotency_key = excluded.idempotency_key returning id, post_target_id, run_at, status, idempotency_key, attempt_count, last_error`, [input.destinationId, input.runAt, input.idempotencyKey])
    const row = result.rows[0]
    return { id: row.id, postId: input.postId, destinationId: row.post_target_id, runAt: row.run_at, status: row.status, idempotencyKey: row.idempotency_key, attemptCount: row.attempt_count, lastError: row.last_error ?? undefined }
  }

  async claimDue(now: string, limit: number): Promise<PublishingJob[]> {
    const result = await this.pool.query(`with due as (select id from publishing_job where status = 'queued' and run_at <= $1 order by run_at for update skip locked limit $2) update publishing_job job set status = 'running', locked_at = now(), attempt_count = job.attempt_count + 1 from due join post_target target on target.id = job.post_target_id where job.id = due.id returning job.id, job.post_target_id, target.post_id, job.run_at, job.status, job.idempotency_key, job.attempt_count, job.last_error, job.locked_at`, [now, limit])
    return result.rows.map((row) => ({ id: row.id, postId: row.post_id, destinationId: row.post_target_id, runAt: row.run_at, status: row.status, idempotencyKey: row.idempotency_key, attemptCount: row.attempt_count, lastError: row.last_error ?? undefined, lockedAt: row.locked_at ?? undefined }))
  }

  async complete(jobId: string): Promise<void> { await this.pool.query(`update publishing_job set status = 'complete', locked_at = null where id = $1`, [jobId]) }

  async fail(jobId: string, error: string, retryAt?: string): Promise<void> { await this.pool.query(`update publishing_job set status = $2, locked_at = null, last_error = $3, run_at = coalesce($4, run_at) where id = $1`, [jobId, retryAt ? 'queued' : 'failed', error, retryAt ?? null]) }

  async cancelForPost(postId: string): Promise<void> { await this.pool.query(`update publishing_job set status = 'cancelled', last_error = 'Cancelled by workspace user' where post_target_id in (select id from post_target where post_id = $1) and status in ('queued', 'running')`, [postId]) }

  async recoverStale(now: string, staleAfterMs: number): Promise<number> { const cutoff = new Date(Date.parse(now) - staleAfterMs).toISOString(); const result = await this.pool.query(`update publishing_job set status = 'queued', locked_at = null, run_at = $1, last_error = 'Recovered after a worker interruption' where status = 'running' and locked_at is not null and locked_at <= $2`, [now, cutoff]); return result.rowCount ?? 0 }
}
