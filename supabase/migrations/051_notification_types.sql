-- The code sends these notification types, but the enum only had the original seven,
-- so every one of them failed to insert (support replies, approvals, redemptions, VIP, expiry notices...).
alter type notification_type add value if not exists 'business';
alter type notification_type add value if not exists 'pro';
alter type notification_type add value if not exists 'member';
alter type notification_type add value if not exists 'vip';
alter type notification_type add value if not exists 'student';
alter type notification_type add value if not exists 'redemption';
alter type notification_type add value if not exists 'giveaway';
alter type notification_type add value if not exists 'support_reply';
alter type notification_type add value if not exists 'credential_expiry';
