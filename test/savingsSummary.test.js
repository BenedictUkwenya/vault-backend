const test = require('node:test');
const assert = require('node:assert/strict');
const { summarizeSavings } = require('../src/services/savingsSummary');

const NOW = new Date('2027-03-15T12:00:00Z');

const row = (over) => ({
  id: Math.random().toString(36).slice(2),
  deal_id: 'd',
  savings_amount: 10,
  verified_at: '2027-03-10T10:00:00Z',
  country: 'United States',
  title: 'Deal',
  business_name: 'Biz',
  ...over,
});

test('never adds different currencies together', () => {
  const s = summarizeSavings(
    [
      row({ savings_amount: 12000, country: 'Nigeria' }),
      row({ savings_amount: 8000.5, country: 'NG' }),
      row({ savings_amount: 15.25, country: 'United States' }),
    ],
    NOW
  );
  const ngn = s.by_currency.find((b) => b.currency === 'NGN');
  const usd = s.by_currency.find((b) => b.currency === 'USD');
  assert.equal(ngn.total, 20000.5);
  assert.equal(ngn.count, 2);
  assert.equal(usd.total, 15.25);
  assert.equal(s.primary_currency, 'NGN', 'most redemptions first');
});

test('only verified redemptions count', () => {
  const s = summarizeSavings([row({ verified_at: null, savings_amount: 999 }), row({ savings_amount: 5 })], NOW);
  assert.equal(s.redemption_count, 1);
  assert.equal(s.total_savings, 5);
});

test('this month and this year use UTC calendar boundaries', () => {
  const s = summarizeSavings(
    [
      row({ savings_amount: 1, verified_at: '2027-03-01T00:00:00Z' }),
      row({ savings_amount: 2, verified_at: '2027-02-28T23:59:59Z' }),
      row({ savings_amount: 4, verified_at: '2026-12-31T23:59:59Z' }),
    ],
    NOW
  );
  const usd = s.by_currency[0];
  assert.equal(usd.this_month, 1);
  assert.equal(usd.this_year, 3);
  assert.equal(usd.total, 7);
});

test('missing amounts count as redemptions but add nothing', () => {
  const s = summarizeSavings([row({ savings_amount: null }), row({ savings_amount: '7.10' })], NOW);
  assert.equal(s.by_currency[0].count, 2);
  assert.equal(s.by_currency[0].total, 7.1);
  assert.equal(s.recent.find((r) => r.amount === null) !== undefined, true);
});

test('rounding avoids floating point noise', () => {
  const s = summarizeSavings([row({ savings_amount: 0.1 }), row({ savings_amount: 0.2 })], NOW);
  assert.equal(s.by_currency[0].total, 0.3);
});

test('recent is newest first and limited', () => {
  const rows = Array.from({ length: 15 }, (_, i) =>
    row({ id: `r${i}`, verified_at: new Date(Date.UTC(2027, 2, 1 + i)).toISOString() })
  );
  const s = summarizeSavings(rows, NOW);
  assert.equal(s.recent.length, 10);
  assert.equal(s.recent[0].id, 'r14');
  assert.equal(s.recent[0].currency, 'USD');
});

test('empty history', () => {
  const s = summarizeSavings([], NOW);
  assert.deepEqual(s, { total_savings: 0, redemption_count: 0, by_currency: [], primary_currency: null, recent: [], by_month: [] });
});

test('by_month covers six months of the primary currency, oldest first', () => {
  const s = summarizeSavings(
    [
      row({ savings_amount: 10, verified_at: '2027-03-02T10:00:00Z' }),
      row({ savings_amount: 5, verified_at: '2027-01-31T23:00:00Z' }),
      row({ savings_amount: 4, verified_at: '2026-10-01T00:00:00Z' }),
      row({ savings_amount: 99, verified_at: '2026-09-30T10:00:00Z' }), // before the window
      row({ savings_amount: 1000, verified_at: '2027-03-03T10:00:00Z', country: 'Nigeria' }), // other currency
    ],
    NOW
  );
  assert.deepEqual(s.by_month, [
    { month: '2026-10', amount: 4 },
    { month: '2026-11', amount: 0 },
    { month: '2026-12', amount: 0 },
    { month: '2027-01', amount: 5 },
    { month: '2027-02', amount: 0 },
    { month: '2027-03', amount: 10 },
  ]);
});
