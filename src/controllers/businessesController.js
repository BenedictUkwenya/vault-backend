const supabase = require('../config/supabase');
const { toEvidenceRef, signEvidenceFields } = require('../utils/evidenceStorage');
const logger = require('../config/logger');
const { ensureBusinessRole } = require('../utils/ensureBusinessRole');
const membership = require('../services/membershipService');
const notificationService = require('../services/notificationService');
const { timezoneForCountry } = require('../utils/timezone');
const terms = require('../utils/termsAcceptance');
const onboarding = require('../services/onboarding');
const { termsAcceptanceFields, writeWithTermsFallback } = terms;

/** Votes are keyed to the UTC month, matching the business_votes.vote_month unique index. */
function monthStartUtc() {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();
}

async function listCategories(req, res) {
  const { data, error } = await supabase
    .from('categories')
    .select('id, name, icon, color')
    .order('sort_order');
  if (error) return res.status(400).json({ error: error.message });
  res.json(data);
}

async function scanMember(req, res) {
  const { user_id } = req.body;
  if (!user_id) return res.status(400).json({ error: 'user_id required' });

  const { data: profile, error } = await supabase
    .from('profiles')
    .select('id, full_name, membership_tier, membership_expires_at, referral_code, avatar_url')
    .eq('id', user_id)
    .single();

  if (error || !profile) return res.status(404).json({ error: 'Member not found' });

  const isValid =
    membership.isMembershipActive(profile) || profile.membership_tier === 'free';

  const { data: business } = await supabase
    .from('businesses')
    .select('name, is_approved')
    .eq('owner_id', req.user.id)
    .limit(1)
    .maybeSingle();
  if (!business?.is_approved) {
    return res.status(403).json({ error: 'Only approved businesses can scan member cards' });
  }

  const businessName = business.name;

  // Notify the scanned member their card was checked
  try {
    await notificationService.createNotification({
      userId: profile.id,
      title: 'Membership Card Scanned',
      body: `Your Black Limitless membership card was scanned at ${businessName}.`,
      type: 'system',
      data: { scanned_by_business: businessName },
    });
  } catch (_) {}

  res.json({
    id: profile.id,
    full_name: profile.full_name,
    membership_tier: membership.normalizeTier(profile.membership_tier),
    membership_expires_at: profile.membership_expires_at,
    avatar_url: profile.avatar_url,
    is_valid: isValid,
    is_paid: membership.isMembershipActive(profile),
  });
}

// Internal review/billing fields never go to the public.
const PRIVATE_FIELDS = ['owner_id', 'reviewed_by', 'reviewed_at', 'rejection_reason', 'subscription_status', 'subscription_expires_at', 'terms_accepted_at', 'terms_version', 'evidence_urls', 'evidence_note', 'legal_name', 'entity_type', 'signer_name', 'signer_title', 'payment_method', 'info_request'];
function publicBusiness(b) {
  if (!b) return b;
  const out = { ...b };
  for (const k of PRIVATE_FIELDS) delete out[k];
  return out;
}

async function list(req, res) {
  const { category_id, city, search } = req.query;
  const page = Math.max(1, parseInt(req.query.page, 10) || 1);
  const limit = Math.min(50, Math.max(1, parseInt(req.query.limit, 10) || 20));
  const offset = (page - 1) * limit;

  let query = supabase
    .from('businesses_with_stats')
    .select('*', { count: 'exact' })
    .eq('is_approved', true)
    .range(offset, offset + Number(limit) - 1);

  if (category_id) query = query.eq('category_id', category_id);
  if (city) query = query.ilike('city', `%${city}%`);
  if (search) query = query.ilike('name', `%${search}%`);

  const { data, error, count } = await query;
  if (error) return res.status(400).json({ error: error.message });

  res.json({ businesses: (data || []).map(publicBusiness), total: count, page, limit });
}

async function trending(req, res) {
  const { city } = req.query;
  let query = supabase
    .from('businesses_with_stats')
    .select('*')
    .eq('is_approved', true)
    .order('is_featured', { ascending: false })
    .order('view_count', { ascending: false })
    .limit(10);
  if (city) query = query.ilike('city', `%${String(city).trim()}%`);
  const { data, error } = await query;

  if (error) return res.status(400).json({ error: error.message });
  res.json((data || []).map(publicBusiness));
}

async function getById(req, res) {
  const { id } = req.params;
  const { data, error } = await supabase
    .from('businesses_with_stats')
    .select('*')
    .eq('id', id)
    .single();

  if (error || !data) return res.status(404).json({ error: 'Business not found' });

  const isOwnerOrAdmin =
    (req.user?.id && req.user.id === data.owner_id) ||
    ['admin', 'super_admin'].includes(req.profile?.role);
  if (!data.is_approved && !isOwnerOrAdmin) {
    return res.status(404).json({ error: 'Business not found' });
  }

  data.badges = await onboarding.publicBadges('business', data.id);
  if (data.credential_expires_at && new Date(data.credential_expires_at).getTime() < Date.now() && !isOwnerOrAdmin) {
    return res.status(404).json({ error: 'Business not found' });
  }
  if (isOwnerOrAdmin) await signEvidenceFields(data);
  res.json(isOwnerOrAdmin ? data : publicBusiness(data));
}

async function recordView(req, res) {
  const { id } = req.params;
  const { data: exists, error: findError } = await supabase
    .from('businesses')
    .select('id')
    .eq('id', id)
    .maybeSingle();

  if (findError || !exists) return res.status(404).json({ error: 'Business not found' });

  const { data: views, error } = await supabase.rpc('increment_business_views', {
    p_business_id: id,
  });

  if (error) {
    // Fallback for DBs still using old param name `business_id`
    const retry = await supabase.rpc('increment_business_views', { business_id: id });
    if (retry.error) return res.status(400).json({ error: retry.error.message });
    return res.json({ views: retry.data ?? null });
  }

  res.json({ views: views ?? null });
}

async function rateBusiness(req, res) {
  const { id } = req.params;
  const rating = Number(req.body?.rating);
  if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
    return res.status(400).json({ error: 'Rating must be an integer from 1 to 5' });
  }

  const { data: existing } = await supabase
    .from('business_ratings')
    .select('id')
    .eq('business_id', id)
    .eq('user_id', req.user.id)
    .maybeSingle();

  let error;
  if (existing?.id) {
    ({ error } = await supabase
      .from('business_ratings')
      .update({ rating, updated_at: new Date().toISOString() })
      .eq('id', existing.id));
  } else {
    ({ error } = await supabase.from('business_ratings').insert({
      business_id: id,
      user_id: req.user.id,
      rating,
    }));
  }

  if (error) return res.status(400).json({ error: error.message });

  await supabase.rpc('refresh_business_rating_avg', { p_business_id: id });

  const { data: business } = await supabase
    .from('businesses_with_stats')
    .select('id, rating_avg, total_views, name')
    .eq('id', id)
    .single();

  const { data: mine } = await supabase
    .from('business_ratings')
    .select('rating')
    .eq('business_id', id)
    .eq('user_id', req.user.id)
    .maybeSingle();

  res.json({
    rating_avg: business?.rating_avg ?? 0,
    my_rating: mine?.rating ?? rating,
  });
}

async function myBusinessRating(req, res) {
  const { id } = req.params;
  const { data } = await supabase
    .from('business_ratings')
    .select('rating')
    .eq('business_id', id)
    .eq('user_id', req.user.id)
    .maybeSingle();

  res.json({ my_rating: data?.rating ?? null });
}

/** Retries without category_other on databases that haven't applied migration 039. */
async function writeWithCategoryOtherFallback(write, row) {
  const result = await write(row);
  const missing =
    result.error && 'category_other' in row && /category_other/.test(result.error.message || '');
  if (!missing) return result;
  logger.warn('category_other column missing — apply migration 039');
  const { category_other: _other, ...rest } = row;
  return write(rest);
}

async function register(req, res) {
  if (req.body.accepted_terms !== true) {
    return res.status(400).json({ error: 'Please accept the Business and Provider Agreement' });
  }

  const identity = terms.clientOnCurrentAgreements(req) ? terms.providerIdentity(req.body || {}) : null;
  if (identity?.error) return res.status(400).json({ error: identity.error });

  const existing = await supabase
    .from('businesses')
    .select('id')
    .eq('owner_id', req.user.id)
    .limit(1)
    .maybeSingle();

  if (existing.data) {
    return res.status(409).json({ error: 'You already have a registered business' });
  }

  const {
    name,
    category_id,
    city,
    address,
    state,
    zip,
    country,
    phone,
    email,
    website,
    description,
    latitude,
    longitude,
    instagram_handle,
    facebook_handle,
    tiktok_handle,
    twitter_handle,
    category_other,
  } = req.body;

  const serviceMode = ['online', 'in_person', 'both'].includes(req.body.service_mode) ? req.body.service_mode : null;
  const paymentMethod = String(req.body.payment_method || '').trim().slice(0, 160);
  const serviceArea = String(req.body.service_area || '').trim().slice(0, 120);
  const evidenceNote = String(req.body.evidence_note || '').trim().slice(0, 500);
  const evidenceUrls = Array.isArray(req.body.evidence_urls)
    ? req.body.evidence_urls
        .filter((u) => typeof u === 'string' && /^https:\/\//i.test(u.trim()))
        .map((u) => toEvidenceRef(u.trim()).slice(0, 600))
        .slice(0, 6)
    : [];
  if (terms.clientOnCurrentAgreements(req)) {
    if (!phone) return res.status(400).json({ error: 'Add a phone number.' });
    if (!serviceMode) return res.status(400).json({ error: 'Say whether you operate online, in person, or both.' });
    if (!serviceArea) return res.status(400).json({ error: 'Add the area you serve.' });
    if (!paymentMethod) return res.status(400).json({ error: 'Say how customers pay you directly.' });
    const hasEvidence = Boolean(
      String(website || '').trim() ||
        String(instagram_handle || '').trim() ||
        String(facebook_handle || '').trim() ||
        String(tiktok_handle || '').trim() ||
        evidenceNote.length >= 5 ||
        evidenceUrls.length > 0
    );
    if (!hasEvidence) {
      return res.status(400).json({
        error: 'Add one source that shows the business operates: a social page, website, market, or a short note with photos of your setup.',
      });
    }
  }

  const { data, error } = await writeWithTermsFallback(
    (row) =>
      writeWithCategoryOtherFallback((r) => supabase.from('businesses').insert(r).select().single(), row),
    {
      owner_id: req.user.id,
      name,
      category_id,
      ...(category_other ? { category_other: String(category_other).trim().slice(0, 60) } : {}),
      city,
      address,
      state: state || null,
      zip: zip || null,
      country: country || 'United States',
      phone: phone || null,
      email: email || null,
      website: website || null,
      description: description || null,
      instagram_handle: instagram_handle || null,
      facebook_handle: facebook_handle || null,
      tiktok_handle: tiktok_handle || null,
      twitter_handle: twitter_handle || null,
      latitude: latitude != null ? Number(latitude) : null,
      longitude: longitude != null ? Number(longitude) : null,
      timezone: timezoneForCountry(country),
      is_approved: false,
      review_status: 'pending',
      service_mode: serviceMode,
      service_area: serviceArea || null,
      payment_method: paymentMethod || null,
      evidence_note: evidenceNote || null,
      ...(evidenceUrls.length ? { evidence_urls: evidenceUrls } : {}),
      ...termsAcceptanceFields(terms.versionFor(req)),
      ...(identity
        ? {
            legal_name: identity.legal_name,
            entity_type: identity.entity_type,
            signer_name: identity.signer_name,
            signer_title: identity.signer_title,
          }
        : {}),
    }
  );

  if (error?.code === '23505') {
    return res.status(409).json({ error: 'You already have a registered business' });
  }
  if (error) return res.status(400).json({ error: error.message });

  await ensureBusinessRole(req.user.id);

  if (identity) {
    await terms.recordAcceptance(req.user.id, {
      agreementId: 'business',
      checkboxText: terms.CHECKBOX.business,
      signerName: identity.signer_name,
      providerLegalName: identity.legal_name,
      entityType: identity.entity_type,
      signerTitle: identity.signer_title,
    });
  }

  await notifyAdminsOfBusiness(data, false);
  res.status(201).json(data);
}

/**
 * Tell every admin a business is waiting for review (F-34), as BL Pro applications do.
 * Never fails the request.
 */
async function notifyAdminsOfBusiness(business, resubmitted) {
  try {
    const { data: admins } = await supabase.from('profiles').select('id').in('role', ['admin', 'super_admin']);
    if (!admins?.length || !business?.id) return;
    const place = [business.city, business.state].filter(Boolean).join(', ');
    await notificationService.createNotifications(
      admins.map((a) => ({
        userId: a.id,
        title: resubmitted ? 'Business resubmitted for review' : 'New business to review',
        body: `${business.name}${place ? ` (${place})` : ''} is waiting for review.`,
        type: 'system',
        data: { kind: 'business_application', business_id: business.id },
      }))
    );
  } catch (err) {
    logger.warn('Business admin notification failed', { businessId: business?.id, message: err.message });
  }
}

async function getMy(req, res) {
  const { data, error } = await supabase
    .from('businesses_with_stats')
    .select('*')
    .eq('owner_id', req.user.id)
    .order('created_at', { ascending: true })
    .limit(1)
    .maybeSingle();

  if (error || !data) return res.status(404).json({ error: 'Business not found' });

  await ensureBusinessRole(req.user.id);

  await signEvidenceFields(data);
  res.json(data);
}

async function updateMy(req, res) {
  const allowed = [
    'name',
    'description',
    'address',
    'city',
    'state',
    'zip',
    'country',
    'phone',
    'email',
    'website',
    'category_id',
    'category_other',
    'logo_url',
    'cover_url',
    'images',
    'latitude',
    'longitude',
    'instagram_handle',
    'facebook_handle',
    'tiktok_handle',
    'twitter_handle',
  ];
  const updates = {};
  for (const key of allowed) {
    if (req.body[key] !== undefined) updates[key] = req.body[key];
  }
  if (updates.latitude !== undefined && updates.latitude !== null) {
    updates.latitude = Number(updates.latitude);
  }
  if (updates.longitude !== undefined && updates.longitude !== null) {
    updates.longitude = Number(updates.longitude);
  }
  if (updates.images !== undefined && !Array.isArray(updates.images)) {
    return res.status(400).json({ error: 'images must be an array of URLs' });
  }
  if (updates.category_other !== undefined) {
    updates.category_other = String(updates.category_other || '').trim().slice(0, 60) || null;
  }
  if (updates.country !== undefined) updates.timezone = timezoneForCountry(updates.country);

  const { data: current } = await supabase
    .from('businesses')
    .select('id, review_status')
    .eq('owner_id', req.user.id)
    .limit(1)
    .maybeSingle();
  if (!current) return res.status(404).json({ error: 'Business not found' });

  // Editing after a rejection resubmits the application for review.
  const resubmitted = ['rejected', 'needs_information'].includes(current.review_status) && req.body.resubmit !== false;
  if (resubmitted) {
    updates.review_status = 'pending';
    updates.info_request = null;
  }

  const { data, error } = await terms.writeStripping(
    (row) =>
      writeWithCategoryOtherFallback(
        (next) => supabase.from('businesses').update(next).eq('id', current.id).select().single(),
        row
      ),
    { ...updates, updated_at: new Date().toISOString() }
  );

  if (error) return res.status(400).json({ error: error.message });
  if (resubmitted) await notifyAdminsOfBusiness(data, true);
  res.json({ ...data, resubmitted });
}

async function getAnalytics(req, res) {
  const { data: business } = await supabase
    .from('businesses')
    .select('id, rating_avg, timezone')
    .eq('owner_id', req.user.id)
    .limit(1)
    .maybeSingle();

  if (!business) return res.status(404).json({ error: 'Business not found' });

  const tz = business.timezone || 'America/New_York';
  const eightDaysAgo = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString();
  const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();

  // Only scans staff actually verified count; generated-but-unused QR codes don't.
  const [redemptions7d, redemptions30d, bookings30d, views, ratingCount] = await Promise.all([
    supabase
      .from('redemptions')
      .select('verified_at')
      .eq('business_id', business.id)
      .gte('verified_at', eightDaysAgo),
    supabase
      .from('redemptions')
      .select('id', { count: 'exact', head: true })
      .eq('business_id', business.id)
      .gte('verified_at', thirtyDaysAgo),
    supabase
      .from('bookings')
      .select('id', { count: 'exact', head: true })
      .eq('business_id', business.id)
      .gte('created_at', thirtyDaysAgo),
    supabase
      .from('businesses_with_stats')
      .select('total_views')
      .eq('id', business.id)
      .single(),
    supabase
      .from('business_ratings')
      .select('id', { count: 'exact', head: true })
      .eq('business_id', business.id),
  ]);

  // 7 calendar days in the business's timezone: index 0 = 6 days ago ... 6 = today
  const dayKey = (d) => new Intl.DateTimeFormat('en-CA', { timeZone: tz }).format(d);
  const keys = [];
  for (let i = 6; i >= 0; i -= 1) keys.push(dayKey(new Date(Date.now() - i * 24 * 60 * 60 * 1000)));
  const dailyCounts = Array(7).fill(0);
  for (const row of redemptions7d.data || []) {
    const idx = keys.indexOf(dayKey(new Date(row.verified_at)));
    if (idx >= 0) dailyCounts[idx] += 1;
  }

  const engagement = await engagement30d(business.id, thirtyDaysAgo);

  res.json({
    redemptions_30d: redemptions30d.count || 0,
    bookings_30d: bookings30d.count || 0,
    total_views: views.data?.total_views || 0,
    rating: business.rating_avg || 0,
    rating_count: ratingCount.count || 0,
    redemptions_7d: dailyCounts,
    redemptions_7d_labels: keys,
    engagement_30d: engagement,
  });
}

/** Impressions, taps and CTR for the listing and its deals, from in-app analytics events. */
async function engagement30d(businessId, since) {
  const count = (query) => query.then(({ count: n, error }) => (error ? 0 : n || 0));
  const events = () =>
    supabase.from('analytics_events').select('id', { count: 'exact', head: true }).gte('created_at', since);

  const { data: deals } = await supabase.from('deals').select('id').eq('business_id', businessId);
  const dealIds = (deals || []).map((d) => d.id);

  const [listingImpressions, listingClicks, dealImpressions, dealClicks] = await Promise.all([
    count(events().eq('event', 'impression').eq('props->>item_type', 'business').eq('props->>item_id', businessId)),
    count(events().eq('event', 'item_click').eq('props->>item_type', 'business').eq('props->>item_id', businessId)),
    dealIds.length
      ? count(events().eq('event', 'impression').eq('props->>item_type', 'deal').in('props->>item_id', dealIds))
      : 0,
    dealIds.length
      ? count(events().eq('event', 'item_click').eq('props->>item_type', 'deal').in('props->>item_id', dealIds))
      : 0,
  ]);

  const impressions = listingImpressions + dealImpressions;
  const clicks = listingClicks + dealClicks;
  return {
    impressions,
    clicks,
    ctr: impressions > 0 ? clicks / impressions : 0,
    listing: { impressions: listingImpressions, clicks: listingClicks },
    deals: { impressions: dealImpressions, clicks: dealClicks },
  };
}

async function vote(req, res) {
  const { id } = req.params;
  const monthStart = monthStartUtc();

  // One vote per user per calendar month (any business).
  const { data: existing } = await supabase
    .from('business_votes')
    .select('id, business_id')
    .eq('user_id', req.user.id)
    .gte('created_at', monthStart)
    .limit(1)
    .maybeSingle();

  if (existing) {
    return res.status(409).json({
      error:
        existing.business_id === id
          ? 'You already voted for this business this month'
          : 'You already voted this month',
    });
  }

  const { error } = await supabase
    .from('business_votes')
    .insert({ business_id: id, user_id: req.user.id });

  if (error?.code === '23505') return res.status(409).json({ error: 'You already voted this month' });
  if (error) return res.status(400).json({ error: error.message });
  res.json({ voted: true });
}

async function voteResults(req, res) {
  const start = monthStartUtc();
  const PAGE = 1000;
  let rows = [];
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await supabase
      .from('business_votes')
      .select('business_id, businesses(name, logo_url, is_founding_member, founding_member_number)')
      .gte('created_at', start)
      .order('id')
      .range(from, from + PAGE - 1);
    if (error) return res.status(400).json({ error: error.message });
    rows = rows.concat(data || []);
    if (!data || data.length < PAGE) break;
  }

  const counts = {};
  for (const row of rows) {
    if (!counts[row.business_id]) {
      counts[row.business_id] = { business_id: row.business_id, ...row.businesses, votes: 0 };
    }
    counts[row.business_id].votes++;
  }

  const results = Object.values(counts).sort((a, b) => b.votes - a.votes);
  res.json(results);
}

async function myVote(req, res) {
  const start = monthStartUtc();
  const { data } = await supabase
    .from('business_votes')
    .select('business_id, created_at, businesses(name, logo_url, is_founding_member, founding_member_number)')
    .eq('user_id', req.user.id)
    .gte('created_at', start)
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();

  res.json({ voted: !!data, vote: data || null });
}

async function foundingWall(req, res) {
  const { data, error } = await supabase
    .from('businesses')
    .select(
      'id, name, logo_url, cover_url, city, state, category_id, is_founding_member, founding_member_number, description'
    )
    .eq('is_approved', true)
    .eq('is_founding_member', true)
    .order('founding_member_number', { ascending: true })
    .limit(100);

  if (error) return res.status(400).json({ error: error.message });

  res.json({
    title: 'Founding Business Wall',
    subtitle:
      'The first 100 businesses to join Black Limitless — permanent recognition as original partners who helped launch the platform.',
    businesses: data || [],
    total: (data || []).length,
    capacity: 100,
  });
}

async function listPosts(req, res) {
  const { id } = req.params;
  const { data, error } = await supabase
    .from('business_posts')
    .select('id, caption, image_url, created_at')
    .eq('business_id', id)
    .order('created_at', { ascending: false })
    .limit(40);

  if (error) return res.status(400).json({ error: error.message });
  res.json({ posts: data || [] });
}

async function listMyPosts(req, res) {
  const { data: business } = await supabase
    .from('businesses')
    .select('id')
    .eq('owner_id', req.user.id)
    .single();
  if (!business) return res.status(404).json({ error: 'Business not found' });

  const { data, error } = await supabase
    .from('business_posts')
    .select('id, caption, image_url, created_at')
    .eq('business_id', business.id)
    .order('created_at', { ascending: false })
    .limit(40);

  if (error) return res.status(400).json({ error: error.message });
  res.json({ posts: data || [] });
}

async function createMyPost(req, res) {
  const { caption, image_url } = req.body;
  if (!caption?.trim() && !image_url) {
    return res.status(400).json({ error: 'Add a caption or image' });
  }

  const { data: business } = await supabase
    .from('businesses')
    .select('id')
    .eq('owner_id', req.user.id)
    .single();
  if (!business) return res.status(404).json({ error: 'Business not found' });

  const { data, error } = await supabase
    .from('business_posts')
    .insert({
      business_id: business.id,
      caption: caption?.trim() || null,
      image_url: image_url || null,
    })
    .select()
    .single();

  if (error) return res.status(400).json({ error: error.message });
  res.status(201).json(data);
}

async function deleteMyPost(req, res) {
  const { postId } = req.params;
  const { data: business } = await supabase
    .from('businesses')
    .select('id')
    .eq('owner_id', req.user.id)
    .single();
  if (!business) return res.status(404).json({ error: 'Business not found' });

  const { error } = await supabase
    .from('business_posts')
    .delete()
    .eq('id', postId)
    .eq('business_id', business.id);

  if (error) return res.status(400).json({ error: error.message });
  res.json({ ok: true });
}

module.exports = {
  listCategories,
  scanMember,
  list,
  trending,
  getById,
  recordView,
  rateBusiness,
  myBusinessRating,
  register,
  getMy,
  updateMy,
  getAnalytics,
  vote,
  voteResults,
  myVote,
  foundingWall,
  listPosts,
  listMyPosts,
  createMyPost,
  deleteMyPost,
};
