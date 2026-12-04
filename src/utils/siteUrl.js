const DEFAULT_SITE = 'https://www.blacklimitless.com';

/**
 * Public website base URL. A localhost or scheme-less value (left over from local
 * development) is ignored on deployments so links in emails, invites and Stripe
 * redirects never point at a developer machine.
 */
function cleanSiteUrl(value) {
  const raw = String(value || '').trim().replace(/\/+$/, '');
  if (!/^https?:\/\/[^/]+/i.test(raw)) return null;
  const deployed = !!process.env.VERCEL || process.env.NODE_ENV === 'production';
  if (deployed && /^https?:\/\/(localhost|127\.0\.0\.1|0\.0\.0\.0)(:\d+)?/i.test(raw)) return null;
  return raw;
}

function siteUrl(...preferred) {
  for (const v of [...preferred, process.env.FRONTEND_URL]) {
    const ok = cleanSiteUrl(v);
    if (ok) return ok;
  }
  return DEFAULT_SITE;
}

module.exports = { siteUrl, DEFAULT_SITE };
