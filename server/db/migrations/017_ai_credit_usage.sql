create table if not exists ai_credit_usage (
  workspace_id text primary key,
  period_start date not null,
  credits_used integer not null default 0,
  updated_at timestamptz not null default now()
);
