-- 055: Events, RSVPs and invitations (redesign B1).
-- An event is a deal with is_event = true. Tier gates reuse requires_paid_tier /
-- requires_vip_tier; audience only says whether an invitation is needed.
-- Old builds keep working: every new column is optional, and /deals/events still
-- returns entertainment deals that are not marked as events.

-- ── Event fields on deals ────────────────────────────────────────────────────
ALTER TABLE deals ADD COLUMN IF NOT EXISTS is_event      BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE deals ADD COLUMN IF NOT EXISTS starts_at     TIMESTAMPTZ;
ALTER TABLE deals ADD COLUMN IF NOT EXISTS ends_at       TIMESTAMPTZ;
ALTER TABLE deals ADD COLUMN IF NOT EXISTS venue_name    TEXT;
ALTER TABLE deals ADD COLUMN IF NOT EXISTS venue_address TEXT;
ALTER TABLE deals ADD COLUMN IF NOT EXISTS dress_code    TEXT;
ALTER TABLE deals ADD COLUMN IF NOT EXISTS capacity      INT;
ALTER TABLE deals ADD COLUMN IF NOT EXISTS audience      TEXT NOT NULL DEFAULT 'open';
ALTER TABLE deals ADD COLUMN IF NOT EXISTS perks         JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE deals ADD COLUMN IF NOT EXISTS savings_basis TEXT;

ALTER TABLE deals DROP CONSTRAINT IF EXISTS deals_capacity_check;
ALTER TABLE deals ADD CONSTRAINT deals_capacity_check CHECK (capacity IS NULL OR capacity > 0);
ALTER TABLE deals DROP CONSTRAINT IF EXISTS deals_audience_check;
ALTER TABLE deals ADD CONSTRAINT deals_audience_check CHECK (audience IN ('open', 'invite_only'));
ALTER TABLE deals DROP CONSTRAINT IF EXISTS deals_savings_basis_check;
ALTER TABLE deals ADD CONSTRAINT deals_savings_basis_check
  CHECK (savings_basis IS NULL OR savings_basis IN ('per_person', 'per_booking', 'per_item', 'total'));
ALTER TABLE deals DROP CONSTRAINT IF EXISTS deals_event_times_check;
ALTER TABLE deals ADD CONSTRAINT deals_event_times_check
  CHECK (ends_at IS NULL OR starts_at IS NULL OR ends_at > starts_at);
ALTER TABLE deals DROP CONSTRAINT IF EXISTS deals_event_needs_start_check;
ALTER TABLE deals ADD CONSTRAINT deals_event_needs_start_check
  CHECK (NOT is_event OR starts_at IS NOT NULL);
ALTER TABLE deals DROP CONSTRAINT IF EXISTS deals_perks_array_check;
ALTER TABLE deals ADD CONSTRAINT deals_perks_array_check CHECK (jsonb_typeof(perks) = 'array');

CREATE INDEX IF NOT EXISTS idx_deals_events ON deals (starts_at) WHERE is_event;

-- The view was created with d.*, which Postgres expands once, so it has to be
-- rebuilt to show columns added since (events, exclusions, availability_note...).
DROP VIEW IF EXISTS deals_with_business;
CREATE VIEW deals_with_business WITH (security_invoker = true) AS
SELECT
  d.*,
  b.name                   AS business_name,
  b.logo_url               AS business_logo_url,
  b.city                   AS business_city,
  b.state                  AS business_state,
  b.country                AS business_country,
  b.timezone               AS business_timezone,
  b.owner_id               AS business_owner_id,
  b.is_approved            AS business_is_approved,
  b.is_founding_member     AS business_is_founding_member,
  b.founding_member_number AS business_founding_member_number,
  c.name                   AS category_name,
  c.id                     AS category_id
FROM deals d
JOIN businesses b ON d.business_id = b.id
LEFT JOIN categories c ON b.category_id = c.id;
GRANT SELECT ON deals_with_business TO anon, authenticated;

-- ── Members choose whether they appear in "who's going" ─────────────────────
ALTER TABLE profiles ADD COLUMN IF NOT EXISTS show_on_guestlists BOOLEAN NOT NULL DEFAULT TRUE;

-- ── RSVPs ────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS event_rsvps (
  id             UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  deal_id        UUID NOT NULL REFERENCES deals(id) ON DELETE CASCADE,
  user_id        UUID NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  status         TEXT NOT NULL CHECK (status IN ('going', 'maybe', 'declined')),
  checked_in_at  TIMESTAMPTZ,
  checked_in_by  UUID REFERENCES profiles(id) ON DELETE SET NULL,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (deal_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_event_rsvps_deal ON event_rsvps (deal_id, status);
CREATE INDEX IF NOT EXISTS idx_event_rsvps_user ON event_rsvps (user_id, updated_at DESC);

-- ── Invitations ──────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS event_invites (
  id          UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  deal_id     UUID NOT NULL REFERENCES deals(id) ON DELETE CASCADE,
  user_id     UUID NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  invited_by  UUID REFERENCES profiles(id) ON DELETE SET NULL,
  list_label  TEXT CHECK (list_label IS NULL OR char_length(list_label) <= 60),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (deal_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_event_invites_user ON event_invites (user_id, created_at DESC);

-- Writes go through the backend (service role). Members may read their own rows.
ALTER TABLE event_rsvps ENABLE ROW LEVEL SECURITY;
ALTER TABLE event_invites ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Members read own RSVPs" ON event_rsvps;
CREATE POLICY "Members read own RSVPs" ON event_rsvps FOR SELECT TO authenticated USING (user_id = auth.uid());
DROP POLICY IF EXISTS "Members read own invites" ON event_invites;
CREATE POLICY "Members read own invites" ON event_invites FOR SELECT TO authenticated USING (user_id = auth.uid());

-- ── RSVP in one transaction ──────────────────────────────────────────────────
-- Locks the event row, so two members tapping "Going" for the last seat are
-- served one after the other and only one of them gets it. Membership tier,
-- early access and terms are checked by the API before this is called.
CREATE OR REPLACE FUNCTION set_event_rsvp(p_deal_id UUID, p_user_id UUID, p_status TEXT)
RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  ev deals%ROWTYPE;
  current_status TEXT;
  going INT;
BEGIN
  IF p_status NOT IN ('going', 'maybe', 'declined') THEN
    RETURN jsonb_build_object('ok', false, 'code', 'bad_status');
  END IF;

  SELECT * INTO ev FROM deals WHERE id = p_deal_id FOR UPDATE;
  IF NOT FOUND OR NOT ev.is_event THEN
    RETURN jsonb_build_object('ok', false, 'code', 'not_found');
  END IF;
  IF NOT ev.is_active THEN
    RETURN jsonb_build_object('ok', false, 'code', 'inactive');
  END IF;
  IF COALESCE(ev.ends_at, ev.starts_at, ev.end_date) <= NOW() OR ev.end_date <= NOW() THEN
    RETURN jsonb_build_object('ok', false, 'code', 'ended');
  END IF;
  IF ev.audience = 'invite_only'
     AND NOT EXISTS (SELECT 1 FROM event_invites WHERE deal_id = p_deal_id AND user_id = p_user_id) THEN
    RETURN jsonb_build_object('ok', false, 'code', 'invite_required');
  END IF;

  SELECT status INTO current_status FROM event_rsvps WHERE deal_id = p_deal_id AND user_id = p_user_id;
  SELECT COUNT(*) INTO going FROM event_rsvps WHERE deal_id = p_deal_id AND status = 'going';

  IF p_status = 'going' AND COALESCE(current_status, '') <> 'going'
     AND ev.capacity IS NOT NULL AND going >= ev.capacity THEN
    RETURN jsonb_build_object('ok', false, 'code', 'full', 'going_count', going, 'capacity', ev.capacity);
  END IF;

  INSERT INTO event_rsvps (deal_id, user_id, status)
  VALUES (p_deal_id, p_user_id, p_status)
  ON CONFLICT (deal_id, user_id) DO UPDATE SET status = EXCLUDED.status, updated_at = NOW();

  SELECT COUNT(*) INTO going FROM event_rsvps WHERE deal_id = p_deal_id AND status = 'going';
  RETURN jsonb_build_object(
    'ok', true,
    'status', p_status,
    'previous_status', current_status,
    'going_count', going,
    'capacity', ev.capacity
  );
END;
$$;

REVOKE ALL ON FUNCTION set_event_rsvp(UUID, UUID, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION set_event_rsvp(UUID, UUID, TEXT) TO service_role;

-- ── Notifications for invitations ────────────────────────────────────────────
ALTER TYPE notification_type ADD VALUE IF NOT EXISTS 'event';
