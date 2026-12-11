create table if not exists team_member (
  workspace_id text not null,
  user_id text not null,
  email text not null,
  display_name text not null,
  role text not null default 'member',
  status text not null default 'invited',
  invited_at timestamptz,
  joined_at timestamptz,
  created_at timestamptz not null default now(),
  primary key (workspace_id, user_id)
);

create index if not exists team_member_workspace_idx on team_member(workspace_id, status);
