create table if not exists analytics_sync_lock (
  workspace_id uuid not null references workspace(id) on delete cascade,
  account_key text not null,
  last_synced_at timestamptz not null,
  primary key (workspace_id, account_key)
);
