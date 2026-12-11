create table if not exists post_creation_event (
  id bigserial primary key,
  workspace_id text not null,
  connection_id text not null,
  created_at timestamptz not null default now()
);
create index if not exists post_creation_event_lookup
  on post_creation_event (workspace_id, connection_id, created_at desc);
