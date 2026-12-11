import type { CreatePostInput, PostAsset, PlatformConfiguration, Provider } from '@post-bridge/domain'

export type RecurrenceFrequency = 'daily' | 'weekly'

export interface RecurringScheduleTemplate {
  caption: string
  assets?: PostAsset[]
  assetIds?: string[]
  destinations: Array<{
    connectionId: string
    provider: Provider
    textOverride?: string
    configuration?: PlatformConfiguration
  }>
}

export interface RecurringSchedule {
  id: string
  workspaceId: string
  authorId: string
  template: RecurringScheduleTemplate
  frequency: RecurrenceFrequency
  interval: number
  nextRunAt: string
  active: boolean
  lastError?: string
  createdAt: string
  updatedAt: string
}

export interface RecurringScheduleRepository {
  createSchedule(input: Omit<RecurringSchedule, 'id' | 'createdAt' | 'updatedAt'>): Promise<RecurringSchedule>
  listSchedules(workspaceId: string): Promise<RecurringSchedule[]>
  getSchedule(id: string, workspaceId: string): Promise<RecurringSchedule | null>
  updateSchedule(id: string, workspaceId: string, update: Partial<Pick<RecurringSchedule, 'template' | 'frequency' | 'interval' | 'nextRunAt' | 'active'>>): Promise<RecurringSchedule | null>
  deleteSchedule(id: string, workspaceId: string): Promise<boolean>
  claimDueSchedules(now: string, limit: number): Promise<RecurringSchedule[]>
}

export function nextOccurrence(at: string, frequency: RecurrenceFrequency, interval: number): string {
  const date = new Date(at)
  date.setUTCDate(date.getUTCDate() + (frequency === 'daily' ? interval : interval * 7))
  return date.toISOString()
}

export class RecurringScheduleService {
  constructor(private readonly repository: RecurringScheduleRepository) {}

  async create(input: Omit<RecurringSchedule, 'id' | 'createdAt' | 'updatedAt'>): Promise<RecurringSchedule> {
    if (!input.template.caption.trim() && !input.template.assets?.length && !input.template.assetIds?.length) throw new Error('A recurring post needs a caption or media')
    if (!input.template.destinations.length) throw new Error('A recurring post needs at least one destination')
    if (!Number.isInteger(input.interval) || input.interval < 1 || input.interval > 365) throw new Error('Recurring interval must be between 1 and 365')
    if (Date.parse(input.nextRunAt) !== Date.parse(input.nextRunAt)) throw new Error('nextRunAt must be a valid ISO date')
    return this.repository.createSchedule(input)
  }

  list(workspaceId: string): Promise<RecurringSchedule[]> { return this.repository.listSchedules(workspaceId) }
  get(id: string, workspaceId: string): Promise<RecurringSchedule | null> { return this.repository.getSchedule(id, workspaceId) }
  update(id: string, workspaceId: string, update: Partial<Pick<RecurringSchedule, 'template' | 'frequency' | 'interval' | 'nextRunAt' | 'active'>>): Promise<RecurringSchedule | null> { return this.repository.updateSchedule(id, workspaceId, update) }
  remove(id: string, workspaceId: string): Promise<boolean> { return this.repository.deleteSchedule(id, workspaceId) }

  async materializeDue(now: string, limit: number, createPost: (input: CreatePostInput) => Promise<unknown>): Promise<number> {
    const due = await this.repository.claimDueSchedules(now, limit)
    let created = 0
    for (const schedule of due) {
      try {
        await createPost({ ...schedule.template, workspaceId: schedule.workspaceId, authorId: schedule.authorId, scheduledFor: schedule.nextRunAt, source: 'api', isDraft: false })
        created += 1
      } catch (error) {
        // The occurrence has already been claimed; the next run remains intact and the
        // worker can surface the failure through its logs without duplicating a post.
        console.error(`Recurring schedule ${schedule.id} failed`, error)
      }
    }
    return created
  }
}
