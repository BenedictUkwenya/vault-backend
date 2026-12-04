-- These tables are only used by the backend (service role, which bypasses RLS).
-- Without RLS the public anon key in the app could read and write them.
alter table public.agreement_acceptances enable row level security;
alter table public.service_category_rules enable row level security;
alter table public.verification_checks enable row level security;
