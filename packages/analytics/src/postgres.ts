import type { Pool } from 'pg'
import type { AnalyticsRecord, Provider } from '@post-bridge/domain'
import type { AnalyticsRepository } from './index.js'

export class PostgresAnalyticsRepository implements AnalyticsRepository {
  constructor(private readonly pool: Pool) {}
  async list(workspaceId: string, filters: { provider?: Provider; accountId?: string; from?: string; to?: string } = {}): Promise<AnalyticsRecord[]> {
    const values: unknown[] = [workspaceId]; const conditions = ['workspace_id = $1']
    if (filters.provider) { values.push(filters.provider); conditions.push(`provider = $${values.length}`) }
    if (filters.accountId) { values.push(filters.accountId); conditions.push(`social_account_id = $${values.length}`) }
    if (filters.from) { values.push(filters.from); conditions.push(`recorded_at >= $${values.length}`) }
    if (filters.to) { values.push(filters.to); conditions.push(`recorded_at <= $${values.length}`) }
    const result = await this.pool.query(`select id, workspace_id, post_target_id, social_account_id, provider, views, likes, comments, shares, recorded_at, synced_at from analytics_record where ${conditions.join(' and ')} order by recorded_at asc`, values)
    return result.rows.map((row) => ({ id: row.id, workspaceId: row.workspace_id, destinationId: row.post_target_id ?? undefined, socialAccountId: row.social_account_id ?? undefined, provider: row.provider, views: Number(row.views), likes: Number(row.likes), comments: Number(row.comments), shares: Number(row.shares), recordedAt: row.recorded_at, syncedAt: row.synced_at }))
  }
  async save(record: AnalyticsRecord): Promise<void> { await this.pool.query('insert into analytics_record (id, workspace_id, post_target_id, social_account_id, provider, views, likes, comments, shares, recorded_at, synced_at) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)', [record.id, record.workspaceId, record.destinationId ?? null, record.socialAccountId ?? null, record.provider, record.views, record.likes, record.comments, record.shares, record.recordedAt, record.syncedAt]) }
  async reserveSync(workspaceId: string, accountId: string): Promise<boolean> {
    const result = await this.pool.query(`insert into analytics_sync_lock (workspace_id, account_key, last_synced_at) values ($1, $2, now()) on conflict (workspace_id, account_key) do update set last_synced_at = now() where analytics_sync_lock.last_synced_at <= now() - interval '30 minutes' returning account_key`, [workspaceId, accountId])
    return (result.rowCount ?? 0) > 0
  }
}
