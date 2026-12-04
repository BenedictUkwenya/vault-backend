-- Enforce the new-deal early-access ladder in the database, not only in the app.
-- VIP, admins and Founding Business / BL Pro subscribers: immediately.
-- Other active paid members (student, member): after 12 hours. Everyone else: after 24 hours.
-- Mirrors waitHours() in src/controllers/dealsController.js. Owners still see their own deals.
create or replace function public.deal_wait_hours()
returns integer
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  uid uuid := auth.uid();
  p record;
  tier text;
  active boolean;
begin
  if uid is null then return 24; end if;
  select role, membership_tier, membership_expires_at into p from profiles where id = uid;
  if not found then return 24; end if;
  if p.role in ('admin', 'super_admin') then return 0; end if;
  tier := case when p.membership_tier::text = 'paid' then 'member' else coalesce(p.membership_tier::text, 'free') end;
  active := tier in ('student', 'member', 'vip')
            and (p.membership_expires_at is null or p.membership_expires_at > now());
  if active and tier = 'vip' then return 0; end if;
  if exists (
    select 1 from subscriptions s
    where s.user_id = uid
      and s.subscription_type in ('business', 'pro')
      and s.status in ('active', 'trialing', 'past_due')
  ) then return 0; end if;
  if active then return 12; end if;
  return 24;
end;
$$;

revoke all on function public.deal_wait_hours() from public;
grant execute on function public.deal_wait_hours() to anon, authenticated;

drop policy if exists "Anyone can view active deals" on public.deals;
create policy "Anyone can view active deals" on public.deals for select
  using (
    is_active = true
    and end_date > now()
    and created_at <= now() - make_interval(hours => (select public.deal_wait_hours()))
  );
