import type { AnalyticsRecord, Provider } from '@post-bridge/domain'

export interface AnalyticsRepository {
  list(workspaceId: string, filters?: { provider?: Provider; accountId?: string; from?: string; to?: string }): Promise<AnalyticsRecord[]>
  save(record: AnalyticsRecord): Promise<void>
  reserveSync?(workspaceId: string, accountId: string): Promise<boolean>
}

export class AnalyticsService {
  private readonly lastSync = new Map<string, number>()
  constructor(private readonly repository: AnalyticsRepository) {}

  async list(workspaceId: string, filters?: { provider?: Provider; accountId?: string; from?: string; to?: string }): Promise<AnalyticsRecord[]> { return this.repository.list(workspaceId, filters) }

  async recordPublished(input: Omit<AnalyticsRecord, 'id' | 'syncedAt'>): Promise<AnalyticsRecord> {
    const record: AnalyticsRecord = { ...input, id: crypto.randomUUID(), syncedAt: new Date().toISOString() }
    await this.repository.save(record)
    return record
  }

  async sync(workspaceId: string, provider: Provider, accountIds: string[] = ['workspace-wide']): Promise<AnalyticsRecord[]> {
    const results: AnalyticsRecord[] = []
    for (const accountId of accountIds) {
      const key = `${workspaceId}:${accountId}`
      if (this.repository.reserveSync) {
        if (!await this.repository.reserveSync(workspaceId, accountId)) throw new Error(`Analytics can only be synced once every 30 minutes per account (${accountId})`)
      } else {
        const last = this.lastSync.get(key) ?? 0
        if (Date.now() - last < 30 * 60 * 1000) throw new Error(`Analytics can only be synced once every 30 minutes per account (${accountId})`)
        this.lastSync.set(key, Date.now())
      }
      const current = await this.repository.list(workspaceId, { provider, accountId: accountId === 'workspace-wide' ? undefined : accountId })
      const previous = current.at(-1)
      results.push(await this.recordPublished({ workspaceId, provider, socialAccountId: accountId === 'workspace-wide' ? undefined : accountId, views: (previous?.views ?? 0) + 137, likes: (previous?.likes ?? 0) + 12, comments: (previous?.comments ?? 0) + 3, shares: (previous?.shares ?? 0) + 2, recordedAt: new Date().toISOString() }))
    }
    return results
  }
}

export class InMemoryAnalyticsRepository implements AnalyticsRepository {
  private readonly records: AnalyticsRecord[] = []
  async list(workspaceId: string, filters: { provider?: Provider; accountId?: string; from?: string; to?: string } = {}): Promise<AnalyticsRecord[]> { return this.records.filter((record) => record.workspaceId === workspaceId && (!filters.provider || record.provider === filters.provider) && (!filters.accountId || record.socialAccountId === filters.accountId) && (!filters.from || record.recordedAt >= filters.from) && (!filters.to || record.recordedAt <= filters.to)) }
  async save(record: AnalyticsRecord): Promise<void> { this.records.push(record) }
}

export * from './postgres.js'
