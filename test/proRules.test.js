const test = require('node:test');
const assert = require('node:assert/strict');
const rules = require('../src/services/proRules');

test('stars only when there are reviews', () => {
  assert.equal(rules.publicStats({ rating_avg: 4.5, rating_count: 0 }).rating_avg, null);
  assert.equal(rules.publicStats({ rating_avg: '4.50', rating_count: 2 }).rating_avg, 4.5);
});

test('reply time only after three replies', () => {
  assert.equal(rules.publicStats({ reply_count: 2, median_reply_minutes: 30 }).reply_time_minutes, null);
  assert.equal(rules.publicStats({ reply_count: 3, median_reply_minutes: 30 }).reply_time_minutes, 30);
  assert.equal(rules.publicStats({ reply_count: 5, median_reply_minutes: null }).reply_time_minutes, null);
});

test('toPublicPro drops internal counters', () => {
  const pro = rules.toPublicPro({ id: 'p', reply_count: 4, median_reply_minutes: 12, rating_count: 0, rating_avg: null });
  assert.equal('reply_count' in pro, false);
  assert.equal('median_reply_minutes' in pro, false);
  assert.equal(pro.reply_time_minutes, 12);
});

test('validateReview', () => {
  assert.match(rules.validateReview({ rating: 0 }).error, /1 to 5/);
  assert.match(rules.validateReview({ rating: 3.5 }).error, /1 to 5/);
  assert.match(rules.validateReview({ rating: 6 }).error, /1 to 5/);
  assert.deepEqual(rules.validateReview({ rating: '5', body: '  Great  ' }), { rating: 5, body: 'Great' });
  assert.deepEqual(rules.validateReview({ rating: 4, body: '   ' }), { rating: 4, body: null });
  assert.match(rules.validateReview({ rating: 4, body: 'x'.repeat(1001) }).error, /1000/);
});

test('validateConnectMessage', () => {
  assert.deepEqual(rules.validateConnectMessage(undefined), { message: null });
  assert.deepEqual(rules.validateConnectMessage('  hi '), { message: 'hi' });
  assert.match(rules.validateConnectMessage('x'.repeat(501)).error, /500/);
});

test('reviews need an accepted Connect', () => {
  assert.equal(rules.canReview([]), false);
  assert.equal(rules.canReview([{ status: 'pending' }, { status: 'declined' }]), false);
  assert.equal(rules.canReview([{ status: 'declined' }, { status: 'accepted' }]), true);
});

test('connectionState: accepted > pending > latest declined > none', () => {
  assert.equal(rules.connectionState([]).state, 'none');
  assert.equal(rules.connectionState([{ status: 'cancelled' }]).state, 'none');
  assert.equal(rules.connectionState([{ status: 'declined' }]).state, 'declined');
  assert.equal(rules.connectionState([{ status: 'pending' }, { status: 'declined' }]).state, 'pending');
  assert.equal(rules.connectionState([{ status: 'pending' }, { status: 'accepted' }]).state, 'accepted');
  // An old decline followed by a newer cancel: the member may ask again.
  assert.equal(rules.connectionState([{ status: 'cancelled' }, { status: 'declined' }]).state, 'declined');
});

test('cleanCategory', () => {
  assert.deepEqual(rules.cleanCategory(undefined), { value: undefined });
  assert.deepEqual(rules.cleanCategory('  '), { value: null });
  assert.deepEqual(rules.cleanCategory('  Hair   &  Beauty '), { value: 'Hair & Beauty' });
  assert.match(rules.cleanCategory('x'.repeat(41)).error, /40/);
});

test('direct contact: owner always, members only after an accepted Connect', () => {
  assert.equal(rules.canSeeDirectContact({ isOwner: true }), true);
  assert.equal(rules.canSeeDirectContact({ isOwner: false, connectionState: 'accepted' }), true);
  for (const state of ['none', 'pending', 'declined', undefined]) {
    assert.equal(rules.canSeeDirectContact({ isOwner: false, connectionState: state }), false);
  }
});
