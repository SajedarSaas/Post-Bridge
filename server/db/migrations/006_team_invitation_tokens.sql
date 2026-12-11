alter table team_member add column if not exists invite_token_hash text;
alter table team_member add column if not exists invite_expires_at timestamptz;
create unique index if not exists team_member_invite_token_idx on team_member(invite_token_hash) where invite_token_hash is not null;
