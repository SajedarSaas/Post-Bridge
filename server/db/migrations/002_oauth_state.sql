-- Durable, single-use OAuth state records. Store only digests of opaque
-- browser-facing values so a database read cannot be replayed as a token.
create table if not exists oauth_state (
  state_hash text primary key,
  workspace_id text not null,
  provider text not null,
  expires_at timestamptz not null,
  connect_link_token_hash text,
  used_at timestamptz,
  created_at timestamptz not null default now()
);

create index if not exists oauth_state_expiry_idx on oauth_state(expires_at);
