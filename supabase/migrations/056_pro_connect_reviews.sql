-- 056: BL Pro categories, featured carousel, Connect requests and reviews (redesign B2).
-- Ratings and reply time are derived columns kept current by triggers, so lists
-- never have to aggregate. Writes go through the backend (service role).

-- ── Listing fields ───────────────────────────────────────────────────────────
ALTER TABLE bl_pros ADD COLUMN IF NOT EXISTS category             TEXT;
ALTER TABLE bl_pros ADD COLUMN IF NOT EXISTS is_featured          BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE bl_pros ADD COLUMN IF NOT EXISTS featured_order       INT;
ALTER TABLE bl_pros ADD COLUMN IF NOT EXISTS rating_avg           NUMERIC(3,2);
ALTER TABLE bl_pros ADD COLUMN IF NOT EXISTS rating_count         INT NOT NULL DEFAULT 0;
ALTER TABLE bl_pros ADD COLUMN IF NOT EXISTS reply_count          INT NOT NULL DEFAULT 0;
ALTER TABLE bl_pros ADD COLUMN IF NOT EXISTS median_reply_minutes INT;

ALTER TABLE bl_pros DROP CONSTRAINT IF EXISTS bl_pros_category_length_check;
ALTER TABLE bl_pros ADD CONSTRAINT bl_pros_category_length_check
  CHECK (category IS NULL OR char_length(category) BETWEEN 1 AND 40);

CREATE INDEX IF NOT EXISTS idx_bl_pros_category ON bl_pros (lower(category)) WHERE status = 'approved';
CREATE INDEX IF NOT EXISTS idx_bl_pros_featured ON bl_pros (featured_order) WHERE is_featured AND status = 'approved';

-- 048 limits what the public key can read column by column; add the new public ones.
GRANT SELECT (category, is_featured, featured_order, rating_avg, rating_count, reply_count, median_reply_minutes)
  ON bl_pros TO anon, authenticated;

-- ── Connect requests ─────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS pro_connections (
  id            UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  pro_id        UUID NOT NULL REFERENCES bl_pros(id) ON DELETE CASCADE,
  member_id     UUID NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  message       TEXT CHECK (message IS NULL OR char_length(message) <= 500),
  status        TEXT NOT NULL DEFAULT 'pending'
                CHECK (status IN ('pending', 'accepted', 'declined', 'cancelled')),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  responded_at  TIMESTAMPTZ
);
-- At most one open request per member and pro.
CREATE UNIQUE INDEX IF NOT EXISTS uq_pro_connections_pending
  ON pro_connections (pro_id, member_id) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS idx_pro_connections_pro ON pro_connections (pro_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_pro_connections_member ON pro_connections (member_id, created_at DESC);

-- ── Reviews ──────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS pro_reviews (
  id             UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  pro_id         UUID NOT NULL REFERENCES bl_pros(id) ON DELETE CASCADE,
  member_id      UUID NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  connection_id  UUID REFERENCES pro_connections(id) ON DELETE SET NULL,
  rating         INT NOT NULL CHECK (rating BETWEEN 1 AND 5),
  body           TEXT CHECK (body IS NULL OR char_length(body) <= 1000),
  status         TEXT NOT NULL DEFAULT 'visible' CHECK (status IN ('visible', 'hidden')),
  hidden_reason  TEXT,
  hidden_by      UUID REFERENCES profiles(id) ON DELETE SET NULL,
  hidden_at      TIMESTAMPTZ,
  report_count   INT NOT NULL DEFAULT 0,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (pro_id, member_id)
);
CREATE INDEX IF NOT EXISTS idx_pro_reviews_pro ON pro_reviews (pro_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_pro_reviews_reported ON pro_reviews (report_count DESC) WHERE report_count > 0;

CREATE TABLE IF NOT EXISTS pro_review_reports (
  id           UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  review_id    UUID NOT NULL REFERENCES pro_reviews(id) ON DELETE CASCADE,
  reporter_id  UUID NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  reason       TEXT CHECK (reason IS NULL OR char_length(reason) <= 300),
  resolved_at  TIMESTAMPTZ,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (review_id, reporter_id)
);

ALTER TABLE pro_connections ENABLE ROW LEVEL SECURITY;
ALTER TABLE pro_reviews ENABLE ROW LEVEL SECURITY;
ALTER TABLE pro_review_reports ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Members and pros read their connections" ON pro_connections;
CREATE POLICY "Members and pros read their connections" ON pro_connections FOR SELECT TO authenticated
  USING (
    member_id = auth.uid()
    OR EXISTS (SELECT 1 FROM bl_pros p WHERE p.id = pro_connections.pro_id AND p.user_id = auth.uid())
  );
DROP POLICY IF EXISTS "Visible reviews are public" ON pro_reviews;
CREATE POLICY "Visible reviews are public" ON pro_reviews FOR SELECT USING (status = 'visible');
DROP POLICY IF EXISTS "Members read own reviews" ON pro_reviews;
CREATE POLICY "Members read own reviews" ON pro_reviews FOR SELECT TO authenticated USING (member_id = auth.uid());
-- pro_review_reports: backend only (no policies).

-- ── Derived rating ───────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION refresh_pro_rating(p_pro_id UUID)
RETURNS VOID
LANGUAGE sql SECURITY DEFINER SET search_path = public AS $$
  UPDATE bl_pros p
     SET rating_avg = s.avg_rating,
         rating_count = s.cnt
    FROM (
      SELECT ROUND(AVG(rating)::numeric, 2) AS avg_rating, COUNT(*)::int AS cnt
        FROM pro_reviews
       WHERE pro_id = p_pro_id AND status = 'visible'
    ) s
   WHERE p.id = p_pro_id;
$$;

CREATE OR REPLACE FUNCTION pro_reviews_refresh_rating()
RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF TG_OP IN ('UPDATE', 'DELETE') THEN
    PERFORM refresh_pro_rating(OLD.pro_id);
  END IF;
  IF TG_OP IN ('INSERT', 'UPDATE') AND (TG_OP = 'INSERT' OR NEW.pro_id IS DISTINCT FROM OLD.pro_id) THEN
    PERFORM refresh_pro_rating(NEW.pro_id);
  END IF;
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS on_pro_review_change ON pro_reviews;
CREATE TRIGGER on_pro_review_change
  AFTER INSERT OR UPDATE OF rating, status, pro_id OR DELETE ON pro_reviews
  FOR EACH ROW EXECUTE FUNCTION pro_reviews_refresh_rating();

-- ── Derived reply time (median minutes to accept or decline) ─────────────────
-- The API shows it only once reply_count reaches 3.
CREATE OR REPLACE FUNCTION refresh_pro_reply_time(p_pro_id UUID)
RETURNS VOID
LANGUAGE sql SECURITY DEFINER SET search_path = public AS $$
  UPDATE bl_pros p
     SET reply_count = s.cnt,
         median_reply_minutes = s.median_minutes
    FROM (
      SELECT COUNT(*)::int AS cnt,
             CEIL(percentile_cont(0.5) WITHIN GROUP (
               ORDER BY EXTRACT(EPOCH FROM (responded_at - created_at)) / 60.0
             ))::int AS median_minutes
        FROM pro_connections
       WHERE pro_id = p_pro_id
         AND status IN ('accepted', 'declined')
         AND responded_at IS NOT NULL
    ) s
   WHERE p.id = p_pro_id;
$$;

CREATE OR REPLACE FUNCTION pro_connections_refresh_reply_time()
RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF NEW.responded_at IS DISTINCT FROM OLD.responded_at THEN
    PERFORM refresh_pro_reply_time(NEW.pro_id);
  END IF;
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS on_pro_connection_response ON pro_connections;
CREATE TRIGGER on_pro_connection_response
  AFTER UPDATE OF responded_at ON pro_connections
  FOR EACH ROW EXECUTE FUNCTION pro_connections_refresh_reply_time();

REVOKE ALL ON FUNCTION refresh_pro_rating(UUID) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION refresh_pro_reply_time(UUID) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION pro_reviews_refresh_rating() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION pro_connections_refresh_reply_time() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION refresh_pro_rating(UUID) TO service_role;
GRANT EXECUTE ON FUNCTION refresh_pro_reply_time(UUID) TO service_role;
