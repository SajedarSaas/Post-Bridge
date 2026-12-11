-- PostgreSQL baseline schema. Provider tokens and API keys must be encrypted/hashed
-- by the application before persistence.

create extension if not exists pgcrypto;

create table if not exists app_user (
  id uuid primary key default gen_random_uuid(),
  email text not null unique,
  display_name text not null,
  auth_provider text not null default 'email',
  created_at timestamptz not null default now(),
  deleted_at timestamptz
);

create table if not exists workspace (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  owner_id uuid not null references app_user(id),
  timezone text not null default 'Asia/Kathmandu',
  locale text not null default 'en',
  created_at timestamptz not null default now()
);

create table if not exists workspace_member (
  workspace_id uuid not null references workspace(id) on delete cascade,
  user_id uuid not null references app_user(id) on delete cascade,
  role text not null default 'member',
  created_at timestamptz not null default now(),
  primary key (workspace_id, user_id)
);

create table if not exists subscription (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null unique references workspace(id) on delete cascade,
  plan text not null default 'free',
  status text not null default 'active',
  account_cap integer not null default 1,
  stripe_customer_id text,
  stripe_subscription_id text,
  trial_ends_at timestamptz,
  current_period_end timestamptz,
  created_at timestamptz not null default now()
);

create table if not exists social_account (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspace(id) on delete cascade,
  provider text not null,
  provider_account_id text not null,
  display_name text not null,
  username text,
  access_token_ciphertext text not null,
  refresh_token_ciphertext text,
  token_expires_at timestamptz,
  status text not null default 'active',
  scopes text[] not null default '{}',
  external_reference text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (workspace_id, provider, provider_account_id)
);

create table if not exists account_group (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspace(id) on delete cascade,
  name text not null,
  created_at timestamptz not null default now()
);

create table if not exists account_group_member (
  group_id uuid not null references account_group(id) on delete cascade,
  social_account_id uuid not null references social_account(id) on delete cascade,
  primary key (group_id, social_account_id)
);

create table if not exists media_asset (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspace(id) on delete cascade,
  storage_key text not null,
  mime_type text not null,
  byte_size bigint not null,
  kind text not null,
  width integer,
  height integer,
  duration_seconds numeric,
  thumbnail_key text,
  created_at timestamptz not null default now()
);

create table if not exists post (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspace(id) on delete cascade,
  author_id uuid not null references app_user(id),
  caption text not null default '',
  status text not null default 'draft',
  source text not null default 'dashboard',
  is_draft boolean not null default false,
  scheduled_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists post_asset (
  post_id uuid not null references post(id) on delete cascade,
  media_asset_id uuid not null references media_asset(id) on delete restrict,
  sort_order integer not null default 0,
  primary key (post_id, media_asset_id)
);

create table if not exists post_target (
  id uuid primary key default gen_random_uuid(),
  post_id uuid not null references post(id) on delete cascade,
  social_account_id uuid not null references social_account(id) on delete restrict,
  provider text not null,
  caption_override text,
  configuration jsonb not null default '{}',
  status text not null default 'pending',
  provider_post_id text,
  provider_url text,
  error_code text,
  error_message text,
  attempt_count integer not null default 0,
  published_at timestamptz,
  unique (post_id, social_account_id)
);

create table if not exists publishing_job (
  id uuid primary key default gen_random_uuid(),
  post_target_id uuid not null references post_target(id) on delete cascade,
  run_at timestamptz not null,
  status text not null default 'queued',
  idempotency_key text not null unique,
  locked_at timestamptz,
  attempt_count integer not null default 0,
  last_error text
);

create table if not exists api_key (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspace(id) on delete cascade,
  name text not null,
  key_prefix text not null,
  key_hash text not null unique,
  scopes text[] not null default '{read,write}',
  last_used_at timestamptz,
  revoked_at timestamptz,
  created_at timestamptz not null default now()
);

create table if not exists api_idempotency_key (
  workspace_id uuid not null references workspace(id) on delete cascade,
  api_key_id uuid not null references api_key(id) on delete cascade,
  idempotency_key text not null,
  request_fingerprint text not null,
  post_id uuid not null references post(id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key (workspace_id, api_key_id, idempotency_key)
);

create table if not exists connect_link (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspace(id) on delete cascade,
  token_hash text not null unique,
  provider text,
  external_reference text,
  expires_at timestamptz not null,
  used_at timestamptz,
  created_at timestamptz not null default now()
);

create table if not exists analytics_record (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspace(id) on delete cascade,
  post_target_id uuid references post_target(id) on delete cascade,
  social_account_id uuid references social_account(id) on delete cascade,
  provider text not null,
  views bigint not null default 0,
  likes bigint not null default 0,
  comments bigint not null default 0,
  shares bigint not null default 0,
  recorded_at timestamptz not null,
  synced_at timestamptz not null default now()
);

create table if not exists account_deletion_request (
  id uuid primary key default gen_random_uuid(),
  user_id text not null,
  workspace_id text not null,
  requested_at timestamptz not null default now(),
  purge_after timestamptz not null,
  status text not null default 'pending',
  cancelled_at timestamptz
);

create unique index if not exists account_deletion_pending_idx on account_deletion_request(user_id) where status = 'pending';

create index if not exists post_workspace_status_idx on post(workspace_id, status);
create index if not exists job_due_idx on publishing_job(status, run_at);
create index if not exists analytics_workspace_time_idx on analytics_record(workspace_id, recorded_at);
