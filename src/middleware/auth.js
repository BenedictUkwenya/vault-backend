const supabase = require('../config/supabase');
const membership = require('../services/membershipService');

const SUPER_ADMIN = 'super_admin';

function isSuperAdmin(profile) {
  return profile?.role === SUPER_ADMIN;
}

function hasAnyRole(profile, roles) {
  if (!profile) return false;
  if (isSuperAdmin(profile)) return true;
  return roles.includes(profile.role);
}

/**
 * Validates the Supabase JWT in the Authorization header and attaches
 * the user object to req.user.
 */
async function authenticate(req, res, next) {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Missing or invalid Authorization header' });
  }

  const token = authHeader.split(' ')[1];

  const { data, error } = await supabase.auth.getUser(token);
  if (error || !data.user) {
    return res.status(401).json({ error: 'Invalid or expired token' });
  }

  req.user = data.user;
  const { data: profile, error: profileError } = await supabase
    .from('profiles')
    .select('role, membership_tier, membership_expires_at, referral_code, is_banned, student_verified_at, ambassador_unlocked_at')
    .eq('id', data.user.id)
    .single();

  // A failed lookup (not "no row") must not look like "no permission" to role checks.
  if (profileError && profileError.code !== 'PGRST116') {
    console.error('[auth] profile lookup failed', profileError.message);
    return res.status(503).json({ error: 'Could not load your account. Please try again.' });
  }

  if (profile?.is_banned) {
    return res.status(403).json({ error: 'Account disabled' });
  }

  req.profile = profile || null;
  next();
}

/** Same as authenticate but continues without a user when no/invalid token. */
async function optionalAuthenticate(req, res, next) {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return next();
  }

  const token = authHeader.split(' ')[1];
  const { data, error } = await supabase.auth.getUser(token);
  if (error || !data.user) {
    return next();
  }

  req.user = data.user;
  const { data: profile } = await supabase
    .from('profiles')
    .select('role, membership_tier, membership_expires_at, referral_code, is_banned, student_verified_at, city, market_id, ambassador_unlocked_at')
    .eq('id', data.user.id)
    .single();

  if (profile?.is_banned) {
    return next();
  }

  req.profile = profile || null;
  next();
}

/**
 * Requires the authenticated user to have one of the provided profile roles.
 * super_admin bypasses all role checks.
 */
function requireRole(roles) {
  return (req, res, next) => {
    if (!req.user) return res.status(401).json({ error: 'Not authenticated' });
    if (!hasAnyRole(req.profile, roles)) {
      return res.status(403).json({ error: 'Insufficient permissions' });
    }

    next();
  };
}

async function requireAdmin(req, res, next) {
  if (!req.user) return res.status(401).json({ error: 'Not authenticated' });

  if (!hasAnyRole(req.profile, ['admin'])) {
    return res.status(403).json({ error: 'Admin access required' });
  }

  next();
}

/**
 * Requires a short-lived admin step-up token (email OTP unlock).
 * Send header: X-Admin-Action-Token: <token from /admin/security/verify>
 */
async function requireAdminStepUp(req, res, next) {
  const adminSecurityService = require('../services/adminSecurityService');
  const token = req.headers['x-admin-action-token'];
  if (!token) {
    return res.status(403).json({
      error: 'Admin verification required. Check your email for a code.',
      code: 'admin_step_up_required',
    });
  }
  const ok = await adminSecurityService.validateSession(req.user.id, String(token));
  if (!ok) {
    return res.status(403).json({
      error: 'Admin verification expired. Request a new code.',
      code: 'admin_step_up_required',
    });
  }
  next();
}

function requireBusiness(req, res, next) {
  return requireRole(['business', 'admin'])(req, res, next);
}

async function requireAmbassador(req, res, next) {
  if (!req.user) return res.status(401).json({ error: 'Not authenticated' });
  if (hasAnyRole(req.profile, ['ambassador', 'admin', 'super_admin'])) {
    return next();
  }
  try {
    if (req.profile?.ambassador_unlocked_at) return next();
    const { count } = await supabase
      .from('referrals')
      .select('id', { count: 'exact', head: true })
      .eq('referrer_id', req.user.id);
    if ((count || 0) > 0) return next();
  } catch (_) {}
  return res.status(403).json({ error: 'Ambassador access required' });
}

/**
 * Requires an active paid membership (student / member / vip).
 */
async function requirePaid(req, res, next) {
  if (!req.user) return res.status(401).json({ error: 'Not authenticated' });

  if (!membership.isMembershipActive(req.profile)) {
    return res.status(403).json({ error: 'Paid membership required' });
  }

  next();
}

module.exports = {
  authenticate,
  optionalAuthenticate,
  requireRole,
  requireAdmin,
  requireAdminStepUp,
  requireBusiness,
  requireAmbassador,
  requirePaid,
  isSuperAdmin,
};
