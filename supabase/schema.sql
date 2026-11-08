-- Run once in the Supabase SQL Editor before starting LetItSync.
-- The server uses a secret API key with service_role privileges. Browsers get no database key.
begin;

-- Preserve the previous installation's room table on a branding upgrade.
do $$
declare old_name text := concat('blast', 'loop_rooms');
begin
  if to_regclass('public.' || old_name) is not null and to_regclass('public.letitsync_rooms') is null then
    execute format('alter table public.%I rename to letitsync_rooms', old_name);
  end if;
end $$;

create table if not exists public.letitsync_rooms (
  code text primary key check (code ~ '^[A-Z0-9]{3,8}$'),
  data jsonb not null
);

alter table public.letitsync_rooms drop constraint if exists letitsync_room_payload;
alter table public.letitsync_rooms add constraint letitsync_room_payload check (
  jsonb_typeof(data) = 'object' and data ? 'code'
  and jsonb_typeof(data->'code') = 'string' and data->>'code' = code
);
alter table public.letitsync_rooms enable row level security;
revoke all on public.letitsync_rooms from public, anon, authenticated;
grant select, insert, update, delete on public.letitsync_rooms to service_role;
-- Also override permissive policies retained from an earlier installation.
drop policy if exists letitsync_server_only on public.letitsync_rooms;
create policy letitsync_server_only on public.letitsync_rooms as restrictive
  for all to anon, authenticated using (false) with check (false);
-- No anon/authenticated policies: room tokens are checked by the LetItSync server.

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'letitsync-audio', 'letitsync-audio', false, 26214400,
  array['audio/mpeg', 'audio/mp4', 'audio/wav', 'audio/ogg', 'audio/flac',
        'audio/aac', 'audio/aiff', 'audio/webm', 'image/jpeg', 'image/png', 'image/webp']
)
on conflict (id) do update set public = false,
  file_size_limit = excluded.file_size_limit,
  allowed_mime_types = excluded.allowed_mime_types;

-- Restrictive policies override any pre-existing broad anon/authenticated policies.
-- Existing installations may continue using their existing private bucket via SUPABASE_BUCKET.
drop policy if exists letitsync_private_objects on storage.objects;
create policy letitsync_private_objects on storage.objects as restrictive
  for all to anon, authenticated
  using (bucket_id not in ('letitsync-audio', concat('blast', 'loop-audio')))
  with check (bucket_id not in ('letitsync-audio', concat('blast', 'loop-audio')));
update storage.buckets set public = false where id = concat('blast', 'loop-audio');

commit;
