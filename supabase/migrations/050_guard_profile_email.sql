-- Emails are sent to profiles.email, so clients must not be able to point it at someone else.
-- (Real email changes come from auth and run as a server role.)
create or replace function public.guard_profile_privileged_columns() returns trigger
language plpgsql as $fn$
BEGIN
  IF is_client_role() AND (
    NEW.role IS DISTINCT FROM OLD.role OR
    NEW.email IS DISTINCT FROM OLD.email OR
    NEW.membership_tier IS DISTINCT FROM OLD.membership_tier OR
    NEW.membership_expires_at IS DISTINCT FROM OLD.membership_expires_at OR
    NEW.is_banned IS DISTINCT FROM OLD.is_banned OR
    NEW.referral_code IS DISTINCT FROM OLD.referral_code OR
    NEW.referral_count IS DISTINCT FROM OLD.referral_count OR
    NEW.total_savings IS DISTINCT FROM OLD.total_savings OR
    NEW.stripe_customer_id IS DISTINCT FROM OLD.stripe_customer_id OR
    NEW.student_verified_at IS DISTINCT FROM OLD.student_verified_at OR
    NEW.ambassador_unlocked_at IS DISTINCT FROM OLD.ambassador_unlocked_at OR
    NEW.passport_redemption_credits IS DISTINCT FROM OLD.passport_redemption_credits OR
    NEW.streak_count IS DISTINCT FROM OLD.streak_count OR
    NEW.comp_tier IS DISTINCT FROM OLD.comp_tier OR
    NEW.comp_expires_at IS DISTINCT FROM OLD.comp_expires_at
  ) THEN
    RAISE EXCEPTION 'Not allowed to change privileged profile fields' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$fn$;
