alter table media_asset add column if not exists file_name text not null default 'uploaded-media';
alter table media_asset add column if not exists upload_expires_at timestamptz;
alter table media_asset add column if not exists upload_token_hash text;
alter table media_asset add column if not exists bytes_data bytea;
alter table media_asset add column if not exists uploaded_at timestamptz;
