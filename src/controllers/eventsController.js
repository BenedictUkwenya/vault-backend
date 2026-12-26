/**
 * Events, RSVPs, invitations and the member Guestlist (redesign B1).
 * An event is a deal with is_event = true; see migration 055.
 */
const supabase = require('../config/supabase');
const logger = require('../config/logger');
const membership = require('../services/membershipService');
const notificationService = require('../services/notificationService');
const terms = require('../utils/termsAcceptance');
const { logAdminAction } = require('../utils/adminAudit');
const { earlyCutoff, inEarlyAccess, earlyAccessError, waitHours, applyScopeFilters } = require('../services/dealAccess');
const rules = require('../services/eventRules');

const MAX_ATTENDEE_FACES = 3;
const MAX_INVITES_PER_CALL = 500;
const GUESTLIST_TABS = ['invites', 'list', 'past'];

function isAdmin(profile) {
  return ['admin', 'super_admin'].includes(profile?.role);
}

/** Tier gates reuse the deal's requires_* flags, same as redeeming. */
function isEligible(event, profile) {
  if (!profile) return false;
  if (isAdmin(profile)) return true;
  if (event.requires_vip_tier) return membership.isVip(membership.effectiveTier(profile));
  if (event.requires_paid_tier) return membership.isMembershipActive(profile);
  return true;
}

/**
 * Adds what the app needs to draw an event for this viewer: going count, spots
 * left, my RSVP and invite, up to three faces of members going (signed-in viewers
 * only, and only members who allow it), and one event_state.
 */
async function enrichEvents(events, req) {
  const list = (events || []).filter(Boolean);
  const eventIds = list.filter((e) => e.is_event).map((e) => e.id);
  if (!eventIds.length) return list;

  const userId = req.user?.id || null;
  const [goingRes, mineRes, invitesRes] = await Promise.all([
    supabase
      .from('event_rsvps')
      .select('deal_id, user_id, updated_at')
      .in('deal_id', eventIds)
      .eq('status', 'going')
      .order('updated_at', { ascending: false }),
    userId
      ? supabase.from('event_rsvps').select('deal_id, status, checked_in_at').in('deal_id', eventIds).eq('user_id', userId)
      : Promise.resolve({ data: [] }),
    userId
      ? supabase.from('event_invites').select('deal_id, list_label, created_at').in('deal_id', eventIds).eq('user_id', userId)
      : Promise.resolve({ data: [] }),
  ]);
  if (goingRes.error) logger.warn('event going counts failed', { message: goingRes.error.message });

  const goingByEvent = new Map();
  for (const row of goingRes.data || []) {
    if (!goingByEvent.has(row.deal_id)) goingByEvent.set(row.deal_id, []);
    goingByEvent.get(row.deal_id).push(row.user_id);
  }
  const mine = new Map((mineRes.data || []).map((r) => [r.deal_id, r]));
  const invites = new Map((invitesRes.data || []).map((r) => [r.deal_id, r]));

  // Faces: a few candidates per event, then keep members who allow it.
  const faces = new Map();
  if (userId) {
    const candidates = new Set();
    for (const ids of goingByEvent.values()) {
      ids.filter((id) => id !== userId).slice(0, MAX_ATTENDEE_FACES * 3).forEach((id) => candidates.add(id));
    }
    if (candidates.size) {
      const { data: people } = await supabase
        .from('profiles')
        .select('id, full_name, avatar_url, show_on_guestlists')
        .in('id', [...candidates]);
      const byId = new Map((people || []).filter((p) => p.show_on_guestlists !== false).map((p) => [p.id, p]));
      for (const [eventId, ids] of goingByEvent) {
        faces.set(
          eventId,
          ids
            .filter((id) => id !== userId && byId.has(id))
            .slice(0, MAX_ATTENDEE_FACES)
            .map((id) => ({ first_name: rules.firstName(byId.get(id).full_name), avatar_url: byId.get(id).avatar_url || null }))
        );
      }
    }
  }

  const now = new Date();
  return list.map((event) => {
    if (!event.is_event) return event;
    const goingCount = goingByEvent.get(event.id)?.length || 0;
    const my = mine.get(event.id) || null;
    const invite = invites.get(event.id) || null;
    const eligible = isEligible(event, req.profile);
    return {
      ...event,
      going_count: goingCount,
      spots_left: rules.spotsLeft(event, goingCount),
      my_rsvp: my?.status || null,
      my_checked_in_at: my?.checked_in_at || null,
      my_invite: invite ? { list_label: invite.list_label, invited_at: invite.created_at } : null,
      attendees: faces.get(event.id) || [],
      eligible,
      event_state: rules.eventState({
        event,
        now,
        myRsvp: my?.status || null,
        invited: !!invite,
        eligible,
        goingCount,
        signedIn: !!userId,
      }),
    };
  });
}

/** GET /deals/events — events first (soonest first), then entertainment deals. */
async function listEvents(req, res) {
  const nowIso = new Date().toISOString();
  const query = applyScopeFilters(
    supabase
      .from('deals_with_business')
      .select('*')
      .eq('is_active', true)
      .eq('business_is_approved', true)
      .or('is_event.eq.true,deal_type.eq.entertainment')
      .gt('end_date', nowIso)
      .lte('created_at', await earlyCutoff(req))
      .order('created_at', { ascending: false })
      .limit(40),
    req.query
  );
  const { data, error } = await query;
  if (error) return res.status(400).json({ error: error.message });

  let rows = data || [];
  // Invitation-only events are listed only to invited members (and admins).
  const inviteOnly = rows.filter((e) => e.is_event && e.audience === 'invite_only').map((e) => e.id);
  if (inviteOnly.length && !isAdmin(req.profile)) {
    let invited = new Set();
    if (req.user) {
      const { data: inv } = await supabase
        .from('event_invites')
        .select('deal_id')
        .eq('user_id', req.user.id)
        .in('deal_id', inviteOnly);
      invited = new Set((inv || []).map((r) => r.deal_id));
    }
    rows = rows.filter((e) => !(e.is_event && e.audience === 'invite_only') || invited.has(e.id));
  }

  rows.sort((a, b) => {
    if (a.is_event !== b.is_event) return a.is_event ? -1 : 1;
    if (a.is_event) return new Date(a.starts_at) - new Date(b.starts_at);
    return new Date(b.created_at) - new Date(a.created_at);
  });

  res.json(await enrichEvents(rows.slice(0, 30), req));
}

/** POST /deals/:id/rsvp { status: going | maybe | declined } */
async function rsvp(req, res) {
  const status = String(req.body?.status || '');
  if (!rules.RSVP_STATUSES.includes(status)) {
    const e = rules.rsvpError('bad_status');
    return res.status(e.status).json(e.body);
  }

  const { data: event } = await supabase
    .from('deals_with_business')
    .select('*')
    .eq('id', req.params.id)
    .maybeSingle();
  if (!event || !event.business_is_approved || !event.is_event) {
    const e = rules.rsvpError('not_found');
    return res.status(e.status).json(e.body);
  }
  if (await inEarlyAccess(event, req)) return res.status(403).json(earlyAccessError(event, await waitHours(req)));

  if (status !== 'declined') {
    if (terms.clientOnCurrentAgreements(req) && !(await terms.memberTermsCurrent(req.user.id))) {
      return res.status(403).json({
        error: 'Accept the current Member and Platform Terms before you RSVP.',
        code: 'terms_required',
      });
    }
    if (!isEligible(event, req.profile)) {
      return res.status(403).json({
        error: event.requires_vip_tier ? 'This event is for VIP members.' : 'This event is for paid members.',
        code: 'not_eligible',
      });
    }
  }

  const { data: result, error } = await supabase.rpc('set_event_rsvp', {
    p_deal_id: event.id,
    p_user_id: req.user.id,
    p_status: status,
  });
  if (error) return res.status(400).json({ error: error.message });
  if (!result?.ok) {
    const e = rules.rsvpError(result?.code);
    return res.status(e.status).json({ ...e.body, going_count: result?.going_count ?? undefined });
  }

  const [enriched] = await enrichEvents([event], req);
  res.json({
    status: result.status,
    going_count: result.going_count,
    spots_left: rules.spotsLeft(event, result.going_count),
    event: enriched,
  });
}

/** GET /users/guestlist?tab=invites|list|past */
async function guestlist(req, res) {
  const tab = GUESTLIST_TABS.includes(req.query.tab) ? req.query.tab : 'invites';
  const userId = req.user.id;

  const [invRes, rsvpRes] = await Promise.all([
    supabase.from('event_invites').select('deal_id').eq('user_id', userId).order('created_at', { ascending: false }).limit(200),
    supabase.from('event_rsvps').select('deal_id, status').eq('user_id', userId).order('updated_at', { ascending: false }).limit(200),
  ]);
  if (invRes.error) return res.status(400).json({ error: invRes.error.message });
  if (rsvpRes.error) return res.status(400).json({ error: rsvpRes.error.message });

  const invited = new Set((invRes.data || []).map((r) => r.deal_id));
  const rsvps = new Map((rsvpRes.data || []).map((r) => [r.deal_id, r.status]));
  const ids = [...new Set([...invited, ...rsvps.keys()])];
  if (!ids.length) return res.json({ tab, events: [], counts: { invites: 0, list: 0, past: 0 } });

  const { data: events, error } = await supabase
    .from('deals_with_business')
    .select('*')
    .in('id', ids)
    .eq('is_event', true)
    .eq('business_is_approved', true);
  if (error) return res.status(400).json({ error: error.message });

  const rows = (events || []).map((event) => ({ event, rsvp: rsvps.get(event.id) || null, invited: invited.has(event.id) }));
  const now = new Date();
  const counts = Object.fromEntries(GUESTLIST_TABS.map((t) => [t, rules.guestlistTab(rows, t, now).length]));
  const selected = rules.guestlistTab(rows, tab, now).slice(0, 50).map((r) => r.event);

  res.json({ tab, events: await enrichEvents(selected, req), counts });
}

// ── Guest management (admins, and business owners for their own events) ────

async function loadManagedEvent(req, res) {
  const { data: event } = await supabase
    .from('deals_with_business')
    .select('*')
    .eq('id', req.params.id)
    .maybeSingle();
  if (!event) {
    res.status(404).json({ error: 'Event not found' });
    return null;
  }
  if (!isAdmin(req.profile) && event.business_owner_id !== req.user.id) {
    res.status(403).json({ error: 'You can only manage your own events.' });
    return null;
  }
  return event;
}

function csvCell(value) {
  const text = value == null ? '' : String(value);
  // Leading = + - @ would run as a formula in spreadsheet apps.
  const safe = /^[=+\-@]/.test(text) ? `'${text}` : text;
  return /[",\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

/** GET guests: RSVPs and invitations with names, for the door list. ?format=csv to export. */
async function guests(req, res) {
  const event = await loadManagedEvent(req, res);
  if (!event) return;
  // Businesses get names only; emails are for the BLN admins.
  const asAdmin = isAdmin(req.profile);

  const [rsvpRes, invRes] = await Promise.all([
    supabase
      .from('event_rsvps')
      .select('user_id, status, checked_in_at, updated_at, profiles!event_rsvps_user_id_fkey(full_name, email, membership_tier, membership_expires_at, avatar_url)')
      .eq('deal_id', event.id)
      .order('updated_at', { ascending: true }),
    supabase
      .from('event_invites')
      .select('user_id, list_label, created_at, profiles!event_invites_user_id_fkey(full_name, email, membership_tier, membership_expires_at, avatar_url)')
      .eq('deal_id', event.id),
  ]);
  if (rsvpRes.error) return res.status(400).json({ error: rsvpRes.error.message });
  if (invRes.error) return res.status(400).json({ error: invRes.error.message });

  const people = new Map();
  for (const inv of invRes.data || []) {
    people.set(inv.user_id, {
      user_id: inv.user_id,
      ...rules.guestContact(inv.profiles, { asAdmin }),
      tier: inv.profiles ? membership.effectiveTier(inv.profiles) : null,
      avatar_url: inv.profiles?.avatar_url || null,
      invited: true,
      list_label: inv.list_label,
      status: null,
      checked_in_at: null,
    });
  }
  for (const r of rsvpRes.data || []) {
    const base = people.get(r.user_id) || {
      user_id: r.user_id,
      ...rules.guestContact(r.profiles, { asAdmin }),
      tier: r.profiles ? membership.effectiveTier(r.profiles) : null,
      avatar_url: r.profiles?.avatar_url || null,
      invited: false,
      list_label: null,
    };
    people.set(r.user_id, { ...base, status: r.status, checked_in_at: r.checked_in_at, responded_at: r.updated_at });
  }

  const list = [...people.values()];
  const counts = {
    going: list.filter((p) => p.status === 'going').length,
    maybe: list.filter((p) => p.status === 'maybe').length,
    declined: list.filter((p) => p.status === 'declined').length,
    invited: list.filter((p) => p.invited).length,
    checked_in: list.filter((p) => p.checked_in_at).length,
  };

  if (req.query.format === 'csv') {
    const header = rules.guestCsvHeader({ asAdmin });
    const lines = [header.join(',')].concat(
      list.map((p) =>
        (asAdmin
          ? [p.name, p.email, p.tier, p.status || 'no reply', p.invited ? 'yes' : 'no', p.list_label, p.checked_in_at]
          : [p.name, p.tier, p.status || 'no reply', p.invited ? 'yes' : 'no', p.list_label, p.checked_in_at]
        )
          .map(csvCell)
          .join(',')
      )
    );
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="guests-${event.id}.csv"`);
    return res.send(lines.join('\n'));
  }

  res.json({
    event: { id: event.id, title: event.title, starts_at: event.starts_at, capacity: event.capacity, audience: event.audience },
    counts,
    guests: list,
  });
}

/** POST check-in { user_id, undo? } — only for members who RSVP'd going or maybe. */
async function checkIn(req, res) {
  const event = await loadManagedEvent(req, res);
  if (!event) return;
  const userId = req.body?.user_id;
  if (!userId) return res.status(400).json({ error: 'user_id required' });
  const undo = req.body?.undo === true;

  let query = supabase
    .from('event_rsvps')
    .update({
      checked_in_at: undo ? null : new Date().toISOString(),
      checked_in_by: undo ? null : req.user.id,
      updated_at: new Date().toISOString(),
    })
    .eq('deal_id', event.id)
    .eq('user_id', userId)
    .in('status', ['going', 'maybe']);
  // A second check-in keeps the first time instead of overwriting it (N-44).
  if (!undo) query = query.is('checked_in_at', null);
  const { data, error } = await query.select('user_id, status, checked_in_at').maybeSingle();
  if (error) return res.status(400).json({ error: error.message });
  if (data) return res.json(data);

  const { data: existing } = await supabase
    .from('event_rsvps')
    .select('user_id, status, checked_in_at')
    .eq('deal_id', event.id)
    .eq('user_id', userId)
    .in('status', ['going', 'maybe'])
    .maybeSingle();
  if (!existing) return res.status(404).json({ error: 'This member has not RSVP’d to this event.' });
  res.json({ ...existing, already_checked_in: !undo && !!existing.checked_in_at });
}

// ── Admin only ──────────────────────────────────────────────────────────────

/** PATCH /admin/deals/:id/event — set or change event fields on any deal. */
async function adminSetEvent(req, res) {
  const { data: current } = await supabase.from('deals').select('*').eq('id', req.params.id).maybeSingle();
  if (!current) return res.status(404).json({ error: 'Deal not found' });

  const { fields, endDate, error } = rules.normalizeEventFields(req.body || {}, { current });
  if (error) return res.status(400).json({ error });
  if (!Object.keys(fields).length) return res.status(400).json({ error: 'Nothing to change.' });
  const discountMsg = rules.discountError(current.discount_percentage, fields.is_event ?? current.is_event);
  if (discountMsg) return res.status(400).json({ error: `${discountMsg} Change the discount first.` });

  const updates = { ...fields, updated_at: new Date().toISOString() };
  if (endDate) updates.end_date = endDate;

  const { data, error: upErr } = await supabase.from('deals').update(updates).eq('id', current.id).select().single();
  if (upErr) return res.status(400).json({ error: upErr.message });

  const before = Object.fromEntries(Object.keys(updates).map((k) => [k, current[k]]));
  await logAdminAction(req, { action: 'deal.event_update', targetType: 'deal', targetId: current.id, before, after: updates });
  res.json(data);
}

/**
 * POST /admin/deals/:id/invites { user_ids?: uuid[], tier?: student|member|vip, list_label?, notify? }
 * Adds invitations (existing ones are kept) and notifies newly invited members.
 */
async function adminInvite(req, res) {
  const { data: event } = await supabase
    .from('deals_with_business')
    .select('id, title, is_event, business_name, starts_at, end_date')
    .eq('id', req.params.id)
    .maybeSingle();
  if (!event || !event.is_event) return res.status(404).json({ error: 'Event not found' });
  if (rules.hasEnded(event)) return res.status(400).json({ error: 'This event has already ended.' });

  const body = req.body || {};
  const listLabel = body.list_label ? String(body.list_label).trim().slice(0, 60) || null : null;
  let userIds = Array.isArray(body.user_ids) ? body.user_ids.filter((id) => typeof id === 'string') : [];

  if (body.tier) {
    if (!['student', 'member', 'vip'].includes(body.tier)) return res.status(400).json({ error: 'Tier must be student, member or vip.' });
    const { data: members, error } = await supabase
      .from('profiles')
      .select('id')
      .eq('membership_tier', body.tier)
      .eq('is_banned', false)
      .or(`membership_expires_at.is.null,membership_expires_at.gt."${new Date().toISOString()}"`)
      .limit(MAX_INVITES_PER_CALL + 1);
    if (error) return res.status(400).json({ error: error.message });
    userIds = userIds.concat((members || []).map((m) => m.id));
  }

  userIds = [...new Set(userIds)];
  if (!userIds.length) return res.status(400).json({ error: 'Choose members or a tier to invite.' });
  if (userIds.length > MAX_INVITES_PER_CALL) {
    return res.status(400).json({ error: `Invite at most ${MAX_INVITES_PER_CALL} members at a time.` });
  }

  const { data: existing } = await supabase.from('event_invites').select('user_id').eq('deal_id', event.id).in('user_id', userIds);
  const already = new Set((existing || []).map((r) => r.user_id));
  const fresh = userIds.filter((id) => !already.has(id));

  if (fresh.length) {
    const { error } = await supabase
      .from('event_invites')
      .upsert(
        fresh.map((user_id) => ({ deal_id: event.id, user_id, invited_by: req.user.id, list_label: listLabel })),
        { onConflict: 'deal_id,user_id', ignoreDuplicates: true }
      );
    if (error) return res.status(400).json({ error: error.message });
    // An invitation is a new question: clear an earlier "Can't" so it shows under
    // Invites instead of on no Guestlist tab at all (F-43). A declined RSVP holds no seat.
    const { error: clearErr } = await supabase
      .from('event_rsvps')
      .delete()
      .eq('deal_id', event.id)
      .eq('status', 'declined')
      .in('user_id', fresh);
    if (clearErr) logger.warn('Clearing declined RSVPs on invite failed', { dealId: event.id, message: clearErr.message });
  }

  let notified = 0;
  if (body.notify !== false && fresh.length) {
    const title = 'You’re invited';
    const text = `${event.title}${event.business_name ? ` at ${event.business_name}` : ''}. Open the app to RSVP.`;
    for (let i = 0; i < fresh.length; i += 20) {
      const chunk = fresh.slice(i, i + 20);
      const results = await Promise.allSettled(
        chunk.map((userId) =>
          notificationService.createNotification({
            userId,
            title,
            body: text,
            type: 'event',
            data: { kind: 'event_invite', deal_id: event.id },
          })
        )
      );
      notified += results.filter((r) => r.status === 'fulfilled').length;
    }
  }

  await logAdminAction(req, {
    action: 'event.invite',
    targetType: 'deal',
    targetId: event.id,
    after: { invited: fresh.length, already_invited: already.size, tier: body.tier || null, list_label: listLabel },
  });
  res.json({ invited: fresh.length, already_invited: already.size, notified });
}

/**
 * DELETE /admin/deals/:id/invites/:userId
 * On an invitation-only event the invitation is the ticket, so removing it also frees
 * the member's seat (Going/Maybe), unless they've already checked in (F-43).
 */
async function adminRemoveInvite(req, res) {
  const { error, count } = await supabase
    .from('event_invites')
    .delete({ count: 'exact' })
    .eq('deal_id', req.params.id)
    .eq('user_id', req.params.userId);
  if (error) return res.status(400).json({ error: error.message });

  let rsvpRemoved = 0;
  const { data: event } = await supabase.from('deals').select('id, audience').eq('id', req.params.id).maybeSingle();
  if (event?.audience === 'invite_only') {
    const { error: rsvpErr, count: n } = await supabase
      .from('event_rsvps')
      .delete({ count: 'exact' })
      .eq('deal_id', event.id)
      .eq('user_id', req.params.userId)
      .is('checked_in_at', null);
    if (rsvpErr) return res.status(400).json({ error: rsvpErr.message });
    rsvpRemoved = n || 0;
  }

  await logAdminAction(req, {
    action: 'event.uninvite',
    targetType: 'deal',
    targetId: req.params.id,
    after: { user_id: req.params.userId, rsvp_removed: rsvpRemoved },
  });
  res.json({ removed: count || 0, rsvp_removed: rsvpRemoved });
}

module.exports = {
  enrichEvents,
  listEvents,
  rsvp,
  guestlist,
  guests,
  checkIn,
  adminSetEvent,
  adminInvite,
  adminRemoveInvite,
};
