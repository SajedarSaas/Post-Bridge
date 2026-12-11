import type { AccountGroup } from '@post-bridge/domain'

export interface AccountGroupRepository {
  listGroups(workspaceId: string): Promise<AccountGroup[]>
  createGroup(workspaceId: string, name: string, connectionIds: string[]): Promise<AccountGroup>
  deleteGroup(workspaceId: string, groupId: string): Promise<boolean>
}

export class AccountGroupService {
  constructor(private readonly repository: AccountGroupRepository) {}
  list(workspaceId: string): Promise<AccountGroup[]> { return this.repository.listGroups(workspaceId) }
  create(workspaceId: string, name: string, connectionIds: string[]): Promise<AccountGroup> {
    const trimmedName = name.trim()
    if (!trimmedName) throw new Error('Group name is required')
    if (new Set(connectionIds).size === 0) throw new Error('Select at least one account for the group')
    return this.repository.createGroup(workspaceId, trimmedName, [...new Set(connectionIds)])
  }
  remove(workspaceId: string, groupId: string): Promise<boolean> { return this.repository.deleteGroup(workspaceId, groupId) }
}
