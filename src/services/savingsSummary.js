/**
 * Savings totals per currency. Only redemptions staff have verified count, the
 * same rule as profiles.total_savings. Amounts in different currencies are never
 * added together.
 */
const { currencyForCountry } = require('../utils/currency');

const round2 = (n) => Math.round(n * 100) / 100;

/**
 * rows: [{ id, deal_id, savings_amount, verified_at, country, title, business_name, savings_basis }]
 */
function summarizeSavings(rows, now = new Date(), { recentLimit = 10 } = {}) {
  const verified = (rows || []).filter((r) => r.verified_at);
  const monthStart = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1);
  const yearStart = Date.UTC(now.getUTCFullYear(), 0, 1);

  const byCurrency = new Map();
  for (const r of verified) {
    const currency = currencyForCountry(r.country);
    const amount = Number(r.savings_amount) || 0;
    const at = new Date(r.verified_at).getTime();
    const bucket = byCurrency.get(currency) || { currency, total: 0, this_month: 0, this_year: 0, count: 0 };
    bucket.count += 1;
    bucket.total += amount;
    if (at >= yearStart) bucket.this_year += amount;
    if (at >= monthStart) bucket.this_month += amount;
    byCurrency.set(currency, bucket);
  }

  const by_currency = [...byCurrency.values()]
    .map((b) => ({ ...b, total: round2(b.total), this_month: round2(b.this_month), this_year: round2(b.this_year) }))
    .sort((a, b) => b.count - a.count || b.total - a.total);

  const recent = verified
    .slice()
    .sort((a, b) => new Date(b.verified_at) - new Date(a.verified_at))
    .slice(0, recentLimit)
    .map((r) => ({
      id: r.id,
      deal_id: r.deal_id,
      title: r.title || null,
      business_name: r.business_name || null,
      amount: r.savings_amount == null ? null : round2(Number(r.savings_amount)),
      currency: currencyForCountry(r.country),
      savings_basis: r.savings_basis || null,
      verified_at: r.verified_at,
    }));

  // Six calendar months (UTC) ending this month, in the primary currency only, for
  // the savings chart. Oldest first; months with no savings are 0.
  const primary = by_currency[0]?.currency || null;
  const by_month = [];
  if (primary) {
    for (let i = 5; i >= 0; i -= 1) {
      const start = Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1);
      const end = Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i + 1, 1);
      const amount = verified
        .filter((r) => currencyForCountry(r.country) === primary)
        .filter((r) => {
          const at = new Date(r.verified_at).getTime();
          return at >= start && at < end;
        })
        .reduce((sum, r) => sum + (Number(r.savings_amount) || 0), 0);
      by_month.push({ month: new Date(start).toISOString().slice(0, 7), amount: round2(amount) });
    }
  }

  return {
    // Kept for builds that read one number. Same value as profiles.total_savings.
    total_savings: round2(verified.reduce((s, r) => s + (Number(r.savings_amount) || 0), 0)),
    redemption_count: verified.length,
    by_currency,
    primary_currency: by_currency[0]?.currency || null,
    recent,
    by_month,
  };
}

module.exports = { summarizeSavings };
