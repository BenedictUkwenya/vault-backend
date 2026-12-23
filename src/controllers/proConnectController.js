/**
 * BL Pro Connect requests and reviews (redesign B2), plus the admin tools for
 * the BL Pro listing (category, featured carousel) and review moderation.
 */
const supabase = require('../config/supabase');
const notificationService = require('../services/notificationService');
const { logAdminAction } = require('../utils/adminAudit');
const rules = require('../services/proRules');
const { firstName } = require('../services/eventRules');

const DECLINE_COOLDOWN_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;

async function loadApprovedPro(id) {
  const { data } = await supabase
    .from('bl_pros')
    .select('id, user_id, display_name, status')
    .eq('id', id)
    .maybeSingle();
  return data && data.status === 'approved' ? data : null;
}

async function myConnections(proId, memberId) {
  const { data } = await supabase
    .from('pro_connections')
    .select('id, status, message, created_at, responded_at')
    .eq('pro_id', proId)
    .eq('member_id', memberId)
    .order('created_at', { ascending: false })
    .limit(20);
  return data || [];
}

/** What a signed-in member sees about their own relationship with a pro (used by GET /pros/:id). */
async function viewerContext(proId, userId) {
  const [connections, reviewRes] = await Promise.all([
    myConnections(proId, userId),
    supabase.from('pro_reviews').select('id, rating, body, status, created_at, updated_at').eq('pro_id', proId).eq('member_id', userId).maybeSingle(),
  ]);
  const { state, connection } = rules.connectionState(connections);
  return {
    my_connection: connection ? { id: connection.id, status: connection.status, created_at: connection.created_at } : null,
    connection_state: state,
    can_review: rules.canReview(connections),
    my_review: reviewRes.data || null,
  };
}

/** GET /pros/categories — chips from real data: category, or profession when none is set. */
async function categories(req, res) {
  const { data, error } = await supabase.from('bl_pros').select('category, profession').eq('status', 'approved').limit(2000);
  if (error) return res.status(400).json({ error: error.message });
  const counts = new Map();
  for (const row of data || []) {
    const label = (row.category || row.profession || '').trim();
    if (!label) continue;
    const key = label.toLowerCase();
    const entry = counts.get(key) || { label, count: 0 };
    entry.count += 1;
    counts.set(key, entry);
  }
  res.json({ categories: [...counts.values()].sort((a, b) => b.count - a.count || a.label.localeCompare(b.label)) });
}

/** POST /pros/:id/connect { message? } */
async function connect(req, res) {
  const pro = await loadApprovedPro(req.params.id);
  if (!pro) return res.status(404).json({ error: 'BL Pro not found' });
  if (pro.user_id === req.user.id) return res.status(400).json({ error: 'This is your own BL Pro profile.' });

  const { message, error: invalid } = rules.validateConnectMessage(req.body?.message);
  if (invalid) return res.status(400).json({ error: invalid });

  const { state, connection } = rules.connectionState(await myConnections(pro.id, req.user.id));
  if (state === 'pending' || state === 'accepted') {
    return res.json({ connection, connection_state: state, created: false });
  }
  if (state === 'declined' && connection.responded_at
      && Date.now() - new Date(connection.responded_at).getTime() < DECLINE_COOLDOWN_DAYS * DAY_MS) {
    return res.status(409).json({
      error: `${pro.display_name} can’t take your request right now. You can ask again later.`,
      code: 'recently_declined',
    });
  }

  const { data: created, error } = await supabase
    .from('pro_connections')
    .insert({ pro_id: pro.id, member_id: req.user.id, message })
    .select('id, status, message, created_at, responded_at')
    .single();
  if (error?.code === '23505') {
    // A double tap raced us; return the open request.
    const again = rules.connectionState(await myConnections(pro.id, req.user.id));
    return res.json({ connection: again.connection, connection_state: again.state, created: false });
  }
  if (error) return res.status(400).json({ error: error.message });

  try {
    const { data: me } = await supabase.from('profiles').select('full_name').eq('id', req.user.id).maybeSingle();
    await notificationService.createNotification({
      userId: pro.user_id,
      title: 'New Connect request',
      body: `${firstName(me?.full_name)} would like to connect with you on BL Pro.`,
      type: 'pro',
      data: { kind: 'pro_connect_request', connection_id: created.id, pro_id: pro.id },
    });
  } catch (_) {
    /* the request is saved either way */
  }

  res.status(201).json({ connection: created, connection_state: 'pending', created: true });
}

/** The approved BL Pro profile owned by the signed-in user, if any. */
async function myProProfile(userId) {
  const { data } = await supabase.from('bl_pros').select('id, display_name, status').eq('user_id', userId).maybeSingle();
  return data || null;
}

/** GET /pros/connections/inbox?status=pending|accepted|declined — requests to my BL Pro profile. */
async function inbox(req, res) {
  const pro = await myProProfile(req.user.id);
  if (!pro) return res.status(403).json({ error: 'You don’t have a BL Pro profile.' });
  const status = ['pending', 'accepted', 'declined'].includes(req.query.status) ? req.query.status : 'pending';

  const { data, error } = await supabase
    .from('pro_connections')
    .select('id, status, message, created_at, responded_at, member:profiles!pro_connections_member_id_fkey(id, full_name, avatar_url, membership_tier, city)')
    .eq('pro_id', pro.id)
    .eq('status', status)
    .order('created_at', { ascending: false })
    .limit(100);
  if (error) return res.status(400).json({ error: error.message });

  const { count: pending } = await supabase
    .from('pro_connections')
    .select('id', { count: 'exact', head: true })
    .eq('pro_id', pro.id)
    .eq('status', 'pending');

  // Members are shown by first name, tier and city; contact happens after accepting.
  const requests = (data || []).map((r) => ({
    id: r.id,
    status: r.status,
    message: r.message,
    created_at: r.created_at,
    responded_at: r.responded_at,
    member: r.member
      ? {
          id: r.member.id,
          name: r.status === 'accepted' ? r.member.full_name : firstName(r.member.full_name),
          avatar_url: r.member.avatar_url,
          tier: r.member.membership_tier,
          city: r.member.city,
        }
      : null,
  }));
  res.json({ requests, pending_count: pending || 0 });
}

/** GET /pros/connections/sent — my requests to pros. */
async function sent(req, res) {
  const { data, error } = await supabase
    .from('pro_connections')
    .select('id, status, message, created_at, responded_at, pro:bl_pros(id, display_name, profession, avatar_url)')
    .eq('member_id', req.user.id)
    .neq('status', 'cancelled')
    .order('created_at', { ascending: false })
    .limit(100);
  if (error) return res.status(400).json({ error: error.message });
  res.json({ connections: data || [] });
}

/** PATCH /pros/connections/:id { action: accept | decline } — by the pro. */
async function respond(req, res) {
  const action = req.body?.action;
  if (!['accept', 'decline'].includes(action)) return res.status(400).json({ error: 'Choose accept or decline.' });
  const pro = await myProProfile(req.user.id);
  if (!pro) return res.status(403).json({ error: 'You don’t have a BL Pro profile.' });

  const status = action === 'accept' ? 'accepted' : 'declined';
  // Conditional on still pending, so two taps can't both answer.
  const { data, error } = await supabase
    .from('pro_connections')
    .update({ status, responded_at: new Date().toISOString() })
    .eq('id', req.params.id)
    .eq('pro_id', pro.id)
    .eq('status', 'pending')
    .select('id, member_id, status, responded_at')
    .maybeSingle();
  if (error) return res.status(400).json({ error: error.message });
  if (!data) return res.status(409).json({ error: 'This request was already answered or withdrawn.' });

  try {
    await notificationService.createNotification({
      userId: data.member_id,
      title: status === 'accepted' ? 'Connect request accepted' : 'Connect request update',
      body:
        status === 'accepted'
          ? `${pro.display_name} accepted your request. You can now contact them from their profile.`
          : `${pro.display_name} can’t take your request right now.`,
      type: 'pro',
      data: { kind: `pro_connect_${status}`, connection_id: data.id, pro_id: pro.id },
    });
  } catch (_) {}

  res.json({ id: data.id, status: data.status, responded_at: data.responded_at });
}

/** PATCH /pros/connections/:id/cancel — the member withdraws a pending request. */
async function cancel(req, res) {
  const { data, error } = await supabase
    .from('pro_connections')
    .update({ status: 'cancelled' })
    .eq('id', req.params.id)
    .eq('member_id', req.user.id)
    .eq('status', 'pending')
    .select('id, status')
    .maybeSingle();
  if (error) return res.status(400).json({ error: error.message });
  if (!data) return res.status(409).json({ error: 'This request was already answered.' });
  res.json(data);
}

// ── Reviews ─────────────────────────────────────────────────────────────────

/** GET /pros/:id/reviews?page= — visible reviews, first names only. */
async function listReviews(req, res) {
  const page = Math.max(1, parseInt(req.query.page, 10) || 1);
  const limit = Math.min(50, Math.max(1, parseInt(req.query.limit, 10) || 20));
  const offset = (page - 1) * limit;
  const { data, error, count } = await supabase
    .from('pro_reviews')
    .select('id, rating, body, created_at, updated_at, member:profiles!pro_reviews_member_id_fkey(full_name, avatar_url)', { count: 'exact' })
    .eq('pro_id', req.params.id)
    .eq('status', 'visible')
    .order('created_at', { ascending: false })
    .range(offset, offset + limit - 1);
  if (error) return res.status(400).json({ error: error.message });
  res.json({
    reviews: (data || []).map((r) => ({
      id: r.id,
      rating: r.rating,
      body: r.body,
      created_at: r.created_at,
      edited: r.updated_at && r.updated_at !== r.created_at,
      author: { first_name: firstName(r.member?.full_name), avatar_url: r.member?.avatar_url || null },
    })),
    total: count || 0,
    page,
    limit,
  });
}

/** POST /pros/:id/reviews { rating, body? } — create or edit my review (after an accepted Connect). */
async function upsertReview(req, res) {
  const pro = await loadApprovedPro(req.params.id);
  if (!pro) return res.status(404).json({ error: 'BL Pro not found' });
  if (pro.user_id === req.user.id) return res.status(400).json({ error: 'You can’t review yourself.' });

  const { rating, body, error: invalid } = rules.validateReview(req.body || {});
  if (invalid) return res.status(400).json({ error: invalid });

  const connections = await myConnections(pro.id, req.user.id);
  if (!rules.canReview(connections)) {
    return res.status(403).json({ error: 'You can review a BL Pro after they accept your Connect request.', code: 'connect_required' });
  }
  const accepted = connections.find((c) => c.status === 'accepted');

  const { data: existing } = await supabase
    .from('pro_reviews')
    .select('id, status')
    .eq('pro_id', pro.id)
    .eq('member_id', req.user.id)
    .maybeSingle();

  let result;
  if (existing) {
    // Editing keeps a hidden review hidden; moderators decide when it returns.
    result = await supabase
      .from('pro_reviews')
      .update({ rating, body, updated_at: new Date().toISOString() })
      .eq('id', existing.id)
      .select('id, rating, body, status, created_at, updated_at')
      .single();
  } else {
    result = await supabase
      .from('pro_reviews')
      .insert({ pro_id: pro.id, member_id: req.user.id, connection_id: accepted?.id || null, rating, body })
      .select('id, rating, body, status, created_at, updated_at')
      .single();
  }
  if (result.error) return res.status(400).json({ error: result.error.message });

  if (!existing) {
    try {
      await notificationService.createNotification({
        userId: pro.user_id,
        title: 'New review',
        body: `You received a ${rating}-star review on BL Pro.`,
        type: 'pro',
        data: { kind: 'pro_review', pro_id: pro.id, review_id: result.data.id },
      });
    } catch (_) {}
  }

  res.status(existing ? 200 : 201).json({ review: result.data });
}

/** DELETE /pros/:id/reviews/mine */
async function deleteMyReview(req, res) {
  const { error, count } = await supabase
    .from('pro_reviews')
    .delete({ count: 'exact' })
    .eq('pro_id', req.params.id)
    .eq('member_id', req.user.id);
  if (error) return res.status(400).json({ error: error.message });
  res.json({ deleted: (count || 0) > 0 });
}

/** POST /pros/reviews/:id/report { reason? } */
async function reportReview(req, res) {
  const reason = req.body?.reason == null ? null : String(req.body.reason).trim().slice(0, 300) || null;
  const { data: review } = await supabase.from('pro_reviews').select('id, member_id, status').eq('id', req.params.id).maybeSingle();
  if (!review || review.status !== 'visible') return res.status(404).json({ error: 'Review not found' });
  if (review.member_id === req.user.id) return res.status(400).json({ error: 'You can’t report your own review.' });

  const { error } = await supabase
    .from('pro_review_reports')
    .upsert({ review_id: review.id, reporter_id: req.user.id, reason }, { onConflict: 'review_id,reporter_id', ignoreDuplicates: true });
  if (error) return res.status(400).json({ error: error.message });

  const { count } = await supabase
    .from('pro_review_reports')
    .select('id', { count: 'exact', head: true })
    .eq('review_id', review.id)
    .is('resolved_at', null);
  await supabase.from('pro_reviews').update({ report_count: count || 0 }).eq('id', review.id);

  res.json({ reported: true });
}

// ── Admin ───────────────────────────────────────────────────────────────────

/** PATCH /admin/pros/:id/listing { category?, is_featured?, featured_order? } */
async function adminSetListing(req, res) {
  const { data: current } = await supabase
    .from('bl_pros')
    .select('id, category, is_featured, featured_order')
    .eq('id', req.params.id)
    .maybeSingle();
  if (!current) return res.status(404).json({ error: 'BL Pro not found' });

  const updates = {};
  const category = rules.cleanCategory(req.body?.category);
  if (category.error) return res.status(400).json({ error: category.error });
  if (category.value !== undefined) updates.category = category.value;
  if (req.body?.is_featured !== undefined) updates.is_featured = req.body.is_featured === true;
  if (req.body?.featured_order !== undefined) {
    const n = req.body.featured_order === null ? null : Number(req.body.featured_order);
    if (n !== null && (!Number.isInteger(n) || n < 0 || n > 999)) {
      return res.status(400).json({ error: 'Order must be a whole number from 0 to 999.' });
    }
    updates.featured_order = n;
  }
  if (!Object.keys(updates).length) return res.status(400).json({ error: 'Nothing to change.' });

  const { data, error } = await supabase
    .from('bl_pros')
    .update({ ...updates, updated_at: new Date().toISOString() })
    .eq('id', current.id)
    .select('id, display_name, category, is_featured, featured_order')
    .single();
  if (error) return res.status(400).json({ error: error.message });

  await logAdminAction(req, { action: 'pro.listing_update', targetType: 'pro', targetId: current.id, before: current, after: updates });
  res.json(data);
}

/** GET /admin/pro-connections?status=&pro_id= */
async function adminConnections(req, res) {
  const limit = Math.min(200, Math.max(1, parseInt(req.query.limit, 10) || 50));
  let query = supabase
    .from('pro_connections')
    .select(
      'id, status, message, created_at, responded_at, pro:bl_pros(id, display_name, profession), member:profiles!pro_connections_member_id_fkey(id, full_name, email)',
      { count: 'exact' }
    )
    .order('created_at', { ascending: false })
    .limit(limit);
  if (['pending', 'accepted', 'declined', 'cancelled'].includes(req.query.status)) query = query.eq('status', req.query.status);
  if (req.query.pro_id) query = query.eq('pro_id', req.query.pro_id);
  const { data, error, count } = await query;
  if (error) return res.status(400).json({ error: error.message });
  res.json({ connections: data || [], total: count || 0 });
}

/** GET /admin/pro-reviews?status=visible|hidden|reported */
async function adminReviews(req, res) {
  const limit = Math.min(200, Math.max(1, parseInt(req.query.limit, 10) || 50));
  let query = supabase
    .from('pro_reviews')
    .select(
      'id, rating, body, status, hidden_reason, hidden_at, report_count, created_at, updated_at, pro:bl_pros(id, display_name), member:profiles!pro_reviews_member_id_fkey(id, full_name, email)',
      { count: 'exact' }
    )
    .limit(limit);
  if (req.query.status === 'reported') {
    query = query.gt('report_count', 0).eq('status', 'visible').order('report_count', { ascending: false });
  } else {
    if (['visible', 'hidden'].includes(req.query.status)) query = query.eq('status', req.query.status);
    query = query.order('created_at', { ascending: false });
  }
  const { data, error, count } = await query;
  if (error) return res.status(400).json({ error: error.message });

  let reports = {};
  const reportedIds = (data || []).filter((r) => r.report_count > 0).map((r) => r.id);
  if (reportedIds.length) {
    const { data: rows } = await supabase
      .from('pro_review_reports')
      .select('review_id, reason, created_at')
      .in('review_id', reportedIds)
      .is('resolved_at', null)
      .order('created_at', { ascending: false });
    reports = (rows || []).reduce((acc, r) => {
      (acc[r.review_id] = acc[r.review_id] || []).push({ reason: r.reason, created_at: r.created_at });
      return acc;
    }, {});
  }
  res.json({ reviews: (data || []).map((r) => ({ ...r, reports: reports[r.id] || [] })), total: count || 0 });
}

/** PATCH /admin/pro-reviews/:id { action: hide | restore | dismiss_reports, reason? } */
async function adminModerateReview(req, res) {
  const action = req.body?.action;
  if (!['hide', 'restore', 'dismiss_reports'].includes(action)) {
    return res.status(400).json({ error: 'Choose hide, restore or dismiss_reports.' });
  }
  const reason = req.body?.reason == null ? null : String(req.body.reason).trim().slice(0, 300) || null;
  if (action === 'hide' && !reason) return res.status(400).json({ error: 'Give a reason for hiding this review.' });

  const { data: before } = await supabase.from('pro_reviews').select('id, status, hidden_reason, report_count').eq('id', req.params.id).maybeSingle();
  if (!before) return res.status(404).json({ error: 'Review not found' });

  const now = new Date().toISOString();
  const updates =
    action === 'hide'
      ? { status: 'hidden', hidden_reason: reason, hidden_by: req.user.id, hidden_at: now, report_count: 0 }
      : action === 'restore'
        ? { status: 'visible', hidden_reason: null, hidden_by: null, hidden_at: null, report_count: 0 }
        : { report_count: 0 };

  const { data, error } = await supabase
    .from('pro_reviews')
    .update(updates)
    .eq('id', before.id)
    .select('id, status, hidden_reason, report_count')
    .single();
  if (error) return res.status(400).json({ error: error.message });
  await supabase.from('pro_review_reports').update({ resolved_at: now }).eq('review_id', before.id).is('resolved_at', null);

  await logAdminAction(req, { action: `pro_review.${action}`, targetType: 'pro_review', targetId: before.id, before, after: { ...updates, reason } });
  res.json(data);
}

module.exports = {
  viewerContext,
  categories,
  connect,
  inbox,
  sent,
  respond,
  cancel,
  listReviews,
  upsertReview,
  deleteMyReview,
  reportReview,
  adminSetListing,
  adminConnections,
  adminReviews,
  adminModerateReview,
};
