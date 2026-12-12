const supabase = require('../config/supabase');
const membership = require('./membershipService');
const referralService = require('./referralService');
const { syncEffectiveTier } = require('./tierSync');
const { grantFounding } = require('./foundingService');

/** Supabase returns errors instead of throwing; throw so webhook senders get a 500 and retry. */
function must(result, what) {
  if (result?.error) throw new Error(`${what}: ${result.error.message}`);
  return result;
}

/**
 * What a subscription change unlocks or removes, whichever store billed it
 * (Stripe, Apple App Store or Google Play). Call after the subscriptions row is saved.
 *
 * @param {object} p
 * @param {string} p.userId
 * @param {string} p.subscriptionType  student | member | vip | business | pro
 * @param {boolean} p.isActive         the subscription currently grants access
 * @param {string|null} p.expiresAt    end of the paid period (ISO) while active
 * @param {boolean} p.countsAsPaid     a real charge happened (not a free trial), for referrals
 */
async function applySubscriptionEffects({ userId, subscriptionType, isActive, expiresAt, countsAsPaid }) {
  const providerType = membership.PROVIDER_TYPES.includes(subscriptionType) ? subscriptionType : null;

  if (subscriptionType === 'business') {
    must(
      await supabase
        .from('businesses')
        .update({
          subscription_status: isActive ? 'active' : 'none',
          subscription_expires_at: isActive ? expiresAt : null,
          updated_at: new Date().toISOString(),
        })
        .eq('owner_id', userId),
      'update business subscription'
    );
  }
  // Every plan sets the member tier: provider plans include Member discount access.
  await syncEffectiveTier(userId);
  if (isActive && providerType) await grantFounding(providerType, userId);
  if (isActive && !providerType) {
    await supabase.from('profiles').update({ preferred_membership_tier: null }).eq('id', userId);
  }
  // Trials grant access but don't count as a paid referral until the first charge.
  if (isActive && countsAsPaid && !providerType) {
    await referralService.recordReferralEvent(userId, 'subscribe');
  }
}

module.exports = { applySubscriptionEffects, must };
