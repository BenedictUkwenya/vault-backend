-- The public anon key (and signed-in users) may read approved listings directly,
-- but never the private onboarding data: legal names, signers, evidence, payment details.
-- The backend uses the service role and is unaffected.
revoke select on public.businesses from anon, authenticated;
grant select (id,owner_id,category_id,name,description,address,city,state,zip,phone,email,website,logo_url,cover_url,images,is_approved,is_verified,rejection_reason,rating_avg,view_count,created_at,updated_at,is_featured,subscription_status,subscription_expires_at,is_founding_member,founding_member_number,latitude,longitude,country,instagram_handle,facebook_handle,tiktok_handle,twitter_handle,review_status,reviewed_at,reviewed_by,timezone,terms_accepted_at,terms_version,category_other,service_mode,service_area,credential_expires_at)
  on public.businesses to anon, authenticated;

revoke select on public.bl_pros from anon, authenticated;
grant select (id,user_id,display_name,profession,bio,city,state,country,website,instagram_handle,years_experience,services,avatar_url,portfolio_urls,status,is_founding,founding_number,approved_at,created_at,updated_at,service_mode,service_area,credential_expires_at)
  on public.bl_pros to anon, authenticated;
