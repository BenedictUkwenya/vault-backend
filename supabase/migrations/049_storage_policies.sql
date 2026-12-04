-- Any signed-in user could upload anywhere in the bucket and delete ANY file.
-- The strict "own folder" policies remain and cover every upload the app makes.
drop policy if exists "Authenticated upload deal-images" on storage.objects;
drop policy if exists "Authenticated delete deal-images" on storage.objects;
-- The bucket is public, so public URLs keep working without a SELECT policy;
-- dropping these stops anyone from listing every uploaded file (including evidence).
drop policy if exists "Public read deal-images" on storage.objects;
drop policy if exists "Public read deal images" on storage.objects;
-- Users may still read (and list) their own folder, which uploads can need.
create policy "Users read own deal images" on storage.objects for select to authenticated
  using (bucket_id = 'deal-images' and (storage.foldername(name))[1] = (auth.uid())::text);
