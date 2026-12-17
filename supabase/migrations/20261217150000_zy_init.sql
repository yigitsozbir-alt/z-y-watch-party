-- =====================================================================
-- Z&Y — Two hearts. One screen.
-- Schema, Row Level Security and Realtime authorization for a private
-- two-person watch room. Run once in the Supabase SQL editor (or with
-- `supabase db push`). Safe to re-run: every object is created idempotently.
-- =====================================================================

-- ---------------------------------------------------------------------
-- 1. Members allowlist: exactly two seats ("yigit" and "zumra").
--    A Supabase Auth user is a member when its CONFIRMED e-mail matches
--    the seat's e-mail. Change the e-mails below (and the matching
--    NEXT_PUBLIC_ZY_*_EMAIL variables) before creating the two users.
-- ---------------------------------------------------------------------
create table if not exists public.room_members (
  room_id      text        not null default 'zy',
  slot         text        not null check (slot in ('yigit', 'zumra')),
  display_name text        not null check (char_length(display_name) between 1 and 40),
  email        text        not null,
  last_seen_at timestamptz,
  primary key (room_id, slot),
  unique (room_id, email)
);

insert into public.room_members (room_id, slot, display_name, email) values
  ('zy', 'yigit', 'Yiğit', 'yigit@zy.example.com'),
  ('zy', 'zumra', 'Zümra', 'zumra@zy.example.com')
on conflict (room_id, slot) do nothing;

-- The caller's seat in a room (null when the caller is not a member).
-- SECURITY DEFINER so it can read auth.users; search_path pinned.
create or replace function public.zy_my_slot(p_room text)
returns text
language sql
stable
security definer
set search_path = ''
as $$
  select m.slot
  from public.room_members m
  join auth.users u on lower(u.email) = lower(m.email)
  where m.room_id = p_room
    and u.id = auth.uid()
    and u.email_confirmed_at is not null
    and u.deleted_at is null
    and (u.banned_until is null or u.banned_until < now())
  limit 1
$$;

create or replace function public.zy_is_member(p_room text)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select public.zy_my_slot(p_room) is not null
$$;

-- ---------------------------------------------------------------------
-- 2. Shared playback state: one row per room, last-writer-wins.
-- ---------------------------------------------------------------------
create table if not exists public.room_state (
  room_id    text primary key,
  video_id   text check (video_id ~ '^[A-Za-z0-9_-]{11}$'),
  playing    boolean          not null default false,
  pos        double precision not null default 0 check (pos >= 0 and pos < 10000000),
  state_at   bigint           not null default 0,   -- server-synced epoch ms at which `pos` was true
  event_id   text check (char_length(event_id) <= 64),
  updated_by uuid,
  updated_at timestamptz      not null default now()
);

insert into public.room_state (room_id) values ('zy') on conflict (room_id) do nothing;

-- ---------------------------------------------------------------------
-- 3. Chat messages (persisted so a refresh keeps the history).
-- ---------------------------------------------------------------------
create table if not exists public.messages (
  id          uuid primary key default gen_random_uuid(),
  room_id     text        not null,
  sender_id   uuid        not null default auth.uid(),
  sender_slot text        not null default '',
  body        text        not null check (char_length(body) between 1 and 1000),
  created_at  timestamptz not null default now()
);

create index if not exists messages_room_created_idx on public.messages (room_id, created_at desc);

-- Never trust the client for identity or time: stamp them server-side.
create or replace function public.zy_stamp_message()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  new.sender_id   := auth.uid();
  new.sender_slot := coalesce(public.zy_my_slot(new.room_id), '');
  new.created_at  := now();
  return new;
end
$$;

drop trigger if exists zy_stamp_message on public.messages;
create trigger zy_stamp_message
  before insert on public.messages
  for each row execute function public.zy_stamp_message();

-- ---------------------------------------------------------------------
-- 4. Row Level Security
-- ---------------------------------------------------------------------
alter table public.room_members enable row level security;
alter table public.room_state   enable row level security;
alter table public.messages     enable row level security;

drop policy if exists "zy members read members" on public.room_members;
create policy "zy members read members" on public.room_members
  for select to authenticated
  using (public.zy_is_member(room_id));

drop policy if exists "zy members read state" on public.room_state;
create policy "zy members read state" on public.room_state
  for select to authenticated
  using (public.zy_is_member(room_id));

drop policy if exists "zy members update state" on public.room_state;
create policy "zy members update state" on public.room_state
  for update to authenticated
  using (public.zy_is_member(room_id))
  with check (public.zy_is_member(room_id) and updated_by = auth.uid());

drop policy if exists "zy members read messages" on public.messages;
create policy "zy members read messages" on public.messages
  for select to authenticated
  using (public.zy_is_member(room_id));

drop policy if exists "zy members send messages" on public.messages;
create policy "zy members send messages" on public.messages
  for insert to authenticated
  with check (
    public.zy_is_member(room_id)
    and sender_id = auth.uid()
    and sender_slot = public.zy_my_slot(room_id)
  );

-- Least privilege: anon gets nothing, authenticated only what it needs.
revoke all on public.room_members, public.room_state, public.messages from anon;
revoke all on public.room_members, public.room_state, public.messages from authenticated;
grant select on public.room_members to authenticated;
grant select on public.room_state to authenticated;
grant update (video_id, playing, pos, state_at, event_id, updated_by, updated_at) on public.room_state to authenticated;
grant select on public.messages to authenticated;
grant insert (id, room_id, body) on public.messages to authenticated;

-- ---------------------------------------------------------------------
-- 5. RPCs
-- ---------------------------------------------------------------------
-- Server clock in epoch ms (clients estimate their clock offset with it).
create or replace function public.zy_now_ms()
returns bigint
language sql
volatile
security invoker
set search_path = ''
as $$
  select (extract(epoch from clock_timestamp()) * 1000)::bigint
$$;

-- Who am I in this room? Returns null for non-members.
create or replace function public.zy_whoami(p_room text)
returns table (slot text, display_name text)
language sql
stable
security definer
set search_path = ''
as $$
  select m.slot, m.display_name
  from public.room_members m
  where m.room_id = p_room
    and m.slot = public.zy_my_slot(p_room)
$$;

-- Last-writer-wins update of the shared playback state. Runs with the
-- caller's rights, so the RLS policies above still apply. A timestamp
-- more than 5 s in the future is clamped so a wrong device clock can
-- never freeze the room.
create or replace function public.zy_set_state(
  p_room     text,
  p_video_id text,
  p_playing  boolean,
  p_pos      double precision,
  p_state_at bigint,
  p_event_id text
)
returns boolean
language plpgsql
volatile
security invoker
set search_path = ''
as $$
declare
  v_now bigint := (extract(epoch from clock_timestamp()) * 1000)::bigint;
  v_at  bigint := least(p_state_at, v_now + 5000);
  v_n   integer;
begin
  update public.room_state s
     set video_id   = p_video_id,
         playing    = p_playing,
         pos        = greatest(0, p_pos),
         state_at   = v_at,
         event_id   = p_event_id,
         updated_by = auth.uid(),
         updated_at = now()
   where s.room_id = p_room
     and s.state_at <= v_at;
  get diagnostics v_n = row_count;
  return v_n > 0;
end
$$;

-- Presence helper: remember when each member was last active.
create or replace function public.zy_touch(p_room text)
returns void
language sql
volatile
security definer
set search_path = ''
as $$
  update public.room_members
     set last_seen_at = now()
   where room_id = p_room
     and slot = public.zy_my_slot(p_room)
$$;

revoke execute on function public.zy_my_slot(text)   from public, anon;
revoke execute on function public.zy_is_member(text) from public, anon;
revoke execute on function public.zy_now_ms()        from public, anon;
revoke execute on function public.zy_whoami(text)    from public, anon;
revoke execute on function public.zy_set_state(text, text, boolean, double precision, bigint, text) from public, anon;
revoke execute on function public.zy_touch(text)     from public, anon;
revoke execute on function public.zy_stamp_message() from public, anon, authenticated;

grant execute on function public.zy_my_slot(text)   to authenticated;
grant execute on function public.zy_is_member(text) to authenticated;
grant execute on function public.zy_now_ms()        to authenticated;
grant execute on function public.zy_whoami(text)    to authenticated;
grant execute on function public.zy_set_state(text, text, boolean, double precision, bigint, text) to authenticated;
grant execute on function public.zy_touch(text)     to authenticated;

-- ---------------------------------------------------------------------
-- 6. Realtime authorization (private channel "room:<room_id>").
--    Broadcast (playback events, chat, reactions) and Presence are only
--    available to the two members. Also turn OFF "Allow public access"
--    in Realtime settings so public channels cannot be used at all.
-- ---------------------------------------------------------------------
drop policy if exists "zy members receive" on realtime.messages;
create policy "zy members receive" on realtime.messages
  for select to authenticated
  using (
    realtime.messages.extension in ('broadcast', 'presence')
    and (select realtime.topic()) like 'room:%'
    and public.zy_is_member(substr((select realtime.topic()), 6))
  );

drop policy if exists "zy members send" on realtime.messages;
create policy "zy members send" on realtime.messages
  for insert to authenticated
  with check (
    realtime.messages.extension in ('broadcast', 'presence')
    and (select realtime.topic()) like 'room:%'
    and public.zy_is_member(substr((select realtime.topic()), 6))
  );
