import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { PGlite } from '@electric-sql/pglite'
import { createProfilePictureHandler } from '../supabase/functions/profile-picture-urls/handler.js'

const agent = '00000000-0000-0000-0000-000000000001'
const alice = '00000000-0000-0000-0000-000000000002'
const bob = '00000000-0000-0000-0000-000000000003'
const outsider = '00000000-0000-0000-0000-000000000004'
const file = '10000000-0000-0000-0000-000000000001'
const replacement = '10000000-0000-0000-0000-000000000002'

test('profile pictures enforce ownership, community access and reviewer privacy', async () => {
  const db = new PGlite()
  try {
    await db.exec(`
      create role anon; create role authenticated;
      create schema auth; create schema storage;
      create table auth.users (id uuid primary key);
      create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('test.uid', true), '')::uuid $$;
      create table public.chat_support_agent (user_id uuid primary key);
      create table public.chat_community_members (user_id uuid primary key);
      create function public.is_chat_community_member() returns boolean language sql stable security definer as $$
        select exists (select 1 from public.chat_community_members where user_id = auth.uid())
          or exists (select 1 from public.chat_support_agent where user_id = auth.uid());
      $$;
      create table public.chat_messages (id uuid primary key default gen_random_uuid(), sender_id uuid, channel text);
      create table storage.buckets (id text primary key, name text, public boolean, file_size_limit bigint, allowed_mime_types text[]);
      create table storage.objects (bucket_id text, name text, owner_id text, primary key (bucket_id, name));
      alter table storage.objects enable row level security;
      grant usage on schema auth, storage to authenticated;
      grant execute on function auth.uid() to authenticated;
      grant select, insert, delete on storage.objects to authenticated;
    `)
    await db.exec(await readFile(new URL('../supabase/migrations/202611300007_profile_pictures.sql', import.meta.url), 'utf8'))
    await db.query(`insert into auth.users values ($1), ($2), ($3), ($4)`, [agent, alice, bob, outsider])
    await db.query(`insert into public.chat_support_agent values ($1)`, [agent])
    await db.query(`insert into public.chat_community_members values ($1), ($2)`, [alice, bob])
    const messages = await db.query(`insert into public.chat_messages (sender_id, channel) values ($1,'community'), ($2,'community'), ($2,'support') returning id`, [agent, alice])
    const [agentMessage, aliceMessage, supportMessage] = messages.rows.map((row) => row.id)
    const asUser = async (id) => db.query(`select set_config('test.uid', $1, false)`, [id])
    await db.exec('set role authenticated')
    await asUser(agent)
    const agentPath = `${agent}/${file}`
    await db.query(`insert into storage.objects values ('profile-pictures', $1, $2)`, [agentPath, agent])
    await db.query(`select public.set_profile_picture($1)`, [agentPath])
    await asUser(alice)
    const alicePath = `${alice}/${file}`
    await assert.rejects(db.query(`insert into storage.objects values ('profile-pictures', $1, $2)`, [`${bob}/${file}`, alice]), /row-level security/)
    await assert.rejects(db.query(`select public.set_profile_picture($1)`, [agentPath]), /does not belong/)
    await db.query(`insert into storage.objects values ('profile-pictures', $1, $2)`, [alicePath, alice])
    await db.query(`select public.set_profile_picture($1)`, [alicePath])
    await asUser(bob)
    assert.equal((await db.query(`select public.can_read_profile_picture($1) as allowed`, [agentPath])).rows[0].allowed, false)
    assert.equal((await db.query(`select public.can_read_profile_picture($1) as allowed`, [alicePath])).rows[0].allowed, true)
    const paths = await db.query(`select * from public.get_community_picture_paths(array[$1,$2,$3]::uuid[])`, [agentMessage, aliceMessage, supportMessage])
    assert.deepEqual(paths.rows, [{ message_id: aliceMessage, object_path: alicePath }])
    await asUser(outsider)
    assert.equal((await db.query(`select public.can_read_profile_picture($1) as allowed`, [alicePath])).rows[0].allowed, false)
    await assert.rejects(db.query(`select * from public.get_community_picture_paths(array[$1]::uuid[])`, [aliceMessage]), /not a community member/)
    await asUser(agent)
    assert.equal((await db.query(`select public.can_read_profile_picture($1) as allowed`, [agentPath])).rows[0].allowed, true)
    await asUser(alice)
    const nextPath = `${alice}/${replacement}`
    await db.query(`insert into storage.objects values ('profile-pictures', $1, $2)`, [nextPath, alice])
    assert.equal((await db.query(`select public.set_profile_picture($1) as old`, [nextPath])).rows[0].old, alicePath)
    assert.equal((await db.query(`select public.can_read_profile_picture($1) as allowed`, [alicePath])).rows[0].allowed, false)
    await db.query(`delete from storage.objects where name = $1`, [alicePath])
    await db.query(`delete from storage.objects where name = $1`, [nextPath])
    await db.exec('reset role')
    assert.equal((await db.query(`select count(*)::int as count from storage.objects where name = $1`, [alicePath])).rows[0].count, 0)
    assert.equal((await db.query(`select count(*)::int as count from storage.objects where name = $1`, [nextPath])).rows[0].count, 1)
    await db.exec('set role authenticated')
    await assert.rejects(db.query(`select * from public.profile_pictures`), /permission denied/)
    assert.equal((await db.query(`select has_function_privilege('anon','public.can_read_profile_picture(text)','execute') as allowed`)).rows[0].allowed, false)
  } finally {
    await db.close()
  }
})

test('picture URL service validates identity and authorization before signing', async () => {
  const path = `${alice}/${file}`
  let allowed = false
  let signed = 0
  const handler = createProfilePictureHandler({
    env: { get: (name) => ({ SUPABASE_URL: 'https://example.test', SUPABASE_ANON_KEY: 'anon', SUPABASE_SERVICE_ROLE_KEY: 'service' })[name] },
    createClient: (_url, key) => key === 'anon'
      ? { auth: { getUser: async () => ({ data: { user: { id: alice } }, error: null }) }, rpc: async () => ({ data: allowed, error: null }) }
      : { storage: { from: () => ({ createSignedUrl: async () => { signed++; return { data: { signedUrl: 'https://example.test/signed' }, error: null } } }) } },
  })
  const request = (paths, authorization = 'Bearer token') => new Request('https://example.test', {
    method: 'POST', headers: { Authorization: authorization, 'Content-Type': 'application/json' }, body: JSON.stringify({ paths }),
  })
  assert.equal((await handler(request([path], ''))).status, 401)
  assert.equal((await handler(request(['invalid']))).status, 400)
  assert.equal((await handler(request([path]))).status, 403)
  assert.equal(signed, 0)
  allowed = true
  const response = await handler(request([path]))
  assert.deepEqual(await response.json(), { urls: ['https://example.test/signed'] })
  assert.equal(signed, 1)
})
