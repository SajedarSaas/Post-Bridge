alter table media_asset add column if not exists processing_status text not null default 'ready';
alter table media_asset add column if not exists processing_error text;
alter table media_asset add column if not exists processed_at timestamptz;
