create table if not exists mcp_oauth_client (
  client_id text primary key,
  client_name text,
  redirect_uris jsonb not null,
  created_at timestamptz not null default now()
);
create table if not exists mcp_oauth_code (
  code_hash text primary key,
  client_id text not null references mcp_oauth_client(client_id) on delete cascade,
  redirect_uri text not null,
  code_challenge text not null,
  api_key_ciphertext text not null,
  scope text not null,
  expires_at timestamptz not null,
  used_at timestamptz
);
create table if not exists mcp_oauth_token (
  token_hash text primary key,
  api_key_ciphertext text not null,
  scope text not null,
  expires_at timestamptz not null,
  revoked_at timestamptz
);
