const supabase = require('../config/supabase');

/**
 * Verification evidence (business setup photos, BL Pro proof of services) lives in the
 * private `evidence` bucket. The database stores a stable reference
 *   https://<project>.supabase.co/storage/v1/object/evidence/<path>
 * which is not openable on its own. Owners and admins receive short-lived signed links.
 */
const BUCKET = 'evidence';
const SIGNED_TTL_SECONDS = 24 * 60 * 60;
const REF_RE = /\/storage\/v1\/object\/(?:sign\/|authenticated\/)?evidence\/([^?#]+)/;

function evidencePath(url) {
  const m = String(url || '').match(REF_RE);
  return m ? decodeURIComponent(m[1]) : null;
}

/** Turn a signed (or stored) evidence link back into the stable stored reference. */
function toEvidenceRef(url) {
  const path = evidencePath(url);
  if (!path) return url;
  const base = String(process.env.SUPABASE_URL || '').replace(/\/+$/, '');
  return `${base}/storage/v1/object/${BUCKET}/${path}`;
}

function normalizeEvidenceList(list) {
  return Array.isArray(list) ? list.map(toEvidenceRef) : list;
}

/** Replace stored evidence references with signed links. Other URLs pass through unchanged. */
async function signEvidenceList(list) {
  if (!Array.isArray(list) || !list.length) return list;
  const paths = list.map(evidencePath);
  const wanted = paths.filter(Boolean);
  if (!wanted.length) return list;
  const { data, error } = await supabase.storage.from(BUCKET).createSignedUrls(wanted, SIGNED_TTL_SECONDS);
  if (error || !data) return list;
  const byPath = new Map(data.map((d) => [d.path, d.signedUrl]));
  return list.map((url, i) => (paths[i] && byPath.get(paths[i])) || url);
}

/** Sign evidence fields on one row (or an array of rows) in place and return it. */
async function signEvidenceFields(rows, fields = ['evidence_urls', 'proof_urls']) {
  const list = Array.isArray(rows) ? rows : rows ? [rows] : [];
  await Promise.all(
    list.flatMap((row) =>
      fields
        .filter((f) => Array.isArray(row?.[f]) && row[f].length)
        .map(async (f) => {
          row[f] = await signEvidenceList(row[f]);
        })
    )
  );
  return rows;
}

module.exports = { BUCKET, evidencePath, toEvidenceRef, normalizeEvidenceList, signEvidenceList, signEvidenceFields };
