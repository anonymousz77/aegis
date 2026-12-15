-- A signed-in person may delete their own account, and nothing else. The privileged part lives in
-- a schema the API does not expose; the public function only forwards the call as the caller.
create schema if not exists private;
revoke all on schema private from public;
grant usage on schema private to authenticated;

create or replace function private.delete_user()
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  uid uuid := (select auth.uid());
begin
  if uid is null then
    raise exception 'not signed in' using errcode = '42501';
  end if;
  -- profiles and reports go with the user (on delete cascade).
  delete from auth.users where id = uid;
end;
$$;
revoke all on function private.delete_user() from public, anon;
grant execute on function private.delete_user() to authenticated;

create or replace function public.delete_my_account()
returns void
language sql
security invoker
set search_path = ''
as $$ select private.delete_user(); $$;
revoke all on function public.delete_my_account() from public, anon;
grant execute on function public.delete_my_account() to authenticated;
