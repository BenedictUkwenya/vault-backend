// Early access: an invitation skips the wait (F-42 in the 2026-12-24 test run).
const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');

// Stand-in for the Supabase client: event_invites come from a list; no subscriptions.
let invites = [];
const fakeSupabase = {
  from(table) {
    const filters = {};
    const q = {
      select: () => q,
      eq: (col, val) => ((filters[col] = val), q),
      in: () => q,
      // subscriptions: the viewer has no Founding Business / BL Pro plan.
      limit: async () => ({
        data: table === 'event_invites' ? invites.filter((r) => r.deal_id === filters.deal_id && r.user_id === filters.user_id) : [],
      }),
    };
    return q;
  },
};
require.cache[path.resolve(__dirname, '../src/config/supabase.js')] = { exports: fakeSupabase };
const { inEarlyAccess } = require('../src/services/dealAccess');

const justNow = new Date().toISOString();
const freeViewer = () => ({ user: { id: 'u1' }, profile: { role: 'user', membership_tier: 'free' } });

test('a new event is in early access for a free member', async () => {
  invites = [];
  assert.strictEqual(await inEarlyAccess({ id: 'e1', is_event: true, created_at: justNow }, freeViewer()), true);
});

test('an invited free member can open a new event', async () => {
  invites = [{ deal_id: 'e1', user_id: 'u1' }];
  assert.strictEqual(await inEarlyAccess({ id: 'e1', is_event: true, created_at: justNow }, freeViewer()), false);
});

test('an invitation to another event does not help', async () => {
  invites = [{ deal_id: 'e2', user_id: 'u1' }];
  assert.strictEqual(await inEarlyAccess({ id: 'e1', is_event: true, created_at: justNow }, freeViewer()), true);
});

test('plain deals still wait', async () => {
  invites = [{ deal_id: 'd1', user_id: 'u1' }];
  assert.strictEqual(await inEarlyAccess({ id: 'd1', is_event: false, created_at: justNow }, freeViewer()), true);
});

test('old events are open to everyone', async () => {
  invites = [];
  const old = new Date(Date.now() - 48 * 3600 * 1000).toISOString();
  assert.strictEqual(await inEarlyAccess({ id: 'e1', is_event: true, created_at: old }, freeViewer()), false);
});
