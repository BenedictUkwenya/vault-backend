const supabase = require('../config/supabase');
const { toEvidenceRef, signEvidenceFields } = require('../utils/evidenceStorage');
const logger = require('../config/logger');
const notificationService = require('../services/notificationService');
const qaService = require('../services/qaService');
const { logAdminAction } = require('../utils/adminAudit');

const FOUNDING_CAPACITY = 100;
const PUBLIC_COLUMNS =
  'id, display_name, profession, bio, city, state, country, phone, email, website, instagram_handle, ' +
  'years_experience, services, avatar_url, portfolio_urls, is_founding, founding_number, approved_at, created_at, ' +
  'category, is_featured, featured_order, rating_avg, rating_count, reply_count, median_reply_minutes';
const onboarding = require('../services/onboarding');
const terms = require('../utils/termsAcceptance');
const proRules = require('../services/proRules');

const STATUSES = ['pending', 'needs_information', 'approved', 'rejected', 'suspended'];

function safeSearchTerm(value) {
  return String(value || '')
    .replace(/[,()%*\\]/g, ' ')
    .trim()
    .slice(0, 60);
}

function cleanText(value, max) {
  const s = String(value ?? '').trim();
  return s ? s.slice(0, max) : null;
}

function cleanUrls(value, max) {
  if (!Array.isArray(value)) return [];
  return value
    .filter((u) => typeof u === 'string' && /^https:\/\//i.test(u.trim()))
    .map((u) => u.trim())
    .slice(0, max);
}

function cleanServices(value) {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.map((s) => String(s || '').trim().slice(0, 40)).filter(Boolean))].slice(0, 15);
}

/** Validates an application body; returns { row } or { error }. */
function buildApplication(body, strict) {
  const row = {
    display_name: cleanText(body.display_name, 80),
    profession: cleanText(body.profession, 60),
    bio: cleanText(body.bio, 1500),
    city: cleanText(body.city, 80),
    state: cleanText(body.state, 80),
    country: cleanText(body.country, 80) || 'United States',
    phone: cleanText(body.phone, 40),
    email: cleanText(body.email, 120),
    website: cleanText(body.website, 200),
    instagram_handle: cleanText(String(body.instagram_handle || '').replace(/^@/, ''), 60),
    years_experience:
      body.years_experience === undefined || body.years_experience === null || body.years_experience === ''
        ? null
        : Math.max(0, Math.min(80, parseInt(body.years_experience, 10) || 0)),
    services: cleanServices(body.services),
    avatar_url: cleanUrls([body.avatar_url], 1)[0] || null,
    portfolio_urls: cleanUrls(body.portfolio_urls, 12),
    proof_urls: cleanUrls(body.proof_urls, 6).map(toEvidenceRef),
    service_mode: ['online', 'in_person', 'both'].includes(body.service_mode) ? body.service_mode : null,
    service_area: cleanText(body.service_area, 120),
    payment_method: cleanText(body.payment_method, 160),
    reference_contact: cleanText(body.reference_contact, 240),
  };

  if (!row.display_name || row.display_name.length < 2) return { error: 'Add your name or brand name.' };
  if (!row.profession || row.profession.length < 2) return { error: 'Tell us your profession.' };
  if (!row.bio || row.bio.length < 30) return { error: 'Your bio should be at least 30 characters.' };
  if (!row.city) return { error: 'Add the city you work in.' };
  if (!row.services.length) return { error: 'List at least one service you offer.' };
  if (body.accepted_terms !== true) return { error: 'Please accept the BL Pro Service Addendum.' };
  const hasEvidence =
    row.portfolio_urls.length >= 1 || row.proof_urls.length >= 1 || (row.reference_contact || '').length >= 5;
  if (strict) {
    if (!row.phone) return { error: 'Add a phone number.' };
    if (!row.email) return { error: 'Add an email.' };
    if (!row.service_mode) return { error: 'Say whether you work online, in person, or both.' };
    if (!row.service_area) return { error: 'Add the area you serve.' };
    if (!row.payment_method) return { error: 'Say how customers pay you directly.' };
    if (!hasEvidence) {
      return { error: 'Add one example: a photo or video of your work, a qualification, or a reference we can check.' };
    }
  } else {
    if (!row.phone && !row.email) return { error: 'Add a phone number or email so members can reach you.' };
    if (row.portfolio_urls.length < 3) return { error: 'Upload at least 3 photos or videos of your work.' };
    if (!row.proof_urls.length) return { error: 'Upload proof of your services (license, certificate or business registration).' };
  }
  return { row };
}

async function list(req, res) {
  const limit = Math.min(50, Math.max(1, parseInt(req.query.limit, 10) || 30));
  let query = supabase
    .from('bl_pros')
    .select(PUBLIC_COLUMNS)
    .eq('status', 'approved')
    .limit(limit);

  const q = safeSearchTerm(req.query.search);
  if (q) query = query.or(`display_name.ilike.%${q}%,profession.ilike.%${q}%`);
  const profession = safeSearchTerm(req.query.profession);
  if (profession) query = query.ilike('profession', `%${profession}%`);
  const city = safeSearchTerm(req.query.city);
  if (city) query = query.ilike('city', `%${city}%`);
  // Category chips fall back to profession for pros without a category yet.
  const category = safeSearchTerm(req.query.category);
  if (category) query = query.or(`category.ilike.${category},and(category.is.null,profession.ilike.%${category}%)`);
  if (req.query.featured === 'true') {
    query = query.eq('is_featured', true).order('featured_order', { ascending: true, nullsFirst: false });
  }
  query = query
    .order('is_founding', { ascending: false })
    .order('founding_number', { ascending: true, nullsFirst: false })
    .order('approved_at', { ascending: false });

  const { data, error } = await query;
  if (error) return res.status(400).json({ error: error.message });
  // Contact details are for signed-in members on a profile, not for bulk listing.
  res.json({ pros: (data || []).map(({ phone, email, ...rest }) => proRules.toPublicPro(rest)) });
}

async function foundingWall(req, res) {
  const [{ data, error }, { count }] = await Promise.all([
    supabase
      .from('bl_pros')
      .select('id, display_name, profession, avatar_url, city, state, founding_number')
      .eq('status', 'approved')
      .eq('is_founding', true)
      .order('founding_number', { ascending: true })
      .limit(FOUNDING_CAPACITY),
    supabase
      .from('bl_pros')
      .select('id', { count: 'exact', head: true })
      .eq('status', 'approved')
      .eq('is_founding', true),
  ]);
  if (error) return res.status(400).json({ error: error.message });
  res.json({
    title: 'BL Pro Founding Wall',
    subtitle: 'The first 100 verified professionals — permanent recognition for the pros who launched BL Pro.',
    pros: data || [],
    total: count || 0,
    capacity: FOUNDING_CAPACITY,
  });
}

async function getMy(req, res) {
  const { data, error } = await supabase.from('bl_pros').select('*').eq('user_id', req.user.id).maybeSingle();
  if (error) return res.status(400).json({ error: error.message });
  if (data) await signEvidenceFields(data);
  res.json({ pro: data || null });
}

async function getById(req, res) {
  let { data, error } = await supabase
    .from('bl_pros')
    .select(`${PUBLIC_COLUMNS}, status, user_id, credential_expires_at`)
    .eq('id', req.params.id)
    .maybeSingle();
  if (error && /credential_expires_at/.test(error.message || '')) {
    ({ data, error } = await supabase
      .from('bl_pros')
      .select(`${PUBLIC_COLUMNS}, status, user_id`)
      .eq('id', req.params.id)
      .maybeSingle());
  }
  if (error) return res.status(400).json({ error: error.message });
  const isOwner = data && req.user?.id === data.user_id;
  if (!data || (data.status !== 'approved' && !isOwner)) return res.status(404).json({ error: 'BL Pro not found' });
  const { user_id: _userId, ...pro } = data;
  pro.badges = await onboarding.publicBadges('pro', data.id);
  if (pro.credential_expires_at && new Date(pro.credential_expires_at).getTime() < Date.now() && pro.status === 'approved') {
    return res.status(404).json({ error: 'BL Pro not found' });
  }
  const viewer = req.user && !isOwner ? await require('./proConnectController').viewerContext(data.id, req.user.id) : null;
  if (!proRules.canSeeDirectContact({ isOwner, connectionState: viewer?.connection_state })) {
    delete pro.phone;
    delete pro.email;
  }
  const result = proRules.toPublicPro(pro);
  if (viewer) Object.assign(result, viewer);
  res.json(result);
}

async function apply(req, res) {
  const { row, error: invalid } = buildApplication(req.body || {}, terms.clientOnCurrentAgreements(req));
  if (invalid) return res.status(400).json({ error: invalid });

  let identity = null;
  if (terms.clientOnCurrentAgreements(req)) {
    if (req.body.accepted_provider_terms !== true) {
      return res.status(400).json({ error: 'Please accept the Business and Provider Agreement.' });
    }
    identity = terms.providerIdentity(req.body || {});
    if (identity.error) return res.status(400).json({ error: identity.error });
  }

  const { data: existing } = await supabase
    .from('bl_pros')
    .select('id, status')
    .eq('user_id', req.user.id)
    .maybeSingle();

  const now = new Date().toISOString();
  const payload = {
    ...row,
    status: 'pending',
    rejection_reason: null,
    terms_accepted_at: now,
    info_request: null,
    updated_at: now,
    ...(identity
      ? {
          ...terms.termsAcceptanceFields(terms.TERMS_VERSION),
          legal_name: identity.legal_name,
          entity_type: identity.entity_type,
          signer_name: identity.signer_name,
          signer_title: identity.signer_title,
        }
      : {}),
  };

  if (existing && existing.status === 'approved') {
    return res.status(409).json({ error: 'You are already a verified BL Pro.' });
  }

  const { data, error } = existing
    ? await terms.writeStripping(
        (next) => supabase.from('bl_pros').update(next).eq('id', existing.id).select().single(),
        payload
      )
    : await terms.writeStripping(
        (next) => supabase.from('bl_pros').insert({ ...next, user_id: req.user.id }).select().single(),
        payload
      );

  if (error) {
    logger.error('BL Pro application failed', { userId: req.user.id, error: error.message });
    return res.status(400).json({ error: error.message });
  }
  if (identity) {
    await terms.recordAcceptance(req.user.id, {
      agreementId: 'business',
      checkboxText: terms.CHECKBOX.business,
      signerName: identity.signer_name,
      providerLegalName: identity.legal_name,
      entityType: identity.entity_type,
      signerTitle: identity.signer_title,
    });
    await terms.recordAcceptance(req.user.id, {
      agreementId: 'pro',
      checkboxText: terms.CHECKBOX.pro,
      signerName: identity.signer_name,
      providerLegalName: identity.legal_name,
      entityType: identity.entity_type,
      signerTitle: identity.signer_title,
    });
  }
  await notifyAdminsOfApplication(data, !!existing);
  res.status(existing ? 200 : 201).json({ pro: data, resubmitted: !!existing });
}

async function notifyAdminsOfApplication(pro, resubmitted) {
  try {
    const { data: admins } = await supabase
      .from('profiles')
      .select('id')
      .in('role', ['admin', 'super_admin']);
    if (!admins?.length) return;
    const place = [pro.city, pro.state].filter(Boolean).join(', ');
    await notificationService.createNotifications(
      admins.map((a) => ({
        userId: a.id,
        title: resubmitted ? 'BL Pro application resubmitted' : 'New BL Pro application',
        body: `${pro.display_name} (${pro.profession}${place ? ` · ${place}` : ''}) is waiting for verification.`,
        type: 'system',
        data: { kind: 'pro_application', pro_id: pro.id },
      }))
    );
  } catch (err) {
    logger.warn('BL Pro admin notification failed', { proId: pro?.id, message: err.message });
  }
}

async function adminList(req, res) {
  const status = STATUSES.includes(req.query.status) ? req.query.status : 'pending';
  const { data, error } = await supabase
    .from('bl_pros')
    .select('*, owner:user_id(full_name, email)')
    .eq('status', status)
    .order('created_at', { ascending: status === 'pending' })
    .limit(100);
  if (error) return res.status(400).json({ error: error.message });

  const counts = await Promise.all(
    STATUSES.map((s) =>
      supabase
        .from('bl_pros')
        .select('id', { count: 'exact', head: true })
        .eq('status', s)
        .then((r) => r.count || 0)
    )
  );
  await signEvidenceFields(data || []);
  res.json({ pros: data || [], counts: Object.fromEntries(STATUSES.map((s, i) => [s, counts[i]])) });
}

async function nextFoundingNumber() {
  const { data } = await supabase.from('bl_pros').select('founding_number').not('founding_number', 'is', null);
  const used = new Set((data || []).map((r) => r.founding_number));
  for (let n = 1; n <= FOUNDING_CAPACITY; n += 1) {
    if (!used.has(n)) return n;
  }
  return null;
}

async function adminApprove(req, res) {
  const checklist = qaService.normalizeChecklist('pro', req.body?.checklist);
  if (!qaService.isComplete('pro', checklist)) {
    return res.status(400).json({ error: 'Complete every quality-assurance check before approving.' });
  }

  const { data: existing } = await supabase
    .from('bl_pros')
    .select('id, user_id, display_name, status, is_founding')
    .eq('id', req.params.id)
    .maybeSingle();
  if (!existing) return res.status(404).json({ error: 'BL Pro not found' });

  const { data: professionRow } = await supabase.from('bl_pros').select('profession').eq('id', existing.id).maybeSingle();
  const blocked = await onboarding.categoryBlock({
    appliesTo: 'pro',
    categoryName: professionRow?.profession,
    entityType: 'pro',
    entityId: existing.id,
  });
  if (blocked) return res.status(400).json({ error: blocked });

  const now = new Date().toISOString();
  const patch = {
    status: 'approved',
    rejection_reason: null,
    approved_at: now,
    reviewed_at: now,
    reviewed_by: req.user.id,
    updated_at: now,
  };
  // The Founding badge is earned by subscribing to the BL Pro plan (foundingService).

  let { data, error } = await supabase.from('bl_pros').update(patch).eq('id', existing.id).select().single();
  if (error && error.code === '23505' && patch.founding_number) {
    // Lost a race for the number; approve without founding status rather than failing.
    delete patch.is_founding;
    delete patch.founding_number;
    ({ data, error } = await supabase.from('bl_pros').update(patch).eq('id', existing.id).select().single());
  }
  if (error) return res.status(400).json({ error: error.message });

  await qaService.recordReview({
    entityType: 'pro',
    entityId: existing.id,
    reviewerId: req.user.id,
    checklist,
    outcome: 'approved',
    notes: req.body?.notes,
  });
  await notificationService
    .createNotification({
      userId: existing.user_id,
      title: "You're an approved BL Pro 🎉",
      body: data.is_founding
        ? `Welcome, Founding BL Pro #${data.founding_number}. Your profile is now live for members.`
        : 'Your BL Pro profile is now live. Subscribe to the BL Pro plan to claim a Founding BL Pro badge while places last.',
      type: 'system',
      data: { kind: 'pro_approved', pro_id: existing.id },
    })
    .catch(() => null);
  await logAdminAction(req, {
    action: 'pro.approve',
    targetType: 'pro',
    targetId: existing.id,
    before: { status: existing.status },
    after: { status: 'approved', founding_number: data.founding_number },
  });
  res.json(data);
}

async function adminReject(req, res) {
  const reason = String(req.body?.reason || '').trim().slice(0, 500) || 'Does not meet BL Pro requirements yet';
  const { data: existing } = await supabase
    .from('bl_pros')
    .select('id, user_id, status')
    .eq('id', req.params.id)
    .maybeSingle();
  if (!existing) return res.status(404).json({ error: 'BL Pro not found' });

  const nextStatus = existing.status === 'approved' ? 'suspended' : 'rejected';
  const now = new Date().toISOString();
  const { data, error } = await supabase
    .from('bl_pros')
    .update({
      status: nextStatus,
      rejection_reason: reason,
      reviewed_at: now,
      reviewed_by: req.user.id,
      updated_at: now,
    })
    .eq('id', existing.id)
    .select()
    .single();
  if (error) return res.status(400).json({ error: error.message });

  await qaService.recordReview({
    entityType: 'pro',
    entityId: existing.id,
    reviewerId: req.user.id,
    checklist: qaService.normalizeChecklist('pro', req.body?.checklist),
    outcome: 'rejected',
    notes: reason,
  });
  await notificationService
    .createNotification({
      userId: existing.user_id,
      title: nextStatus === 'suspended' ? 'Your BL Pro profile was paused' : 'Update on your BL Pro application',
      body: `Reason: ${reason}. Update your application from the BL Pro tab and resubmit.`,
      type: 'system',
      data: { kind: `pro_${nextStatus}`, pro_id: existing.id },
    })
    .catch(() => null);
  await logAdminAction(req, {
    action: `pro.${nextStatus === 'suspended' ? 'suspend' : 'reject'}`,
    targetType: 'pro',
    targetId: existing.id,
    before: { status: existing.status },
    after: { status: nextStatus, reason },
  });
  res.json(data);
}

async function adminQaReviews(req, res) {
  const entityType = req.query.entity_type === 'pro' ? 'pro' : 'business';
  const reviews = req.query.entity_id ? await qaService.listReviews(entityType, req.query.entity_id) : [];
  res.json({ checklist: qaService.CHECKLISTS[entityType], reviews });
}

async function membersFoundingWall(req, res) {
  const { data, error, count } = await supabase
    .from('profiles')
    .select('id, full_name, avatar_url, city, created_at', { count: 'exact' })
    .not('role', 'in', '(admin,super_admin)')
    .or('is_banned.is.null,is_banned.eq.false')
    .order('created_at', { ascending: true })
    .limit(FOUNDING_CAPACITY);
  if (error) return res.status(400).json({ error: error.message });

  const members = (data || []).map((p, i) => {
    const parts = String(p.full_name || 'Member').trim().split(/\s+/);
    const name = parts.length > 1 ? `${parts[0]} ${parts[parts.length - 1][0]}.` : parts[0];
    return { id: p.id, name, avatar_url: p.avatar_url, city: p.city, founding_number: i + 1, joined_at: p.created_at };
  });
  res.json({
    title: 'Founding Members',
    subtitle: 'The first 100 members to join Black Limitless — the people who believed first.',
    members,
    total: Math.min(count || members.length, FOUNDING_CAPACITY),
    capacity: FOUNDING_CAPACITY,
  });
}

async function adminNeedsInfo(req, res) {
  const reason = String(req.body.reason || '').trim().slice(0, 500);
  if (reason.length < 5) return res.status(400).json({ error: 'Tell them what to add or correct.' });
  const now = new Date().toISOString();
  const { data, error } = await supabase
    .from('bl_pros')
    .update({ status: 'needs_information', info_request: reason, updated_at: now, reviewed_at: now, reviewed_by: req.user.id })
    .eq('id', req.params.id)
    .select('id, user_id, display_name')
    .maybeSingle();
  if (error) return res.status(400).json({ error: error.message });
  if (!data) return res.status(404).json({ error: 'BL Pro not found' });
  if (data.user_id) {
    await notificationService.createNotification({
      userId: data.user_id,
      title: 'BL Pro application needs information',
      body: reason,
      type: 'system',
      data: { kind: 'pro_application' },
    }).catch(() => null);
  }
  await qaService.recordReview({
    entityType: 'pro',
    entityId: data.id,
    reviewerId: req.user.id,
    outcome: 'note',
    notes: reason,
  });
  res.json(data);
}

async function requestVerification(req, res) {
  const checkType = String(req.body.check_type || '');
  const allowed = req.body.entity_type === 'business'
    ? ['ownership', 'credential', 'portfolio']
    : ['identity', 'credential', 'portfolio'];
  if (!allowed.includes(checkType)) return res.status(400).json({ error: 'That check is not available for this application.' });

  let entityId = null;
  const entityType = req.body.entity_type === 'business' ? 'business' : 'pro';
  if (entityType === 'pro') {
    const { data } = await supabase.from('bl_pros').select('id, status').eq('user_id', req.user.id).maybeSingle();
    if (!data || data.status !== 'approved') return res.status(400).json({ error: 'Optional checks open after basic approval.' });
    entityId = data.id;
  } else {
    const { data } = await supabase.from('businesses').select('id, is_approved').eq('owner_id', req.user.id).limit(1).maybeSingle();
    if (!data || !data.is_approved) return res.status(400).json({ error: 'Optional checks open after basic approval.' });
    entityId = data.id;
  }

  // A completed or in-progress check must not be reset by a repeat request.
  const { data: current } = await supabase
    .from('verification_checks')
    .select('status, expires_at')
    .eq('entity_type', entityType)
    .eq('entity_id', entityId)
    .eq('check_type', checkType)
    .maybeSingle();
  if (current) {
    const lapsed = current.expires_at && new Date(current.expires_at).getTime() < Date.now();
    if (current.status === 'pending') return res.status(409).json({ error: 'This check is already pending review.' });
    if (current.status === 'needs_information') {
      return res.status(409).json({ error: 'A reviewer asked for more information on this check. Reply to that request first.' });
    }
    if (current.status === 'completed' && !lapsed) return res.status(409).json({ error: 'This check is already completed.' });
  }

  const now = new Date().toISOString();
  const { data, error } = await supabase
    .from('verification_checks')
    .upsert(
      {
        entity_type: entityType,
        entity_id: entityId,
        check_type: checkType,
        status: 'pending',
        reviewer_id: null,
        reviewed_at: null,
        result_note: null,
        source: null,
        expires_at: null,
      },
      { onConflict: 'entity_type,entity_id,check_type' }
    )
    .select()
    .single();
  if (error) return res.status(400).json({ error: error.message });
  res.json({
    check: data,
    message: 'Request received. Uploading an ID does not award a badge. A reviewer records the result after the check.',
    requested_at: now,
  });
}

async function myVerifications(req, res) {
  const entityType = req.query.entity_type === 'business' ? 'business' : 'pro';
  let entityId = null;
  if (entityType === 'pro') {
    const { data } = await supabase.from('bl_pros').select('id').eq('user_id', req.user.id).maybeSingle();
    entityId = data?.id;
  } else {
    const { data } = await supabase.from('businesses').select('id').eq('owner_id', req.user.id).limit(1).maybeSingle();
    entityId = data?.id;
  }
  if (!entityId) return res.json({ verifications: [] });
  const { data, error } = await supabase
    .from('verification_checks')
    .select('id, entity_type, check_type, status, result_note, reviewed_at, expires_at, created_at')
    .eq('entity_type', entityType)
    .eq('entity_id', entityId);
  if (error) return res.status(400).json({ error: error.message });
  const now = Date.now();
  const verifications = (data || []).map((row) => ({
    ...row,
    // Lapsed checks read as expired even before an admin touches them.
    status: row.status === 'completed' && row.expires_at && new Date(row.expires_at).getTime() < now ? 'expired' : row.status,
  }));
  res.json({ verifications });
}

async function adminListVerifications(req, res) {
  const status = String(req.query.status || 'pending');
  const allowed = ['pending', 'needs_information', 'completed', 'unsuccessful', 'expired'];
  if (!allowed.includes(status)) return res.status(400).json({ error: 'Unknown status.' });

  const nowIso = new Date().toISOString();
  let query = supabase
    .from('verification_checks')
    .select('id, entity_type, entity_id, check_type, status, source, result_note, reviewed_at, expires_at, created_at')
    .order('created_at', { ascending: false })
    .limit(100);
  // "Expired" also covers completed checks whose date has passed.
  if (status === 'expired') {
    query = query.or(`status.eq.expired,and(status.eq.completed,expires_at.lt.${nowIso})`);
  } else if (status === 'completed') {
    query = query.eq('status', 'completed').or(`expires_at.is.null,expires_at.gte.${nowIso}`);
  } else {
    query = query.eq('status', status);
  }
  const { data, error } = await query;
  if (error) return res.status(400).json({ error: error.message });

  const rows = data || [];
  const names = {};
  const proIds = rows.filter((r) => r.entity_type === 'pro').map((r) => r.entity_id);
  const bizIds = rows.filter((r) => r.entity_type === 'business').map((r) => r.entity_id);
  if (proIds.length) {
    const { data: pros } = await supabase.from('bl_pros').select('id, display_name').in('id', proIds);
    (pros || []).forEach((p) => { names[p.id] = p.display_name; });
  }
  if (bizIds.length) {
    const { data: biz } = await supabase.from('businesses').select('id, name').in('id', bizIds);
    (biz || []).forEach((b) => { names[b.id] = b.name; });
  }
  res.json({
    verifications: rows.map((r) => ({
      ...r,
      subject_name: names[r.entity_id] || null,
      requested_at: r.created_at,
    })),
  });
}

async function adminUpdateVerification(req, res) {
  const status = String(req.body.status || '');
  if (!['completed', 'unsuccessful', 'needs_information', 'expired'].includes(status)) {
    return res.status(400).json({ error: 'Unknown verification result.' });
  }
  const resultNote = String(req.body.result_note || '').trim().slice(0, 500);
  if (status === 'completed' && resultNote.length < 5) {
    return res.status(400).json({ error: 'Describe what was checked and when. That note is what the badge shows.' });
  }
  const now = new Date().toISOString();
  const patch = {
    status,
    reviewer_id: req.user.id,
    reviewed_at: now,
    source: String(req.body.source || '').trim().slice(0, 160) || null,
    result_note: resultNote || null,
    expires_at: req.body.expires_at || null,
  };
  const { data, error } = await supabase
    .from('verification_checks')
    .update(patch)
    .eq('id', req.params.id)
    .select()
    .maybeSingle();
  if (error) return res.status(400).json({ error: error.message });
  if (!data) return res.status(404).json({ error: 'Verification check not found' });
  if (data.check_type === 'credential' && data.expires_at) {
    const table = data.entity_type === 'business' ? 'businesses' : 'bl_pros';
    await supabase.from(table).update({ credential_expires_at: data.expires_at }).eq('id', data.entity_id);
  }
  res.json(data);
}

module.exports = {
  list,
  foundingWall,
  getMy,
  getById,
  apply,
  adminList,
  adminApprove,
  adminReject,
  adminNeedsInfo,
  requestVerification,
  myVerifications,
  adminListVerifications,
  adminUpdateVerification,
  adminQaReviews,
  membersFoundingWall,
};
