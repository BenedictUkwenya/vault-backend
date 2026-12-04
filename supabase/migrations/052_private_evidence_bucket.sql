-- Verification evidence (business setup photos, BL Pro licences/certificates) in a PRIVATE bucket.
-- Members can only touch files in their own folder; admins read them through short-lived signed links.
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('evidence', 'evidence', false, 15728640, array['image/jpeg','image/png','image/webp','image/heic','image/heif','application/pdf'])
on conflict (id) do update set public = false;

drop policy if exists "Evidence upload own folder" on storage.objects;
drop policy if exists "Evidence read own folder" on storage.objects;
drop policy if exists "Evidence update own folder" on storage.objects;
drop policy if exists "Evidence delete own folder" on storage.objects;

create policy "Evidence upload own folder" on storage.objects for insert to authenticated
  with check (bucket_id = 'evidence' and (storage.foldername(name))[1] = auth.uid()::text);
create policy "Evidence read own folder" on storage.objects for select to authenticated
  using (bucket_id = 'evidence' and (storage.foldername(name))[1] = auth.uid()::text);
create policy "Evidence update own folder" on storage.objects for update to authenticated
  using (bucket_id = 'evidence' and (storage.foldername(name))[1] = auth.uid()::text);
create policy "Evidence delete own folder" on storage.objects for delete to authenticated
  using (bucket_id = 'evidence' and (storage.foldername(name))[1] = auth.uid()::text);
