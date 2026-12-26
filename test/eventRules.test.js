const test = require('node:test');
const assert = require('node:assert/strict');
const rules = require('../src/services/eventRules');

const NOW = new Date('2027-01-10T12:00:00Z');
const at = (iso) => new Date(iso).toISOString();

const baseEvent = (over = {}) => ({
  id: 'e1',
  is_event: true,
  is_active: true,
  audience: 'open',
  capacity: null,
  starts_at: '2027-01-15T19:00:00Z',
  ends_at: '2027-01-15T23:00:00Z',
  end_date: '2027-01-15T23:00:00Z',
  ...over,
});

test('normalizeEventFields: an event needs a start time', () => {
  const r = rules.normalizeEventFields({ is_event: true }, { now: NOW });
  assert.equal(r.error, 'An event needs a start time.');
});

test('normalizeEventFields: times must be full ISO with a zone', () => {
  assert.match(rules.normalizeEventFields({ starts_at: '2027-01-15 19:00' }, { now: NOW }).error, /full date and time/);
  assert.match(rules.normalizeEventFields({ starts_at: '2027-01-15' }, { now: NOW }).error, /full date and time/);
  assert.equal(rules.normalizeEventFields({ starts_at: '2027-01-15T19:00:00+01:00' }, { now: NOW }).fields.starts_at, at('2027-01-15T18:00:00Z'));
});

test('normalizeEventFields: end must be after start', () => {
  const r = rules.normalizeEventFields(
    { is_event: true, starts_at: '2027-01-15T19:00:00Z', ends_at: '2027-01-15T18:00:00Z' },
    { now: NOW }
  );
  assert.equal(r.error, 'The event must end after it starts.');
});

test('normalizeEventFields: listing end follows the event end, or start + 6h', () => {
  const withEnd = rules.normalizeEventFields(
    { is_event: true, starts_at: '2027-01-15T19:00:00Z', ends_at: '2027-01-16T01:00:00Z' },
    { now: NOW }
  );
  assert.equal(withEnd.endDate, at('2027-01-16T01:00:00Z'));
  const noEnd = rules.normalizeEventFields({ is_event: true, starts_at: '2027-01-15T19:00:00Z' }, { now: NOW });
  assert.equal(noEnd.endDate, at('2027-01-16T01:00:00Z'));
});

test('normalizeEventFields: refuses an event that already ended', () => {
  const r = rules.normalizeEventFields({ is_event: true, starts_at: '2027-01-01T19:00:00Z' }, { now: NOW });
  assert.equal(r.error, 'The event has already ended.');
});

test('normalizeEventFields: update merges with the stored event', () => {
  const current = baseEvent();
  const r = rules.normalizeEventFields({ venue_name: '  The Lounge  ' }, { current, now: NOW });
  assert.deepEqual(r.fields, { venue_name: 'The Lounge' });
  assert.equal(r.endDate, undefined, 'unchanged times keep the listing end');
  const moved = rules.normalizeEventFields({ ends_at: '2027-01-16T02:00:00Z' }, { current, now: NOW });
  assert.equal(moved.endDate, at('2027-01-16T02:00:00Z'));
});

test('normalizeEventFields: capacity, audience, perks and savings basis', () => {
  assert.match(rules.normalizeEventFields({ capacity: 0 }).error, /Capacity/);
  assert.match(rules.normalizeEventFields({ capacity: 2.5 }).error, /Capacity/);
  assert.equal(rules.normalizeEventFields({ capacity: '' }).fields.capacity, null);
  assert.match(rules.normalizeEventFields({ audience: 'tier' }).error, /Audience/);
  assert.match(rules.normalizeEventFields({ savings_basis: 'per_hour' }).error, /Savings basis/);
  const perks = rules.normalizeEventFields({ perks: ['Welcome drink', '', ' Priority entry ', 'a', 'b', 'c', 'd', 'e'] }).fields.perks;
  assert.deepEqual(perks, ['Welcome drink', 'Priority entry', 'a', 'b', 'c', 'd']);
  assert.match(rules.normalizeEventFields({ perks: 'drink' }).error, /list/);
});

test('eventState: ended wins over everything', () => {
  const ev = baseEvent({ starts_at: '2027-01-09T19:00:00Z', ends_at: '2027-01-09T23:00:00Z', end_date: '2027-01-09T23:00:00Z' });
  assert.equal(rules.eventState({ event: ev, now: NOW, myRsvp: 'going' }), 'ended');
  assert.equal(rules.eventState({ event: baseEvent({ is_active: false }), now: NOW }), 'ended');
});

test('eventState: going and maybe show even when the event is full', () => {
  const ev = baseEvent({ capacity: 2 });
  assert.equal(rules.eventState({ event: ev, now: NOW, myRsvp: 'going', goingCount: 2 }), 'going');
  assert.equal(rules.eventState({ event: ev, now: NOW, myRsvp: 'maybe', goingCount: 2 }), 'maybe');
  assert.equal(rules.eventState({ event: ev, now: NOW, goingCount: 2 }), 'full');
  assert.equal(rules.eventState({ event: ev, now: NOW, goingCount: 1 }), 'open');
});

test('eventState: invite-only, eligibility, sign-in, invited', () => {
  const inviteOnly = baseEvent({ audience: 'invite_only' });
  assert.equal(rules.eventState({ event: inviteOnly, now: NOW }), 'invite_only');
  assert.equal(rules.eventState({ event: inviteOnly, now: NOW, invited: true }), 'invited');
  assert.equal(rules.eventState({ event: baseEvent(), now: NOW, signedIn: false }), 'sign_in');
  assert.equal(rules.eventState({ event: baseEvent(), now: NOW, eligible: false }), 'not_eligible');
  assert.equal(rules.eventState({ event: baseEvent(), now: NOW, myRsvp: 'declined' }), 'declined');
});

test('spotsLeft', () => {
  assert.equal(rules.spotsLeft(baseEvent(), 10), null);
  assert.equal(rules.spotsLeft(baseEvent({ capacity: 5 }), 3), 2);
  assert.equal(rules.spotsLeft(baseEvent({ capacity: 5 }), 9), 0);
});

test('guestlistTab: invites, on my list and past', () => {
  const upcomingA = baseEvent({ id: 'a', starts_at: '2027-01-20T19:00:00Z', ends_at: null, end_date: '2027-01-21T01:00:00Z' });
  const upcomingB = baseEvent({ id: 'b', starts_at: '2027-01-12T19:00:00Z', ends_at: null, end_date: '2027-01-13T01:00:00Z' });
  const past = baseEvent({ id: 'p', starts_at: '2027-01-02T19:00:00Z', ends_at: '2027-01-02T23:00:00Z', end_date: '2027-01-02T23:00:00Z' });
  const pastDeclined = baseEvent({ id: 'pd', starts_at: '2027-01-03T19:00:00Z', ends_at: '2027-01-03T23:00:00Z', end_date: '2027-01-03T23:00:00Z' });
  const rows = [
    { event: upcomingA, rsvp: null, invited: true },
    { event: upcomingB, rsvp: null, invited: true },
    { event: baseEvent({ id: 'g' }), rsvp: 'going', invited: false },
    { event: baseEvent({ id: 'm', starts_at: '2027-01-11T19:00:00Z', ends_at: null, end_date: '2027-01-12T01:00:00Z' }), rsvp: 'maybe', invited: true },
    { event: baseEvent({ id: 'd' }), rsvp: 'declined', invited: true },
    { event: past, rsvp: 'going', invited: false },
    { event: pastDeclined, rsvp: 'declined', invited: false },
  ];
  assert.deepEqual(rules.guestlistTab(rows, 'invites', NOW).map((r) => r.event.id), ['b', 'a']);
  assert.deepEqual(rules.guestlistTab(rows, 'list', NOW).map((r) => r.event.id), ['m', 'g']);
  assert.deepEqual(rules.guestlistTab(rows, 'past', NOW).map((r) => r.event.id), ['p']);
  assert.deepEqual(rules.guestlistTab(rows, 'nope', NOW), []);
});

test('rsvpError maps codes to status and copy', () => {
  assert.equal(rules.rsvpError('full').status, 409);
  assert.equal(rules.rsvpError('invite_required').status, 403);
  assert.equal(rules.rsvpError('ended').body.code, 'ended');
  assert.equal(rules.rsvpError('weird').status, 400);
});

test('firstName', () => {
  assert.equal(rules.firstName('  Amara   Okoye '), 'Amara');
  assert.equal(rules.firstName(null), 'Member');
});

test('discountError: events may be free, deals stay at 25% or more', () => {
  assert.equal(rules.discountError(0, true), null);
  assert.equal(rules.discountError(10, true), null);
  assert.equal(rules.discountError(100, true), null);
  assert.match(rules.discountError(0, false), /25 to 100/);
  assert.match(rules.discountError(24, false), /25 to 100/);
  assert.equal(rules.discountError(25, false), null);
  assert.match(rules.discountError(-1, true), /0 \(free event\)/);
  assert.match(rules.discountError(12.5, true), /whole number/);
  assert.match(rules.discountError(101, false), /25 to 100/);
});

test('guestContact: admins see the email, a business sees the name only', () => {
  const profile = { full_name: 'Ada Obi', email: 'ada@example.com' };
  assert.deepEqual(rules.guestContact(profile, { asAdmin: true }), { name: 'Ada Obi', email: 'ada@example.com' });
  assert.deepEqual(rules.guestContact(profile, { asAdmin: false }), { name: 'Ada Obi', email: null });
  assert.deepEqual(rules.guestContact(null, { asAdmin: true }), { name: null, email: null });
});

test('guestCsvHeader: no email column for a business', () => {
  assert.ok(rules.guestCsvHeader({ asAdmin: true }).includes('email'));
  assert.ok(!rules.guestCsvHeader({ asAdmin: false }).includes('email'));
});
