const supabase = require('../config/supabase');
const membership = require('./membershipService');

/**
 * New-deal access ladder: paying members always see deals before free members.
 * VIP, Founding Business and BL Pro subscribers (and admins): immediately.
 * Member and Student: after 12 hours. Free and signed-out: after 24 hours.
 */
const HOUR_MS = 60 * 60 * 1000;
const NO_CUTOFF = '9999-12-31T00:00:00.000Z';

async function waitHours(req) {
  if (req._dealWaitHours !== undefined) return req._dealWaitHours;
  const p = req.profile;
  let hours = 24;
  if (p) {
    const tier = membership.effectiveTier(p);
    if (['admin', 'super_admin'].includes(p.role) || membership.isVip(tier)) {
      hours = 0;
    } else {
      // Founding Business / BL Pro subscribers see new deals immediately.
      const { data: provider } = await supabase
        .from('subscriptions')
        .select('id')
        .eq('user_id', req.user.id)
        .in('subscription_type', membership.PROVIDER_TYPES)
        .in('status', ['active', 'trialing', 'past_due'])
        .limit(1);
      if (provider?.length) hours = 0;
      else if (membership.isPaidTier(tier)) hours = 12;
    }
  }
  req._dealWaitHours = hours;
  return hours;
}

/** Latest created_at this viewer may see. */
async function earlyCutoff(req) {
  const hours = await waitHours(req);
  return hours === 0 ? NO_CUTOFF : new Date(Date.now() - hours * HOUR_MS).toISOString();
}

/** True when an admin has invited this signed-in member to this event. */
async function isInvitedTo(deal, req) {
  if (!deal?.is_event || !deal.id || !req.user?.id) return false;
  const { data } = await supabase
    .from('event_invites')
    .select('deal_id')
    .eq('deal_id', deal.id)
    .eq('user_id', req.user.id)
    .limit(1);
  return !!data?.length;
}

/**
 * Still in its early-access window for this viewer. An invitation skips the wait:
 * an admin chose this member, so they can open the event and RSVP straight away.
 */
async function inEarlyAccess(deal, req) {
  if (!deal?.created_at || deal.created_at <= (await earlyCutoff(req))) return false;
  return !(await isInvitedTo(deal, req));
}

function earlyAccessError(deal, hours) {
  const opens = new Date(new Date(deal.created_at).getTime() + hours * HOUR_MS);
  return {
    error: `This deal is in early access for paying members. It opens to you on ${opens.toUTCString().slice(0, 22)} UTC. Upgrade to see new deals sooner.`,
    code: 'vip_early_access',
  };
}

function applyCityFilter(query, city) {
  const c = String(city || '').trim().replace(/[%_\\]/g, '');
  if (!c) return query;
  return query.ilike('business_city', `%${c}%`);
}

function applyScopeFilters(query, { city, country, category_id }) {
  let q = applyCityFilter(query, city);
  const ctry = String(country || '').trim().replace(/[%_\\]/g, '');
  if (ctry) q = q.ilike('business_country', ctry);
  if (category_id) q = q.eq('category_id', category_id);
  return q;
}

module.exports = {
  HOUR_MS,
  waitHours,
  earlyCutoff,
  inEarlyAccess,
  isInvitedTo,
  earlyAccessError,
  applyCityFilter,
  applyScopeFilters,
};
