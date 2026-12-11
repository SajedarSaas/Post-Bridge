create table if not exists recurring_schedule (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspace(id) on delete cascade,
  author_id text not null,
  template jsonb not null,
  frequency text not null check (frequency in ('daily', 'weekly')),
  interval_count integer not null check (interval_count between 1 and 365),
  next_run_at timestamptz not null,
  active boolean not null default true,
  last_error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists recurring_schedule_due_idx on recurring_schedule(active, next_run_at);
create index if not exists recurring_schedule_workspace_idx on recurring_schedule(workspace_id, active);
