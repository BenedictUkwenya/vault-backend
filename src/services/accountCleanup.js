/**
 * Personal data that outlives the auth user and its cascades (QA N-55): the
 * waitlist entry (kept by email; its user_id is only set null), email codes
 * (stored by email) and the files the member uploaded (stored under their id).
 * Runs after the account is deleted; a failure is logged, never thrown, because
 * the account itself is already gone.
 */
const supabase = require('../config/supabase');
const logger = require('../config/logger');

/** Buckets the app uploads to, always under `<userId>/…`. */
const USER_BUCKETS = ['deal-images', 'evidence'];

async function listFiles(bucket, prefix, depth = 0) {
  if (depth > 4) return [];
  const { data, error } = await supabase.storage.from(bucket).list(prefix, { limit: 1000 });
  if (error) throw error;
  const out = [];
  for (const entry of data || []) {
    const path = `${prefix}/${entry.name}`;
    // Folders come back without an id.
    if (entry.id) out.push(path);
    else out.push(...(await listFiles(bucket, path, depth + 1)));
  }
  return out;
}

async function removeUploads(userId) {
  let removed = 0;
  for (const bucket of USER_BUCKETS) {
    const paths = await listFiles(bucket, userId);
    for (let i = 0; i < paths.length; i += 100) {
      const { error } = await supabase.storage.from(bucket).remove(paths.slice(i, i + 100));
      if (error) throw error;
    }
    removed += paths.length;
  }
  return removed;
}

async function purgePersonalData(userId, email) {
  const steps = [];
  // Matched case-insensitively; _ and % are wildcards in ilike, and _ is common in emails.
  const lower = email ? String(email).trim().toLowerCase().replace(/[\\%_]/g, '\\$&') : null;

  steps.push(['waitlist (user)', supabase.from('waitlist').delete().eq('user_id', userId)]);
  if (lower) {
    steps.push(['waitlist (email)', supabase.from('waitlist').delete().ilike('email', lower)]);
    steps.push(['email codes', supabase.from('email_otps').delete().ilike('email', lower)]);
  }

  for (const [name, query] of steps) {
    const { error } = await query;
    if (error) logger.warn('account cleanup step failed', { userId, step: name, message: error.message });
  }

  try {
    await removeUploads(userId);
  } catch (err) {
    logger.warn('account cleanup uploads failed', { userId, message: err.message });
  }
}

module.exports = { purgePersonalData, USER_BUCKETS };
