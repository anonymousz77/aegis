-- One row per user: what the site remembers about them.
create table public.profiles (
  id uuid primary key references auth.users (id) on delete cascade,
  display_name text check (char_length(display_name) <= 60),
  theme text not null default 'auto' check (theme in ('auto', 'light', 'dark')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- Summaries of `aegis scan --format json` reports. Counts only: no file paths, previews or fingerprints.
create table public.reports (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users (id) on delete cascade,
  label text not null check (char_length(label) between 1 and 80),
  tool_version text check (char_length(tool_version) <= 20),
  files integer not null check (files >= 0),
  duration_ms integer not null check (duration_ms >= 0),
  findings integer not null check (findings >= 0),
  commits integer check (commits >= 0),
  stage2 text check (stage2 in ('native', 'wasm', 'off')),
  by_severity jsonb not null default '{}'::jsonb check (jsonb_typeof(by_severity) = 'object' and pg_column_size(by_severity) < 2000),
  by_source jsonb not null default '{}'::jsonb check (jsonb_typeof(by_source) = 'object' and pg_column_size(by_source) < 2000),
  by_vendor jsonb not null default '{}'::jsonb check (jsonb_typeof(by_vendor) = 'object' and pg_column_size(by_vendor) < 8000),
  created_at timestamptz not null default now()
);
create index reports_user_created on public.reports (user_id, created_at desc);

alter table public.profiles enable row level security;
alter table public.reports enable row level security;

create policy "profiles: read own" on public.profiles for select to authenticated using ((select auth.uid()) = id);
create policy "profiles: insert own" on public.profiles for insert to authenticated with check ((select auth.uid()) = id);
create policy "profiles: update own" on public.profiles for update to authenticated using ((select auth.uid()) = id) with check ((select auth.uid()) = id);

create policy "reports: read own" on public.reports for select to authenticated using ((select auth.uid()) = user_id);
create policy "reports: insert own" on public.reports for insert to authenticated with check ((select auth.uid()) = user_id);
create policy "reports: delete own" on public.reports for delete to authenticated using ((select auth.uid()) = user_id);

revoke all on public.profiles, public.reports from anon;
grant select, insert, update on public.profiles to authenticated;
grant select, insert, delete on public.reports to authenticated;

-- updated_at on profile changes
create function public.touch_updated_at() returns trigger language plpgsql security invoker set search_path = '' as $$
begin new.updated_at := now(); return new; end $$;
create trigger profiles_touch before update on public.profiles for each row execute function public.touch_updated_at();

-- At most 500 saved reports per user.
create function public.reports_cap() returns trigger language plpgsql security invoker set search_path = '' as $$
begin
  if (select count(*) from public.reports where user_id = new.user_id) >= 500 then
    raise exception 'report limit reached' using errcode = 'P0001';
  end if;
  return new;
end $$;
create trigger reports_cap before insert on public.reports for each row execute function public.reports_cap();
revoke execute on function public.touch_updated_at(), public.reports_cap() from public, anon, authenticated;
