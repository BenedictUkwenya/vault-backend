-- 059: Lets the team pin an account's role (QA F-33, approved 25 Dec 2026).
-- The Google Play reviewer login owns an approved business but must stay a member:
-- signing in ran ensureBusinessRole, which made it a business account, and an
-- invite could make it an ambassador. Code that changes a role on its own
-- (ensureBusinessRole, unlockAmbassador) leaves an account with role_locked alone.
-- Admins can still change the role by hand.

ALTER TABLE profiles ADD COLUMN IF NOT EXISTS role_locked BOOLEAN NOT NULL DEFAULT FALSE;

-- Setting the flag on the reviewer account is a separate, one-off data change
-- (not part of this migration, so no account is named in the repository):
--   UPDATE profiles SET role_locked = TRUE WHERE id = '<reviewer profile id>';
