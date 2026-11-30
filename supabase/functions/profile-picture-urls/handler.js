const headers = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Content-Type': 'application/json',
}
const pathPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const respond = (body, status = 200) => new Response(JSON.stringify(body), { status, headers })

export function createProfilePictureHandler({ createClient, env }) {
  return async (request) => {
    if (request.method === 'OPTIONS') return new Response(null, { headers })
    if (request.method !== 'POST') return respond({ error: 'Method not allowed.' }, 405)
    const url = env.get('SUPABASE_URL')
    const anonKey = env.get('SUPABASE_ANON_KEY')
    const serviceKey = env.get('SUPABASE_SERVICE_ROLE_KEY')
    if (!url || !anonKey || !serviceKey) {
      console.error('Profile picture service is missing its Supabase configuration.')
      return respond({ error: 'Profile picture service is not configured.' }, 500)
    }
    const authorization = request.headers.get('Authorization')
    if (!authorization?.startsWith('Bearer ')) return respond({ error: 'Sign in to view pictures.' }, 401)
    let input
    try {
      input = await request.json()
    } catch {
      return respond({ error: 'Invalid request body.' }, 400)
    }
    if (!input || !Array.isArray(input.paths) || input.paths.length < 1 || input.paths.length > 100
      || input.paths.some((path) => typeof path !== 'string' || !pathPattern.test(path))) {
      return respond({ error: 'Provide between 1 and 100 valid picture paths.' }, 400)
    }
    const userClient = createClient(url, anonKey, {
      global: { headers: { Authorization: authorization } },
      auth: { persistSession: false },
    })
    const { data: userData, error: userError } = await userClient.auth.getUser(authorization.slice(7))
    if (userError || !userData.user) return respond({ error: 'Sign in to view pictures.' }, 401)
    const checks = await Promise.all(input.paths.map((path) => userClient.rpc('can_read_profile_picture', { p_path: path })))
    if (checks.some((check) => check.error)) {
      console.error('Could not verify profile picture access.', checks.find((check) => check.error)?.error)
      return respond({ error: 'Could not verify picture access.' }, 500)
    }
    if (checks.some((check) => check.data !== true)) return respond({ error: 'Picture access denied.' }, 403)
    const adminClient = createClient(url, serviceKey, { auth: { persistSession: false } })
    const signed = await Promise.all(input.paths.map((path) => adminClient.storage.from('profile-pictures').createSignedUrl(path, 120)))
    if (signed.some((result) => result.error || !result.data?.signedUrl)) {
      console.error('Could not create profile picture links.', signed.find((result) => result.error)?.error)
      return respond({ error: 'Could not load profile pictures.' }, 500)
    }
    return respond({ urls: signed.map((result) => result.data.signedUrl) })
  }
}
