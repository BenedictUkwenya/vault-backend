/**
 * Event rules with no database access, so they can be unit tested:
 * field validation, the state a member sees, guestlist tabs and RSVP error copy.
 */

const HOUR_MS = 60 * 60 * 1000;
/** When an event has no end time, it stays listed this long after it starts. */
const DEFAULT_EVENT_HOURS = 6;
const AUDIENCES = ['open', 'invite_only'];
const SAVINGS_BASES = ['per_person', 'per_booking', 'per_item', 'total'];
const RSVP_STATUSES = ['going', 'maybe', 'declined'];
const MAX_PERKS = 6;

const EVENT_KEYS = [
  'is_event', 'starts_at', 'ends_at', 'venue_name', 'venue_address', 'dress_code',
  'capacity', 'audience', 'perks', 'savings_basis',
];

/**
 * Deals must be at least 25% off; events may also be free (0%).
 * Returns an error message, or null when the discount is allowed.
 */
function discountError(value, isEvent) {
  const pct = Number(value);
  const min = isEvent ? 0 : 25;
  if (!Number.isInteger(pct) || pct < min || pct > 100) {
    return isEvent
      ? 'Discount must be a whole number from 0 (free event) to 100.'
      : 'Discount must be a whole number from 25 to 100.';
  }
  return null;
}

function cleanText(value, max) {
  if (value === undefined) return undefined;
  if (value === null) return null;
  const text = String(value).trim().slice(0, max);
  return text || null;
}

function parseInstant(value, label) {
  if (value === undefined) return { value: undefined };
  if (value === null || value === '') return { value: null };
  const str = String(value);
  // Event times must say which moment they mean: a full ISO time with Z or an offset.
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/.test(str)) {
    return { error: `${label} must be a full date and time.` };
  }
  const d = new Date(str);
  if (Number.isNaN(d.getTime())) return { error: `${label} must be a full date and time.` };
  return { value: d.toISOString() };
}

/**
 * Validates the event part of a deal create or update.
 * `current` is the stored deal on update, so cross-field rules see the final values.
 * Returns { fields, endDate, error }: endDate is set when the deal's listing end
 * should follow the event (it was not given explicitly).
 */
function normalizeEventFields(body = {}, { current = null, now = new Date(), explicitEndDate = false } = {}) {
  const fields = {};
  const has = (k) => body[k] !== undefined;

  if (has('is_event')) fields.is_event = body.is_event === true || body.is_event === 'true';

  for (const [key, label] of [['starts_at', 'Start time'], ['ends_at', 'End time']]) {
    const parsed = parseInstant(body[key], label);
    if (parsed.error) return { error: parsed.error };
    if (parsed.value !== undefined) fields[key] = parsed.value;
  }

  const venueName = cleanText(body.venue_name, 120);
  if (venueName !== undefined) fields.venue_name = venueName;
  const venueAddress = cleanText(body.venue_address, 200);
  if (venueAddress !== undefined) fields.venue_address = venueAddress;
  const dressCode = cleanText(body.dress_code, 60);
  if (dressCode !== undefined) fields.dress_code = dressCode;

  if (has('capacity')) {
    if (body.capacity === null || body.capacity === '') fields.capacity = null;
    else {
      const n = Number(body.capacity);
      if (!Number.isInteger(n) || n < 1 || n > 100000) return { error: 'Capacity must be a whole number of 1 or more.' };
      fields.capacity = n;
    }
  }

  if (has('audience')) {
    if (!AUDIENCES.includes(body.audience)) return { error: 'Audience must be open or invite only.' };
    fields.audience = body.audience;
  }

  if (has('perks')) {
    if (body.perks === null) fields.perks = [];
    else if (!Array.isArray(body.perks)) return { error: 'Perks must be a list.' };
    else {
      fields.perks = body.perks
        .map((p) => String(p ?? '').trim().slice(0, 80))
        .filter(Boolean)
        .slice(0, MAX_PERKS);
    }
  }

  if (has('savings_basis')) {
    if (body.savings_basis === null || body.savings_basis === '') fields.savings_basis = null;
    else if (!SAVINGS_BASES.includes(body.savings_basis)) return { error: 'Savings basis is not one of the allowed values.' };
    else fields.savings_basis = body.savings_basis;
  }

  const merged = { ...(current || {}), ...fields };
  if (merged.is_event) {
    if (!merged.starts_at) return { error: 'An event needs a start time.' };
    if (merged.ends_at && new Date(merged.ends_at) <= new Date(merged.starts_at)) {
      return { error: 'The event must end after it starts.' };
    }
    const timesChanged = fields.starts_at !== undefined || fields.ends_at !== undefined || fields.is_event === true;
    if (timesChanged) {
      const end = eventEnd(merged);
      if (end <= now) return { error: 'The event has already ended.' };
      if (!explicitEndDate) return { fields, endDate: end.toISOString() };
    }
  }
  return { fields };
}

/** When the event is over (falls back to start + 6 hours, then the deal's end date). */
function eventEnd(event) {
  if (event.ends_at) return new Date(event.ends_at);
  if (event.starts_at) return new Date(new Date(event.starts_at).getTime() + DEFAULT_EVENT_HOURS * HOUR_MS);
  return new Date(event.end_date);
}

function hasEnded(event, now = new Date()) {
  const end = eventEnd(event);
  if (end <= now) return true;
  return !!event.end_date && new Date(event.end_date) <= now;
}

/**
 * The single state the app renders for a member and an event (brief: each state
 * has its own copy and action). Order matters: a past event is "ended" even if
 * the member was going.
 */
function eventState({ event, now = new Date(), myRsvp = null, invited = false, eligible = true, goingCount = 0, signedIn = true }) {
  if (hasEnded(event, now) || event.is_active === false) return 'ended';
  if (myRsvp === 'going') return 'going';
  if (myRsvp === 'maybe') return 'maybe';
  if (event.audience === 'invite_only' && !invited) return 'invite_only';
  if (!signedIn) return 'sign_in';
  if (!eligible) return 'not_eligible';
  if (event.capacity && goingCount >= event.capacity) return 'full';
  if (myRsvp === 'declined') return 'declined';
  if (invited) return 'invited';
  return 'open';
}

function spotsLeft(event, goingCount) {
  if (!event.capacity) return null;
  return Math.max(0, event.capacity - (goingCount || 0));
}

/**
 * Guestlist tabs. rows: [{ event, rsvp: 'going'|'maybe'|'declined'|null, invited: bool }]
 *   invites  upcoming events I'm invited to and haven't answered
 *   list     upcoming events I'm going to or might go to
 *   past     ended events I was invited to or RSVP'd going/maybe, newest first
 */
function guestlistTab(rows, tab, now = new Date()) {
  const startOf = (r) => new Date(r.event.starts_at || r.event.end_date).getTime();
  if (tab === 'invites') {
    return rows
      .filter((r) => r.invited && !r.rsvp && !hasEnded(r.event, now))
      .sort((a, b) => startOf(a) - startOf(b));
  }
  if (tab === 'list') {
    return rows
      .filter((r) => (r.rsvp === 'going' || r.rsvp === 'maybe') && !hasEnded(r.event, now))
      .sort((a, b) => startOf(a) - startOf(b));
  }
  if (tab === 'past') {
    return rows
      .filter((r) => hasEnded(r.event, now) && (r.invited || r.rsvp === 'going' || r.rsvp === 'maybe'))
      .sort((a, b) => startOf(b) - startOf(a));
  }
  return [];
}

const RSVP_ERRORS = {
  bad_status: [400, 'Choose Going, Maybe or Can’t make it.'],
  not_found: [404, 'Event not found.'],
  inactive: [400, 'This event is no longer available.'],
  ended: [400, 'This event has already ended.'],
  invite_required: [403, 'This event is invitation only.'],
  full: [409, 'This event is full.'],
};

function rsvpError(code) {
  const [status, error] = RSVP_ERRORS[code] || [400, 'Could not save your RSVP.'];
  return { status, body: { error, code } };
}

/** "Amara Okoye" → "Amara". Who's-going lists show first names only. */
function firstName(fullName) {
  const first = String(fullName || '').trim().split(/\s+/)[0];
  return first || 'Member';
}

/**
 * Contact details on a host's guest list. Admins see emails; a business sees names only,
 * because members answer an RSVP, not share their email with the venue.
 */
function guestContact(profile, { asAdmin }) {
  return {
    name: profile?.full_name || null,
    email: asAdmin ? profile?.email || null : null,
  };
}

/** CSV columns for the guest list export; no email column for a business. */
function guestCsvHeader({ asAdmin }) {
  return asAdmin
    ? ['name', 'email', 'tier', 'status', 'invited', 'list', 'checked_in_at']
    : ['name', 'tier', 'status', 'invited', 'list', 'checked_in_at'];
}

module.exports = {
  guestContact,
  guestCsvHeader,
  EVENT_KEYS,
  RSVP_STATUSES,
  AUDIENCES,
  SAVINGS_BASES,
  normalizeEventFields,
  discountError,
  eventEnd,
  hasEnded,
  eventState,
  spotsLeft,
  guestlistTab,
  rsvpError,
  firstName,
};
