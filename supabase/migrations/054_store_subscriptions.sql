-- Apple App Store and Google Play subscriptions live in the same table as Stripe ones,
-- so tier sync, early deal access and founding badges work the same for every store.
--   provider               stripe | apple | google
--   store_subscription_id  Apple originalTransactionId, or the Google Play purchaseToken
--   store_product_id       e.g. com.blacklimitless.mobile.vip.monthly
--   store_environment      Production or Sandbox (TestFlight, App Review, Play test tracks)

ALTER TABLE subscriptions ALTER COLUMN stripe_subscription_id DROP NOT NULL;
ALTER TABLE subscriptions ALTER COLUMN stripe_customer_id DROP NOT NULL;

ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS provider TEXT NOT NULL DEFAULT 'stripe';
ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS store_subscription_id TEXT;
ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS store_product_id TEXT;
ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS store_environment TEXT;

ALTER TABLE subscriptions DROP CONSTRAINT IF EXISTS subscriptions_provider_check;
ALTER TABLE subscriptions ADD CONSTRAINT subscriptions_provider_check
  CHECK (provider IN ('stripe', 'apple', 'google'));

ALTER TABLE subscriptions DROP CONSTRAINT IF EXISTS subscriptions_provider_ids_check;
ALTER TABLE subscriptions ADD CONSTRAINT subscriptions_provider_ids_check CHECK (
  (provider = 'stripe' AND stripe_subscription_id IS NOT NULL AND stripe_customer_id IS NOT NULL)
  OR (provider <> 'stripe' AND store_subscription_id IS NOT NULL)
);

-- One row per store subscription; NULLs (Stripe rows) don't collide.
ALTER TABLE subscriptions DROP CONSTRAINT IF EXISTS subscriptions_store_subscription_key;
ALTER TABLE subscriptions ADD CONSTRAINT subscriptions_store_subscription_key
  UNIQUE (provider, store_subscription_id);
