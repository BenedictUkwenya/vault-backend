const supabase = require('../config/supabase');

const PRIVILEGED_ROLES = new Set(['admin', 'super_admin']);

/**
 * If this user owns a business row, ensure their profile role is `business`.
 * Never demote admin / super_admin (they may own a test business), and leave
 * role_locked accounts alone, such as the store reviewer login (QA F-33).
 */
async function ensureBusinessRole(userId) {
  if (!userId) return;

  const { data: profile } = await supabase
    .from('profiles')
    .select('*')
    .eq('id', userId)
    .maybeSingle();

  // '*' rather than naming role_locked, so this keeps working before migration 059 runs.
  if (!profile || profile.role_locked || PRIVILEGED_ROLES.has(profile.role)) return;

  const { data: business } = await supabase
    .from('businesses')
    .select('id')
    .eq('owner_id', userId)
    .maybeSingle();
  if (!business) return;

  await supabase.from('profiles').update({ role: 'business' }).eq('id', userId);
}

module.exports = { ensureBusinessRole };
