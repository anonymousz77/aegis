create policy "profiles: remove own" on public.profiles for delete to authenticated using ((select auth.uid()) = id);
grant delete on public.profiles to authenticated;
