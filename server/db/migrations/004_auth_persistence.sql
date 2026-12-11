create table if not exists auth_session (
  token_hash text primary key,
  user_id uuid not null references app_user(id) on delete cascade,
  workspace_id uuid not null references workspace(id) on delete cascade,
  expires_at timestamptz not null,
  created_at timestamptz not null default now()
);

create index if not exists auth_session_expiry_idx on auth_session(expires_at);

create table if not exists email_code (
  email text primary key,
  code_hash text not null,
  expires_at timestamptz not null,
  attempts integer not null default 0,
  created_at timestamptz not null default now()
);

create table if not exists google_auth_state (
  state_hash text primary key,
  expires_at timestamptz not null,
  used_at timestamptz,
  created_at timestamptz not null default now()
);
