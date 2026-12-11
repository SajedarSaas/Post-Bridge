import type { Subscription, WorkspaceMember, WorkspaceRole } from '@post-bridge/domain'
import { PLANS } from '@post-bridge/billing'
import type { Pool } from 'pg'

export interface TeamRepository {
  list(workspaceId: string): Promise<WorkspaceMember[]>
  find(workspaceId: string, userId: string): Promise<WorkspaceMember | null>
  save(member: WorkspaceMember): Promise<void>
  remove(workspaceId: string, userId: string): Promise<void>
  saveInvitation(member: WorkspaceMember, tokenHash: string, expiresAt: string): Promise<void>
  acceptInvitation(tokenHash: string, userId: string, email: string, displayName: string): Promise<WorkspaceMember | null>
}

export interface TeamInviteResult { member: WorkspaceMember; inviteToken: string }

export class TeamService {
  constructor(private readonly teams: TeamRepository) {}

  async list(workspaceId: string): Promise<WorkspaceMember[]> { return this.teams.list(workspaceId) }

  async invite(subscription: Subscription, input: { email: string; displayName?: string; role?: Exclude<WorkspaceRole, 'owner'> }): Promise<TeamInviteResult> {
    if (!PLANS[subscription.plan].teams) throw new Error('Team members require the Operator plan')
    const current = await this.teams.list(subscription.workspaceId)
    if (current.filter((member) => member.status !== 'removed').length >= 10) throw new Error('A workspace can have at most 10 team members')
    const member: WorkspaceMember = { workspaceId: subscription.workspaceId, userId: `invite-${crypto.randomUUID()}`, email: input.email.toLowerCase(), displayName: input.displayName ?? input.email.split('@')[0], role: input.role ?? 'member', status: 'invited', invitedAt: new Date().toISOString() }
    const inviteToken = crypto.randomUUID() + crypto.randomUUID()
    const { createHash } = await import('node:crypto')
    await this.teams.saveInvitation(member, createHash('sha256').update(inviteToken).digest('hex'), new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString())
    return { member, inviteToken }
  }

  async accept(inviteToken: string, user: { id: string; email: string; displayName: string }): Promise<WorkspaceMember> {
    const { createHash } = await import('node:crypto')
    const member = await this.teams.acceptInvitation(createHash('sha256').update(inviteToken).digest('hex'), user.id, user.email.toLowerCase(), user.displayName)
    if (!member) throw new Error('Invitation is invalid, expired, already used, or addressed to another email')
    return member
  }

  async remove(subscription: Subscription, userId: string): Promise<void> {
    if (!PLANS[subscription.plan].teams) throw new Error('Team members require the Operator plan')
    const member = await this.teams.find(subscription.workspaceId, userId)
    if (!member || member.role === 'owner') throw new Error('Member cannot be removed')
    await this.teams.remove(subscription.workspaceId, userId)
  }
}

export class InMemoryTeamRepository implements TeamRepository {
  private readonly members = new Map<string, WorkspaceMember>()
  private readonly invitations = new Map<string, { memberKey: string; expiresAt: string }>()

  constructor(seed: WorkspaceMember[] = []) { seed.forEach((member) => this.members.set(`${member.workspaceId}:${member.userId}`, member)) }
  async list(workspaceId: string): Promise<WorkspaceMember[]> { return [...this.members.values()].filter((member) => member.workspaceId === workspaceId && member.status !== 'removed') }
  async find(workspaceId: string, userId: string): Promise<WorkspaceMember | null> { return this.members.get(`${workspaceId}:${userId}`) ?? null }
  async save(member: WorkspaceMember): Promise<void> { this.members.set(`${member.workspaceId}:${member.userId}`, member) }
  async remove(workspaceId: string, userId: string): Promise<void> { const member = await this.find(workspaceId, userId); if (member) { member.status = 'removed'; this.members.set(`${workspaceId}:${userId}`, member) } }
  async saveInvitation(member: WorkspaceMember, tokenHash: string, expiresAt: string): Promise<void> { await this.save(member); this.invitations.set(tokenHash, { memberKey: `${member.workspaceId}:${member.userId}`, expiresAt }) }
  async acceptInvitation(tokenHash: string, userId: string, email: string, displayName: string): Promise<WorkspaceMember | null> {
    const invitation = this.invitations.get(tokenHash)
    if (!invitation || Date.parse(invitation.expiresAt) <= Date.now()) return null
    const member = this.members.get(invitation.memberKey)
    if (!member || member.status !== 'invited' || member.email !== email.toLowerCase()) return null
    this.invitations.delete(tokenHash); this.members.delete(invitation.memberKey)
    const accepted = { ...member, userId, displayName: displayName || member.displayName, status: 'active' as const, joinedAt: new Date().toISOString() }
    this.members.set(`${accepted.workspaceId}:${accepted.userId}`, accepted)
    return accepted
  }
}

export class PostgresTeamRepository implements TeamRepository {
  constructor(private readonly pool: Pool) {}

  async list(workspaceId: string): Promise<WorkspaceMember[]> {
    const result = await this.pool.query(
      `select workspace_id::text, user_id::text, email, display_name, role, status, invited_at, joined_at from team_member where workspace_id = $1 and status <> 'removed'
       union all
       select wm.workspace_id::text, u.id::text, u.email, u.display_name, wm.role, 'active', null, wm.created_at
       from workspace_member wm join app_user u on u.id = wm.user_id
       where wm.workspace_id = $1 and not exists (select 1 from team_member tm where tm.workspace_id = wm.workspace_id::text and tm.user_id = wm.user_id::text)
       order by display_name`,
      [workspaceId],
    )
    return result.rows.map((row) => ({ workspaceId: row.workspace_id, userId: row.user_id, email: row.email, displayName: row.display_name, role: row.role, status: row.status, invitedAt: row.invited_at ?? undefined, joinedAt: row.joined_at ?? undefined }))
  }

  async find(workspaceId: string, userId: string): Promise<WorkspaceMember | null> {
    const member = (await this.list(workspaceId)).find((item) => item.userId === userId)
    return member ?? null
  }

  async save(member: WorkspaceMember): Promise<void> {
    await this.pool.query(
       `insert into team_member (workspace_id, user_id, email, display_name, role, status, invited_at, joined_at)
       values ($1, $2, $3, $4, $5, $6, $7, $8)
       on conflict (workspace_id, user_id) do update set email = excluded.email, display_name = excluded.display_name, role = excluded.role, status = excluded.status, invited_at = excluded.invited_at, joined_at = excluded.joined_at`,
      [member.workspaceId, member.userId, member.email, member.displayName, member.role, member.status, member.invitedAt ?? null, member.joinedAt ?? null],
    )
  }

  async remove(workspaceId: string, userId: string): Promise<void> { await this.pool.query(`update team_member set status = 'removed' where workspace_id = $1 and user_id = $2`, [workspaceId, userId]) }

  async saveInvitation(member: WorkspaceMember, tokenHash: string, expiresAt: string): Promise<void> {
    await this.pool.query(
      `insert into team_member (workspace_id, user_id, email, display_name, role, status, invited_at, invite_token_hash, invite_expires_at)
       values ($1, $2, $3, $4, $5, 'invited', $6, $7, $8)
       on conflict (workspace_id, user_id) do update set email = excluded.email, display_name = excluded.display_name, role = excluded.role, status = 'invited', invited_at = excluded.invited_at, invite_token_hash = excluded.invite_token_hash, invite_expires_at = excluded.invite_expires_at`,
      [member.workspaceId, member.userId, member.email, member.displayName, member.role, member.invitedAt ?? new Date().toISOString(), tokenHash, expiresAt],
    )
  }

  async acceptInvitation(tokenHash: string, userId: string, email: string, displayName: string): Promise<WorkspaceMember | null> {
    const client = await this.pool.connect()
    try {
      await client.query('begin')
      const found = await client.query('select workspace_id, user_id, email, display_name, role from team_member where invite_token_hash = $1 and status = \'invited\' and invite_expires_at > now() for update', [tokenHash])
      const row = found.rows[0]
      if (!row || row.email !== email.toLowerCase()) { await client.query('rollback'); return null }
      const updated = await client.query(`update team_member set user_id = $2, display_name = $3, status = 'active', joined_at = now(), invite_token_hash = null, invite_expires_at = null where workspace_id = $1 and user_id = $4 returning workspace_id::text, user_id::text, email, display_name, role, status, joined_at`, [row.workspace_id, userId, displayName || row.display_name, row.user_id])
      await client.query('commit')
      const accepted = updated.rows[0]
      return accepted ? { workspaceId: accepted.workspace_id, userId: accepted.user_id, email: accepted.email, displayName: accepted.display_name, role: accepted.role, status: accepted.status, joinedAt: accepted.joined_at } : null
    } catch (error) { await client.query('rollback'); throw error } finally { client.release() }
  }
}
