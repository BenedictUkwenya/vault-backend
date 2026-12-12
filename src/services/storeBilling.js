const supabase = require('../config/supabase');
const logger = require('../config/logger');
const { applySubscriptionEffects, must } = require('./subscriptionEffects');

/**
 * App Store and Google Play product IDs → plan. The same IDs are used on both stores.
 * Membership group: student / member / vip. Business group: business / pro.
 */
const STORE_PRODUCTS = {
  'com.blacklimitless.mobile.vip.monthly': 'vip',
  'com.blacklimitless.mobile.member.monthly': 'member',
  'com.blacklimitless.mobile.student.monthly': 'student',
  'com.blacklimitless.mobile.business.monthly': 'business',
  'com.blacklimitless.mobile.pro.monthly': 'pro',
};

function planForProduct(productId) {
  return STORE_PRODUCTS[productId] || null;
}

/** Statuses that grant access; matches tierSync and the Stripe webhook. */
const ACCESS_STATUSES = ['active', 'trialing', 'past_due'];

class StoreOwnershipError extends Error {
  constructor() {
    super('This subscription belongs to a different Black Limitless account. Sign in to that account to use it.');
    this.status = 409;
  }
}

/**
 * Saves the store's current view of one subscription and applies what it unlocks.
 * `sub` is normalized by appleBilling / googleBilling:
 *   { provider, storeId, productId, status, periodStart, periodEnd, cancelAtPeriodEnd, environment }
 * Refuses to move a subscription that is already linked to another user.
 */
async function saveStoreSubscription(userId, sub) {
  const subscriptionType = planForProduct(sub.productId);
  if (!subscriptionType) {
    logger.warn('Unknown store product', { provider: sub.provider, productId: sub.productId });
    const err = new Error('Unknown subscription product.');
    err.status = 422;
    throw err;
  }

  const { data: existing } = await supabase
    .from('subscriptions')
    .select('id, user_id, subscription_type')
    .eq('provider', sub.provider)
    .eq('store_subscription_id', sub.storeId)
    .maybeSingle();
  if (existing && existing.user_id !== userId) throw new StoreOwnershipError();

  must(
    await supabase.from('subscriptions').upsert(
      {
        user_id: userId,
        provider: sub.provider,
        store_subscription_id: sub.storeId,
        store_product_id: sub.productId,
        store_environment: sub.environment || null,
        status: sub.status,
        subscription_type: subscriptionType,
        current_period_start: sub.periodStart,
        current_period_end: sub.periodEnd,
        cancel_at_period_end: !!sub.cancelAtPeriodEnd,
        updated_at: new Date().toISOString(),
      },
      { onConflict: 'provider,store_subscription_id' }
    ),
    'upsert store subscription'
  );

  const isActive = ACCESS_STATUSES.includes(sub.status);
  // A plan change inside a group (e.g. Member → VIP) keeps the same store ID; clear the old plan's perks.
  if (existing && existing.subscription_type !== subscriptionType) {
    await applySubscriptionEffects({
      userId,
      subscriptionType: existing.subscription_type,
      isActive: false,
      expiresAt: null,
      countsAsPaid: false,
    });
  }
  await applySubscriptionEffects({
    userId,
    subscriptionType,
    isActive,
    expiresAt: isActive ? sub.periodEnd : null,
    countsAsPaid: sub.status === 'active',
  });
  return { subscriptionType, isActive };
}

/** Marks a store subscription ended (e.g. a Google purchase token replaced by an upgrade). */
async function endStoreSubscription(provider, storeId) {
  const { data: row } = await supabase
    .from('subscriptions')
    .select('id, user_id, subscription_type')
    .eq('provider', provider)
    .eq('store_subscription_id', storeId)
    .maybeSingle();
  if (!row) return;
  must(
    await supabase
      .from('subscriptions')
      .update({ status: 'canceled', updated_at: new Date().toISOString() })
      .eq('id', row.id),
    'end store subscription'
  );
  await applySubscriptionEffects({
    userId: row.user_id,
    subscriptionType: row.subscription_type,
    isActive: false,
    expiresAt: null,
    countsAsPaid: false,
  });
}

/** The user that owns a store subscription we have seen before. */
async function ownerOf(provider, storeId) {
  const { data } = await supabase
    .from('subscriptions')
    .select('user_id')
    .eq('provider', provider)
    .eq('store_subscription_id', storeId)
    .maybeSingle();
  return data?.user_id || null;
}

module.exports = {
  STORE_PRODUCTS,
  planForProduct,
  saveStoreSubscription,
  endStoreSubscription,
  ownerOf,
  StoreOwnershipError,
};
