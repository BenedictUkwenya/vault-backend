const { createClient } = require('@supabase/supabase-js');

if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_KEY) {
  throw new Error('SUPABASE_URL and SUPABASE_SERVICE_KEY must be set');
}

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_KEY,
  {
    auth: {
      autoRefreshToken: false,
      persistSession: false,
    },
  }
);

/**
 * A fresh client for user sign-in. Never call supabase.auth.signInWithPassword (or any
 * call that stores a user session) on the shared client above: supabase-js would then send
 * that user's JWT on every later query in this warm instance, so other requests would run
 * under RLS as the wrong person instead of with the service role.
 */
function createSessionClient() {
  return createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY, {
    auth: { autoRefreshToken: false, persistSession: false },
  });
}

module.exports = supabase;
module.exports.createSessionClient = createSessionClient;
