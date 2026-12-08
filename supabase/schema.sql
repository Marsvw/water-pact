-- Water Pact: shared database for the installable app (version 3: accounts).
-- Paste this whole file into the Supabase SQL editor and run it once.
-- It is safe to run again after an update.
--
-- How access works
--   * People sign in with Supabase Auth (email and password). One account is one person.
--   * Every table lives in the private "water_pact" schema, which the API does not expose.
--   * Phones only call the wp_* functions in "public", and each one works out who is
--     calling from their login (auth.uid()), never from anything the phone sends.
--   * Everyone is always in exactly one pact, alone or with friends. Joining a friend
--     moves you into their pact and your drinks come with you, so there is nothing to
--     leave first and no way to end up in a pact twice.

-- Version 2 used device keys instead of accounts. Its tables are set aside, not deleted.
do $$
begin
  if to_regclass('water_pact.member_keys') is not null then
    if to_regnamespace('water_pact_v2') is not null then
      raise exception 'water_pact_v2 already exists; remove it before running this again';
    end if;
    alter schema water_pact rename to water_pact_v2;
    revoke all on schema water_pact_v2 from public, anon, authenticated;
  end if;
end;
$$;

-- Remove every earlier public function, so no old signature stays callable.
do $$
declare
  f record;
begin
  for f in
    select p.oid::regprocedure as signature
      from pg_proc p
      join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'public' and p.proname like 'wp\_%'
  loop
    execute format('drop function %s', f.signature);
  end loop;
end;
$$;

create schema if not exists water_pact;

-- ---------------------------------------------------------------- tables

create table if not exists water_pact.pacts (
  id uuid primary key default gen_random_uuid(),
  rev bigint not null default 1,
  created_at timestamptz not null default now(),
  last_active timestamptz not null default now()
);

-- One row per account. invite_code is the person's own invite: it always leads to
-- whichever pact they are in now. It only changes when someone is removed from their pact.
create table if not exists water_pact.members (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null unique references auth.users (id) on delete cascade,
  pact_id uuid not null references water_pact.pacts (id),
  invite_code text not null unique check (invite_code ~ '^[A-Z2-9]{10}$'),
  name text not null check (char_length(name) between 1 and 24),
  goal_ml integer not null check (goal_ml between 500 and 8000),
  tz text not null default 'UTC',
  nudged_by uuid references water_pact.members (id) on delete set null,
  nudged_at timestamptz,
  joined_at timestamptz not null default now(),
  created_at timestamptz not null default now()
);
create index if not exists members_pact_idx on water_pact.members (pact_id);

create table if not exists water_pact.drinks (
  id uuid primary key,
  member_id uuid not null references water_pact.members (id) on delete cascade,
  ml integer not null check (ml between 10 and 3000),
  goal_ml integer not null check (goal_ml between 500 and 8000),
  at timestamptz not null,
  day date not null
);
create index if not exists drinks_member_day_idx on water_pact.drinks (member_id, day);

alter table water_pact.pacts enable row level security;
alter table water_pact.members enable row level security;
alter table water_pact.drinks enable row level security;

-- ---------------------------------------------------------------- private helpers

create or replace function water_pact.random_code(p_len integer)
returns text
language plpgsql
volatile
set search_path = ''
as $$
declare
  -- No I, L, O, 0 or 1, so a code read aloud or typed by hand is unambiguous.
  v_alphabet constant text := 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  v_bytes bytea := sha256(uuid_send(gen_random_uuid()) || uuid_send(gen_random_uuid()));
  v_out text := '';
begin
  for i in 0..(least(p_len, 32) - 1) loop
    v_out := v_out || substr(v_alphabet, 1 + (get_byte(v_bytes, i) % length(v_alphabet)), 1);
  end loop;
  return v_out;
end;
$$;

create or replace function water_pact.norm_code(p_code text)
returns text
language sql
immutable
set search_path = ''
as $$
  select upper(regexp_replace(left(coalesce(p_code, ''), 64), '[^A-Za-z0-9]', '', 'g'));
$$;

create or replace function water_pact.clean_tz(p_tz text)
returns text
language sql
immutable
set search_path = ''
as $$
  select case when length(p_tz) <= 64 and p_tz ~ '^[A-Za-z0-9_+/-]+$' then p_tz else 'UTC' end;
$$;

-- Returns the tidied name, or raises wp_invalid.
create or replace function water_pact.check_profile(p_name text, p_goal_ml integer)
returns text
language plpgsql
immutable
set search_path = ''
as $$
declare
  v_name text;
begin
  if p_name is null or length(p_name) > 200 then
    raise exception 'wp_invalid';
  end if;
  -- Drop control and invisible formatting characters, which could make one name pass for another.
  v_name := regexp_replace(p_name, '[\u0001-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u00AD\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]', '', 'g');
  v_name := btrim(regexp_replace(v_name, '\s+', ' ', 'g'));
  if char_length(v_name) < 1 or char_length(v_name) > 24
     or p_goal_ml is null or p_goal_ml < 500 or p_goal_ml > 8000 then
    raise exception 'wp_invalid';
  end if;
  return v_name;
end;
$$;

create or replace function water_pact.touch(p_pact_id uuid)
returns void
language sql
volatile
set search_path = ''
as $$
  update water_pact.pacts set rev = rev + 1, last_active = now() where id = p_pact_id;
$$;


-- The caller's own row. Raises wp_auth when nobody is signed in and wp_no_profile
-- when the account exists but has not picked a name and goal yet.
create or replace function water_pact.me()
returns water_pact.members
language plpgsql
stable
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_member water_pact.members;
begin
  if v_uid is null then
    raise exception 'wp_auth';
  end if;
  select * into v_member from water_pact.members where user_id = v_uid;
  if not found then
    raise exception 'wp_no_profile';
  end if;
  return v_member;
end;
$$;

-- Moving between pacts is rare, so every move takes one shared lock. That keeps the
-- eight-person limit exact and stops two moves from crossing over.
create or replace function water_pact.lock_membership()
returns void
language sql
volatile
set search_path = ''
as $$
  select pg_advisory_xact_lock(7410003);
$$;

-- Gives everyone in a pact a new invite code, so links handed out earlier stop working.
create or replace function water_pact.new_invite_codes(p_pact_id uuid)
returns void
language plpgsql
volatile
set search_path = ''
as $$
declare
  v_id uuid;
  v_tries integer;
begin
  for v_id in select id from water_pact.members where pact_id = p_pact_id loop
    v_tries := 0;
    loop
      v_tries := v_tries + 1;
      begin
        update water_pact.members set invite_code = water_pact.random_code(10) where id = v_id;
        exit;
      exception when unique_violation then
        if v_tries >= 5 then
          raise exception 'wp_busy';
        end if;
      end;
    end loop;
  end loop;
end;
$$;

-- After someone leaves a pact: note the change, or delete the pact if nobody is left.
create or replace function water_pact.tidy(p_pact_id uuid)
returns void
language plpgsql
volatile
set search_path = ''
as $$
begin
  if exists (select 1 from water_pact.members where pact_id = p_pact_id) then
    perform water_pact.touch(p_pact_id);
  else
    delete from water_pact.pacts where id = p_pact_id;
  end if;
end;
$$;

-- Puts a member into another pact. Their drinks stay theirs; nudges do not carry over.
create or replace function water_pact.move_member(p_member_id uuid, p_to uuid)
returns void
language plpgsql
volatile
set search_path = ''
as $$
declare
  v_from uuid;
begin
  select pact_id into v_from from water_pact.members where id = p_member_id;
  if v_from is null or v_from = p_to then
    return;
  end if;
  update water_pact.members
     set pact_id = p_to, joined_at = now(), nudged_by = null, nudged_at = null
   where id = p_member_id;
  update water_pact.members set nudged_by = null, nudged_at = null where nudged_by = p_member_id;
  perform water_pact.tidy(v_from);
  perform water_pact.touch(p_to);
end;
$$;

create or replace function water_pact.new_pact()
returns uuid
language sql
volatile
set search_path = ''
as $$
  insert into water_pact.pacts default values returning id;
$$;

-- ---------------------------------------------------------------- public API

-- Called once after signing up: gives the account a name, a goal and a pact of its own.
-- Calling it again changes nothing.
create or replace function public.wp_setup(p_name text, p_goal_ml integer, p_tz text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_name text := water_pact.check_profile(p_name, p_goal_ml);
  v_pact_id uuid;
  v_tries integer := 0;
begin
  if v_uid is null then
    raise exception 'wp_auth';
  end if;
  perform water_pact.lock_membership();
  if exists (select 1 from water_pact.members where user_id = v_uid) then
    return jsonb_build_object('ok', true);
  end if;
  -- A login that outlived its account (deleted on another phone) cannot start over.
  if not exists (select 1 from auth.users where id = v_uid) then
    raise exception 'wp_auth';
  end if;

  -- Housekeeping: a pact can be left with nobody in it when an account is removed
  -- from the dashboard. A few at a time keeps this call quick.
  delete from water_pact.pacts
   where id in (
     select p.id from water_pact.pacts p
      where not exists (select 1 from water_pact.members m where m.pact_id = p.id)
      limit 100);

  -- A ceiling so a runaway script cannot fill the database.
  if (select count(*) from water_pact.members) >= 20000 then
    raise exception 'wp_busy';
  end if;

  v_pact_id := water_pact.new_pact();
  loop
    v_tries := v_tries + 1;
    begin
      insert into water_pact.members (user_id, pact_id, invite_code, name, goal_ml, tz)
      values (v_uid, v_pact_id, water_pact.random_code(10), v_name, p_goal_ml, water_pact.clean_tz(p_tz));
      exit;
    exception when unique_violation then
      -- An invite code already in use: astronomically rare; draw again.
      if v_tries >= 5 then
        raise exception 'wp_busy';
      end if;
    end;
  end loop;
  return jsonb_build_object('ok', true);
end;
$$;

-- Everything a phone needs to draw the caller's pact. Days before p_recent_from come
-- back as one total per person per day; newer days come back drink by drink.
-- p_pact and p_rev are what the phone already has: if both still match, nothing is resent.
create or replace function public.wp_get_pact(
  p_since date, p_recent_from date, p_pact uuid default null, p_rev bigint default null)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_me water_pact.members := water_pact.me();
  v_pact water_pact.pacts;
  v_since date := greatest(coalesce(p_since, current_date - 70), current_date - 100);
  v_recent date := greatest(coalesce(p_recent_from, current_date - 2), current_date - 7);
begin
  select * into v_pact from water_pact.pacts where id = v_me.pact_id;
  if p_pact = v_pact.id and p_rev = v_pact.rev then
    return jsonb_build_object('pact_id', v_pact.id, 'rev', v_pact.rev, 'unchanged', true);
  end if;

  return jsonb_build_object(
    'pact_id', v_pact.id,
    'rev', v_pact.rev,
    'me', v_me.id,
    'invite_code', v_me.invite_code,
    'since', v_since,
    'recent_from', v_recent,
    'members', coalesce((
      select jsonb_agg(jsonb_build_object(
               'id', m.id, 'name', m.name, 'goal_ml', m.goal_ml, 'tz', m.tz,
               'joined_at', m.joined_at, 'nudged_by', m.nudged_by, 'nudged_at', m.nudged_at)
             order by m.joined_at, m.id)
        from water_pact.members m
       where m.pact_id = v_pact.id), '[]'::jsonb),
    'days', coalesce((
      select jsonb_agg(jsonb_build_object(
               'member_id', t.member_id, 'day', t.day, 'total_ml', t.total_ml, 'goal_ml', t.goal_ml)
             order by t.day, t.member_id)
        from (
          select d.member_id, d.day, sum(d.ml)::integer as total_ml,
                 (array_agg(d.goal_ml order by d.at desc))[1] as goal_ml
            from water_pact.drinks d
            join water_pact.members m on m.id = d.member_id
           where m.pact_id = v_pact.id and d.day >= v_since and d.day < v_recent
           group by d.member_id, d.day
        ) t), '[]'::jsonb),
    'entries', coalesce((
      select jsonb_agg(jsonb_build_object(
               'id', d.id, 'member_id', d.member_id, 'ml', d.ml, 'goal_ml', d.goal_ml, 'at', d.at, 'day', d.day)
             order by d.at, d.id)
        from water_pact.drinks d
        join water_pact.members m on m.id = d.member_id
       where m.pact_id = v_pact.id and d.day >= v_recent), '[]'::jsonb)
  );
end;
$$;

-- Who is behind an invite, so the app can say "Join Sam" before anyone commits.
-- Works without signing in: the invite link is opened before an account exists.
-- The app calls it by POST, which keeps invite codes out of URLs and server logs.
create or replace function public.wp_peek_invite(p_code text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_host water_pact.members;
  v_uid uuid := auth.uid();
begin
  select * into v_host from water_pact.members where invite_code = water_pact.norm_code(p_code);
  if not found then
    raise exception 'wp_not_found';
  end if;
  return jsonb_build_object(
    'names', (
      select jsonb_agg(m.name order by (m.id = v_host.id) desc, m.joined_at, m.id)
        from water_pact.members m where m.pact_id = v_host.pact_id),
    'full', (select count(*) from water_pact.members m where m.pact_id = v_host.pact_id) >= 8,
    'joined', v_uid is not null and exists (
      select 1 from water_pact.members m where m.user_id = v_uid and m.pact_id = v_host.pact_id));
end;
$$;

-- Moves the caller into the pact of whoever owns the invite. Already there: nothing changes.
create or replace function public.wp_join(p_code text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_me water_pact.members;
  v_host water_pact.members;
begin
  v_me := water_pact.me();
  -- Wrong codes are turned away before the shared lock, so guessing cannot hold up real moves.
  if not exists (select 1 from water_pact.members where invite_code = water_pact.norm_code(p_code)) then
    raise exception 'wp_not_found';
  end if;
  perform water_pact.lock_membership();
  v_me := water_pact.me();
  select * into v_host from water_pact.members where invite_code = water_pact.norm_code(p_code);
  if not found then
    raise exception 'wp_not_found';
  end if;
  if v_host.pact_id = v_me.pact_id then
    return jsonb_build_object('ok', true);
  end if;
  if (select count(*) from water_pact.members where pact_id = v_host.pact_id) >= 8 then
    raise exception 'wp_full';
  end if;
  perform water_pact.move_member(v_me.id, v_host.pact_id);
  return jsonb_build_object('ok', true);
end;
$$;

-- Steps out of a shared pact into one of your own. Nothing is deleted.
create or replace function public.wp_leave()
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_me water_pact.members;
begin
  perform water_pact.lock_membership();
  v_me := water_pact.me();
  if (select count(*) from water_pact.members where pact_id = v_me.pact_id) > 1 then
    perform water_pact.move_member(v_me.id, water_pact.new_pact());
  end if;
  return jsonb_build_object('ok', true);
end;
$$;

-- Takes someone else out of the caller's pact. They keep their account and their log,
-- in a pact of their own, and can be invited back. Everyone who stays gets a new
-- invite code, so the link the removed person joined with no longer lets them back in.
create or replace function public.wp_remove_member(p_member uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_me water_pact.members;
begin
  perform water_pact.lock_membership();
  v_me := water_pact.me();
  if p_member is null or p_member = v_me.id
     or not exists (select 1 from water_pact.members where id = p_member and pact_id = v_me.pact_id) then
    raise exception 'wp_invalid';
  end if;
  perform water_pact.move_member(p_member, water_pact.new_pact());
  perform water_pact.new_invite_codes(v_me.pact_id);
  perform water_pact.touch(v_me.pact_id);
  return jsonb_build_object('ok', true);
end;
$$;

-- p_id comes from the phone, so a retry after a dropped connection stores the drink once.
create or replace function public.wp_log_drink(p_id uuid, p_ml integer, p_at timestamptz, p_day date)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_member water_pact.members := water_pact.me();
begin
  if p_id is null or p_ml is null or p_ml < 10 or p_ml > 3000
     or p_at is null or p_at < now() - interval '9 days' or p_at > now() + interval '2 days'
     or p_day is null or p_day < current_date - 8 or p_day > current_date + 2 then
    raise exception 'wp_invalid';
  end if;
  -- A drink that is already stored (a retry) does not count against the day's limit.
  if (select count(*) from water_pact.drinks
       where member_id = v_member.id and day = p_day and id <> p_id) >= 60 then
    raise exception 'wp_limit';
  end if;
  -- A ceiling on the whole table, read from the planner's estimate so the check costs nothing.
  if (select c.reltuples from pg_catalog.pg_class c where c.oid = 'water_pact.drinks'::regclass) > 1500000 then
    raise exception 'wp_busy';
  end if;

  insert into water_pact.drinks (id, member_id, ml, goal_ml, at, day)
  values (p_id, v_member.id, p_ml, v_member.goal_ml, p_at, p_day)
  on conflict (id) do nothing;

  -- History reaches back 100 days at most, so anything older is dead weight.
  delete from water_pact.drinks where member_id = v_member.id and day < current_date - 120;

  -- Drinking answers a nudge.
  update water_pact.members set nudged_by = null, nudged_at = null where id = v_member.id;
  perform water_pact.touch(v_member.pact_id);
  return jsonb_build_object('ok', true);
end;
$$;

create or replace function public.wp_remove_drink(p_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_member water_pact.members := water_pact.me();
begin
  delete from water_pact.drinks where id = p_id and member_id = v_member.id;
  perform water_pact.touch(v_member.pact_id);
  return jsonb_build_object('ok', true);
end;
$$;

create or replace function public.wp_update_member(p_name text, p_goal_ml integer, p_tz text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_member water_pact.members := water_pact.me();
  v_name text := water_pact.check_profile(p_name, p_goal_ml);
begin
  update water_pact.members
     set name = v_name, goal_ml = p_goal_ml, tz = water_pact.clean_tz(p_tz)
   where id = v_member.id;
  perform water_pact.touch(v_member.pact_id);
  return jsonb_build_object('ok', true);
end;
$$;

create or replace function public.wp_send_nudge(p_to uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_member water_pact.members := water_pact.me();
begin
  update water_pact.members
     set nudged_by = v_member.id, nudged_at = now()
   where id = p_to and pact_id = v_member.pact_id and id <> v_member.id;
  if not found then
    raise exception 'wp_invalid';
  end if;
  perform water_pact.touch(v_member.pact_id);
  return jsonb_build_object('ok', true);
end;
$$;

create or replace function public.wp_clear_nudge()
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_member water_pact.members := water_pact.me();
begin
  update water_pact.members set nudged_by = null, nudged_at = null where id = v_member.id;
  perform water_pact.touch(v_member.pact_id);
  return jsonb_build_object('ok', true);
end;
$$;

-- Deletes the caller's log and their login for good.
create or replace function public.wp_delete_account()
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_pact_id uuid;
begin
  if v_uid is null then
    raise exception 'wp_auth';
  end if;
  perform water_pact.lock_membership();
  select pact_id into v_pact_id from water_pact.members where user_id = v_uid;
  -- Nudges this person sent go with them.
  update water_pact.members set nudged_by = null, nudged_at = null
   where nudged_by = (select id from water_pact.members where user_id = v_uid);
  delete from water_pact.members where user_id = v_uid;
  if v_pact_id is not null then
    perform water_pact.tidy(v_pact_id);
  end if;
  delete from auth.users where id = v_uid;
  return jsonb_build_object('ok', true);
end;
$$;

-- ---------------------------------------------------------------- permissions

revoke all on schema water_pact from public, anon, authenticated;
revoke all on all tables in schema water_pact from public, anon, authenticated;
revoke all on all functions in schema water_pact from public, anon, authenticated;

-- Signed-in people may call every wp_* function. Without a login, only the invite peek.
do $$
declare
  f record;
begin
  for f in
    select p.oid::regprocedure as signature
      from pg_proc p
      join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'public' and p.proname like 'wp\_%'
  loop
    execute format('revoke all on function %s from public, anon', f.signature);
    execute format('grant execute on function %s to authenticated', f.signature);
  end loop;
end;
$$;
grant execute on function public.wp_peek_invite(text) to anon;
