/**
 * BL Pro rules with no database access: what the public sees of ratings and
 * reply time, and validation of Connect messages and reviews.
 */

/** Reply time is shown only after this many answered requests. */
const MIN_REPLIES_FOR_REPLY_TIME = 3;
const CONNECT_MESSAGE_MAX = 500;
const REVIEW_BODY_MAX = 1000;
const CATEGORY_MAX = 40;

/** Public stats for a pro row: stars only when there are reviews, reply time only after 3 replies. */
function publicStats(row) {
  const ratingCount = Number(row.rating_count) || 0;
  const replyCount = Number(row.reply_count) || 0;
  return {
    rating_avg: ratingCount > 0 && row.rating_avg != null ? Number(row.rating_avg) : null,
    rating_count: ratingCount,
    reply_time_minutes:
      replyCount >= MIN_REPLIES_FOR_REPLY_TIME && row.median_reply_minutes != null
        ? Number(row.median_reply_minutes)
        : null,
  };
}

/** Removes internal counters and adds publicStats. */
function toPublicPro(row) {
  const { reply_count: _rc, median_reply_minutes: _m, ...rest } = row;
  return { ...rest, ...publicStats(row) };
}

function validateConnectMessage(value) {
  if (value === undefined || value === null) return { message: null };
  const message = String(value).trim();
  if (message.length > CONNECT_MESSAGE_MAX) {
    return { error: `Keep your message under ${CONNECT_MESSAGE_MAX} characters.` };
  }
  return { message: message || null };
}

function validateReview(body = {}) {
  const rating = Number(body.rating);
  if (!Number.isInteger(rating) || rating < 1 || rating > 5) return { error: 'Choose a rating from 1 to 5 stars.' };
  const text = body.body == null ? '' : String(body.body).trim();
  if (text.length > REVIEW_BODY_MAX) return { error: `Keep your review under ${REVIEW_BODY_MAX} characters.` };
  return { rating, body: text || null };
}

/** A member may review a pro only after the pro accepted a Connect request from them. */
function canReview(connections) {
  return (connections || []).some((c) => c.status === 'accepted');
}

/**
 * What a member may do next with a pro, from their requests (newest first).
 * Returns { state, connection }: state is none | pending | accepted | declined.
 */
function connectionState(connections) {
  const list = (connections || []).filter((c) => c.status !== 'cancelled');
  const accepted = list.find((c) => c.status === 'accepted');
  if (accepted) return { state: 'accepted', connection: accepted };
  const pending = list.find((c) => c.status === 'pending');
  if (pending) return { state: 'pending', connection: pending };
  if (list[0]?.status === 'declined') return { state: 'declined', connection: list[0] };
  return { state: 'none', connection: null };
}

/**
 * Phone and email are shared once the pro accepts a Connect request; the pro
 * always sees their own. Instagram and website stay public.
 */
function canSeeDirectContact({ isOwner, connectionState }) {
  return !!isOwner || connectionState === 'accepted';
}

function cleanCategory(value) {
  if (value === undefined) return { value: undefined };
  if (value === null || String(value).trim() === '') return { value: null };
  const text = String(value).trim().replace(/\s+/g, ' ');
  if (text.length > CATEGORY_MAX) return { error: `Category must be ${CATEGORY_MAX} characters or fewer.` };
  return { value: text };
}

module.exports = {
  MIN_REPLIES_FOR_REPLY_TIME,
  publicStats,
  toPublicPro,
  validateConnectMessage,
  validateReview,
  canReview,
  connectionState,
  cleanCategory,
  canSeeDirectContact,
};
