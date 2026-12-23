-- 057: Events may be free (0% off). Ordinary deals keep the 25% minimum.
-- Mirrors discountError() in src/services/eventRules.js.
ALTER TABLE deals DROP CONSTRAINT IF EXISTS deals_discount_percentage_check;
ALTER TABLE deals ADD CONSTRAINT deals_discount_percentage_check
  CHECK (discount_percentage >= 25 OR (is_event AND discount_percentage >= 0));
