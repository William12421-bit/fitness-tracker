-- Fitness Tracker database setup.
-- Paste this whole file into Supabase: SQL Editor -> New query -> Run.

-- One row per user holding all of that user's tracker data as JSON.
-- "rev" increases on every save; the app uses it to detect when another
-- device saved first, so changes are merged instead of overwritten.
create table if not exists public.app_state (
  user_id    uuid primary key default auth.uid() references auth.users (id) on delete cascade,
  data       jsonb not null default '{}'::jsonb,
  rev        bigint not null default 1,
  updated_at timestamptz not null default now()
);

-- Let signed-in users reach the table through the Data API (the app's only
-- route to it). Needed when the project doesn't grant API access to new
-- tables automatically; harmless when it does. Anonymous visitors get nothing.
grant select, insert, update on public.app_state to authenticated;
revoke all on public.app_state from anon;

-- Row Level Security: each signed-in user can only see and change their own row.
-- Nobody else (including anyone who has the public app key) can read your data.
alter table public.app_state enable row level security;

drop policy if exists "read own data"   on public.app_state;
drop policy if exists "insert own data" on public.app_state;
drop policy if exists "update own data" on public.app_state;

create policy "read own data" on public.app_state
  for select to authenticated using (auth.uid() = user_id);

create policy "insert own data" on public.app_state
  for insert to authenticated with check (auth.uid() = user_id);

create policy "update own data" on public.app_state
  for update to authenticated using (auth.uid() = user_id) with check (auth.uid() = user_id);

-- No delete policy: rows can't be deleted from the app.

-- Keep updated_at current.
create or replace function public.touch_updated_at() returns trigger
language plpgsql as $$
begin
  new.updated_at := now();
  return new;
end $$;

drop trigger if exists app_state_touch on public.app_state;
create trigger app_state_touch before update on public.app_state
  for each row execute function public.touch_updated_at();
