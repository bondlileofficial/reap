import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { PGlite } from '@electric-sql/pglite'
import { getReferralCodeFromUrl, getReferralUrl } from '../src/lib/referral.js'

test('referral links contain the complete site URL and prefill the code', () => {
  const url = getReferralUrl('https://reapnow.online', 'ABC123')
  assert.equal(url, 'https://reapnow.online/?ref=ABC123')
  assert.equal(getReferralCodeFromUrl(url), 'ABC123')
})

test('old referral links remain supported and query codes take precedence', () => {
  assert.equal(getReferralCodeFromUrl('https://reapnow.netlify.app/abc123'), 'ABC123')
  assert.equal(getReferralCodeFromUrl('https://reapnow.online/old?ref=new'), 'NEW')
  assert.equal(getReferralCodeFromUrl('https://reapnow.online/'), '')
})

test('signup accepts no referral code, attributes valid codes, and rejects invalid codes', async () => {
  const db = new PGlite()
  try {
    await db.exec(`
      create schema auth;
      create table auth.users (id uuid primary key, raw_user_meta_data jsonb);
      create table public.profiles (
        id uuid primary key,
        display_name text,
        referral_code text not null unique,
        referred_by uuid references public.profiles(id)
      );
      insert into public.profiles (id, referral_code)
      values ('00000000-0000-0000-0000-000000000001', 'INVITER');
    `)
    await db.exec(await readFile(new URL('../supabase/migrations/202611240002_referral_required.sql', import.meta.url), 'utf8'))
    await db.exec(await readFile(new URL('../supabase/migrations/202612280003_optional_signup_referral.sql', import.meta.url), 'utf8'))
    await db.exec(`create trigger on_auth_user_created after insert on auth.users for each row execute function public.handle_new_user()`)

    await db.query(`insert into auth.users values ($1, $2::jsonb)`, [
      '00000000-0000-0000-0000-000000000002', JSON.stringify({ display_name: 'No inviter' }),
    ])
    await db.query(`insert into auth.users values ($1, $2::jsonb)`, [
      '00000000-0000-0000-0000-000000000003', JSON.stringify({ referral_code: '  inviter  ' }),
    ])
    await db.query(`insert into auth.users values ($1, $2::jsonb)`, [
      '00000000-0000-0000-0000-000000000004', JSON.stringify({ referral_code: '  ' }),
    ])
    await assert.rejects(db.query(`insert into auth.users values ($1, $2::jsonb)`, [
      '00000000-0000-0000-0000-000000000005', JSON.stringify({ referral_code: 'INVALID' }),
    ]), /Invalid referral code/)

    const profiles = await db.query(`select id, referred_by, length(referral_code) as code_length from public.profiles where id <> $1 order by id`, [
      '00000000-0000-0000-0000-000000000001',
    ])
    assert.deepEqual(profiles.rows, [
      { id: '00000000-0000-0000-0000-000000000002', referred_by: null, code_length: 12 },
      { id: '00000000-0000-0000-0000-000000000003', referred_by: '00000000-0000-0000-0000-000000000001', code_length: 12 },
      { id: '00000000-0000-0000-0000-000000000004', referred_by: null, code_length: 12 },
    ])
  } finally {
    await db.close()
  }
})
