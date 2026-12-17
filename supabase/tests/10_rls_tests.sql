\set ON_ERROR_STOP 1
-- helper: run the rest of a transaction as a given user
create or replace function pg_temp.as_user(p_uid text, p_topic text default 'room:zy') returns void language plpgsql as $$
begin
  perform set_config('request.jwt.claims', json_build_object('sub', p_uid, 'role', 'authenticated')::text, true);
  perform set_config('realtime.topic', p_topic, true);
end $$;

-- ===== 1. Member Yiğit =====
begin;
select pg_temp.as_user('11111111-1111-1111-1111-111111111111');
set local role authenticated;
do $$
declare r record; ok boolean; n int;
begin
  select * into r from public.zy_whoami('zy');
  if r.slot is distinct from 'yigit' then raise exception 'T1 whoami: expected yigit, got %', r.slot; end if;
  if (select count(*) from public.room_state) <> 1 then raise exception 'T1 member must see room_state'; end if;
  if (select count(*) from public.room_members) <> 2 then raise exception 'T1 member must see both members'; end if;
  ok := public.zy_set_state('zy', 'dQw4w9WgXcQ', true, 12.5, 1000, 'evt-1');
  if not ok then raise exception 'T1 set_state should succeed'; end if;
  ok := public.zy_set_state('zy', 'dQw4w9WgXcQ', false, 99, 999, 'evt-old');
  if ok then raise exception 'T1 LWW: older state must be rejected'; end if;
  if (select pos from public.room_state where room_id='zy') <> 12.5 then raise exception 'T1 LWW: older state overwrote'; end if;
  ok := public.zy_set_state('zy', 'dQw4w9WgXcQ', false, 20, 9000000000000, 'evt-future');
  if (select state_at from public.room_state) > (extract(epoch from clock_timestamp())*1000)::bigint + 6000 then
    raise exception 'T1 future timestamp was not clamped'; end if;
  if (select updated_by from public.room_state) <> '11111111-1111-1111-1111-111111111111' then raise exception 'T1 updated_by'; end if;
  -- message: spoofed sender is overwritten by the trigger
  insert into public.messages (id, room_id, body) values ('aaaaaaaa-0000-0000-0000-000000000001', 'zy', 'merhaba');
  if (select sender_slot from public.messages where id='aaaaaaaa-0000-0000-0000-000000000001') <> 'yigit' then raise exception 'T1 sender_slot'; end if;
  begin
    insert into public.messages (id, room_id, body, sender_slot) values (gen_random_uuid(), 'zy', 'spoof', 'zumra');
    raise exception 'T1 inserting sender_slot directly must be denied';
  exception when insufficient_privilege then null; end;
  begin
    update public.room_state set updated_by = '22222222-2222-2222-2222-222222222222';
    raise exception 'T1 spoofing updated_by must be denied';
  exception when insufficient_privilege then null; end;
  begin
    update public.room_state set room_id = 'hijack';
    raise exception 'T1 updating room_id must be denied';
  exception when insufficient_privilege then null; end;
  begin
    delete from public.messages;
    raise exception 'T1 delete must be denied';
  exception when insufficient_privilege then null; end;
  begin
    insert into public.messages (id, room_id, body) values (gen_random_uuid(), 'zy', repeat('x', 1001));
    raise exception 'T1 body > 1000 chars must be rejected';
  exception when check_violation then null; end;
  begin
    perform public.zy_set_state('zy', 'not-an-id', true, 0, 99999999999999, 'evt-bad');
    raise exception 'T1 invalid video id must be rejected';
  exception when check_violation then null; end;
  if public.zy_now_ms() < 1700000000000 then raise exception 'T1 server time'; end if;
  perform public.zy_touch('zy');
  -- realtime: member may join, send and receive on room:zy
  insert into realtime.messages (topic, extension, event) values ('room:zy', 'broadcast', 'state');
  insert into realtime.messages (topic, extension, event) values ('room:zy', 'presence', 'track');
  if (select count(*) from realtime.messages) <> 2 then raise exception 'T1 realtime select'; end if;
  raise notice 'T1 member Yiğit: OK';
end $$;
rollback;

-- Yiğit may not use a different room topic
begin;
select pg_temp.as_user('11111111-1111-1111-1111-111111111111', 'room:other');
set local role authenticated;
do $$ begin
  begin
    insert into realtime.messages (topic, extension, event) values ('room:other', 'broadcast', 'x');
    raise exception 'T2 foreign topic must be denied';
  exception when insufficient_privilege then null; end;
  raise notice 'T2 foreign topic denied: OK';
end $$;
rollback;

-- ===== 3. Member Zümra (e-mail stored with different case) =====
begin;
select pg_temp.as_user('22222222-2222-2222-2222-222222222222');
set local role authenticated;
do $$ declare r record; begin
  select * into r from public.zy_whoami('zy');
  if r.slot is distinct from 'zumra' then raise exception 'T3 whoami zumra, got %', r.slot; end if;
  insert into public.messages (id, room_id, body) values (gen_random_uuid(), 'zy', 'selam');
  if (select count(*) from public.messages where sender_slot='zumra') <> 1 then raise exception 'T3 zumra message'; end if;
  raise notice 'T3 member Zümra (case-insensitive e-mail): OK';
end $$;
rollback;

-- ===== 4. Stranger with a valid account =====
begin;
-- a member's message exists, so "sees nothing" below is a real check
select pg_temp.as_user('11111111-1111-1111-1111-111111111111');
set local role authenticated;
insert into public.messages (id, room_id, body) values (gen_random_uuid(), 'zy', 'yalnızca ikimiz');
reset role;
select pg_temp.as_user('33333333-3333-3333-3333-333333333333');
set local role authenticated;
do $$ declare ok boolean; begin
  if exists (select 1 from public.zy_whoami('zy')) then raise exception 'T4 stranger whoami must be empty'; end if;
  if (select count(*) from public.room_state) <> 0 then raise exception 'T4 stranger sees state'; end if;
  if (select count(*) from public.messages) <> 0 then raise exception 'T4 stranger sees messages'; end if;
  if (select count(*) from public.room_members) <> 0 then raise exception 'T4 stranger sees members'; end if;
  ok := public.zy_set_state('zy', 'dQw4w9WgXcQ', true, 1, 99999999999999, 'evt-x');
  if ok then raise exception 'T4 stranger changed state'; end if;
  begin
    insert into public.messages (id, room_id, body) values (gen_random_uuid(), 'zy', 'hi');
    raise exception 'T4 stranger message must be denied';
  exception when insufficient_privilege then null; end;
  begin
    insert into realtime.messages (topic, extension, event) values ('room:zy', 'broadcast', 'state');
    raise exception 'T4 stranger realtime send must be denied';
  exception when insufficient_privilege then null; end;
  perform public.zy_touch('zy');
  raise notice 'T4 stranger fully denied: OK';
end $$;
rollback;
-- realtime receive for stranger: rows exist (inserted as postgres) but are invisible
begin;
insert into realtime.messages (topic, extension, event) values ('room:zy', 'broadcast', 'state');
select pg_temp.as_user('33333333-3333-3333-3333-333333333333');
set local role authenticated;
do $$ begin
  if (select count(*) from realtime.messages) <> 0 then raise exception 'T4b stranger can read realtime'; end if;
  raise notice 'T4b stranger cannot receive: OK';
end $$;
rollback;

-- ===== 5. Unconfirmed account whose e-mail is put in the allowlist =====
begin;
-- a member's message exists, so "sees nothing" below is a real check
select pg_temp.as_user('11111111-1111-1111-1111-111111111111');
set local role authenticated;
insert into public.messages (id, room_id, body) values (gen_random_uuid(), 'zy', 'yalnızca ikimiz');
reset role;
update public.room_members set email = 'zumra-unconfirmed@zy.example.com' where slot = 'zumra';
select pg_temp.as_user('44444444-4444-4444-4444-444444444444');
set local role authenticated;
do $$ begin
  if exists (select 1 from public.zy_whoami('zy')) then raise exception 'T5 unconfirmed must not be a member'; end if;
  if (select count(*) from public.messages) <> 0 then raise exception 'T5 unconfirmed reads messages'; end if;
  if (select count(*) from public.room_state) <> 0 then raise exception 'T5 unconfirmed reads state'; end if;
  raise notice 'T5 unconfirmed e-mail rejected: OK';
end $$;
rollback;

-- ===== 6. anon role (no login) =====
begin;
set local role anon;
do $$ begin
  begin perform 1 from public.room_state; raise exception 'T6 anon read state'; exception when insufficient_privilege then null; end;
  begin perform 1 from public.messages; raise exception 'T6 anon read messages'; exception when insufficient_privilege then null; end;
  begin perform 1 from public.room_members; raise exception 'T6 anon read members'; exception when insufficient_privilege then null; end;
  begin perform public.zy_now_ms(); raise exception 'T6 anon rpc'; exception when insufficient_privilege then null; end;
  begin perform public.zy_set_state('zy', 'dQw4w9WgXcQ', true, 1, 1, 'e'); raise exception 'T6 anon set_state'; exception when insufficient_privilege then null; end;
  begin perform * from public.zy_whoami('zy'); raise exception 'T6 anon whoami'; exception when insufficient_privilege then null; end;
  begin
    insert into realtime.messages (topic, extension, event) values ('room:zy', 'broadcast', 'state');
    raise exception 'T6 anon realtime';
  exception when insufficient_privilege then null; end;
  raise notice 'T6 anon fully denied: OK';
end $$;
rollback;

-- ===== 7. Deleted / banned member loses access =====
begin;
-- a member's message exists, so "sees nothing" below is a real check
select pg_temp.as_user('11111111-1111-1111-1111-111111111111');
set local role authenticated;
insert into public.messages (id, room_id, body) values (gen_random_uuid(), 'zy', 'yalnızca ikimiz');
reset role;
update auth.users set banned_until = now() + interval '1 day' where id = '11111111-1111-1111-1111-111111111111';
select pg_temp.as_user('11111111-1111-1111-1111-111111111111');
set local role authenticated;
do $$ begin
  if exists (select 1 from public.zy_whoami('zy')) then raise exception 'T7 banned member still in'; end if;
  if (select count(*) from public.messages) <> 0 then raise exception 'T7 banned member reads messages'; end if;
  if (select count(*) from public.room_state) <> 0 then raise exception 'T7 banned member reads state'; end if;
  raise notice 'T7 banned member rejected: OK';
end $$;
rollback;
