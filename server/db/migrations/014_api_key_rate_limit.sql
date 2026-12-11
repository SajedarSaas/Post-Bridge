create table if not exists api_key_rate_limit (
  api_key_id uuid primary key references api_key(id) on delete cascade,
  window_started_at timestamptz not null,
  request_count integer not null default 0
);
