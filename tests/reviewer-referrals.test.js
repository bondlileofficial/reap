import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { PGlite } from '@electric-sql/pglite'

test('reviewers can list users and safely reassign referral relationships', async () => {
  const db = new PGlite()
  const [reviewer, first, second, third] = [1, 2, 3, 4].map((id) => `00000000-0000-0000-0000-${String(id).padStart(12, '0')}`)
  try {
    await db.exec(`
      create role anon; create role authenticated;
      create schema auth;
      create table auth.users (id uuid primary key, email text, banned_until timestamptz);
      create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('test.uid', true), '')::uuid $$;
      create function public.is_transaction_reviewer() returns boolean language sql stable as $$ select coalesce(current_setting('test.reviewer', true) = 'yes', false) $$;
      create table public.profiles (
        id uuid primary key references auth.users(id), display_name text, phone_number text,
        referral_code text not null, referred_by uuid references public.profiles(id), created_at timestamptz default now()
      );
      create table public.deposit_requests (user_id uuid references auth.users(id), amount_usd numeric(18,2), status text);
      create table public.ledger_entries (
        id uuid primary key, user_id uuid not null, entry_type text not null,
        amount_usd numeric(18, 6) not null, status text not null, reference text not null
      );
      create table public.notifications (
        id uuid primary key default gen_random_uuid(), user_id uuid not null, kind text not null,
        source_id uuid not null, title text not null, body text not null,
        constraint notifications_kind_check check (kind in ('support_message', 'community_message', 'task_reward', 'referral_commission', 'weekly_referral_reward', 'deposit_approved', 'withdrawal_paid', 'watch_reminder'))
      );
      insert into auth.users values
        ('${reviewer}', 'reviewer@example.test'), ('${first}', 'first@example.test'),
        ('${second}', 'second@example.test'), ('${third}', 'third@example.test');
      insert into public.profiles (id, display_name, referral_code, referred_by) values
        ('${reviewer}', 'Reviewer', 'REF001', null),
        ('${first}', 'First', 'REF002', '${reviewer}'),
        ('${second}', 'Second', 'REF003', '${first}'),
        ('${third}', 'Third', 'REF004', null);
      select set_config('test.uid', '${reviewer}', false);
    `)
    await db.exec(await readFile(new URL('../supabase/migrations/202612080001_reviewer_referral_management.sql', import.meta.url), 'utf8'))
    await db.exec(await readFile(new URL('../supabase/migrations/202612080002_reviewer_surprise_credits.sql', import.meta.url), 'utf8'))
    await db.exec(await readFile(new URL('../supabase/migrations/202612080003_reviewer_qualification_and_account_freeze.sql', import.meta.url), 'utf8'))

    await assert.rejects(db.query('select * from public.list_reviewer_referral_users()'), /Reviewer access/)
    await assert.rejects(db.query('select public.reassign_user_referrer($1, $2)', [third, reviewer]), /Reviewer access/)
    await db.exec("select set_config('test.reviewer', 'yes', false)")

    const listed = await db.query('select user_id, email, referrer_email, account_frozen from public.list_reviewer_referral_users()')
    assert.equal(listed.rows.length, 4)
    assert.equal(listed.rows.find((row) => row.user_id === second).referrer_email, 'first@example.test')

    await assert.rejects(db.query('select public.reassign_user_referrer($1, $2)', [first, second]), /referral cycle/)
    await assert.rejects(db.query('select public.reassign_user_referrer($1, $2)', [third, third]), /cannot refer themselves/)
    await db.query('select public.reassign_user_referrer($1, $2)', [second, third])
    assert.equal((await db.query('select referred_by from public.profiles where id = $1', [second])).rows[0].referred_by, third)
    assert.deepEqual((await db.query('select user_id, previous_referrer_id, new_referrer_id, reviewer_id from public.reviewer_referral_changes')).rows[0], {
      user_id: second, previous_referrer_id: first, new_referrer_id: third, reviewer_id: reviewer,
    })
    assert.equal((await db.query("select has_function_privilege('anon', 'public.list_reviewer_referral_users()', 'execute') as allowed")).rows[0].allowed, false)

    await db.exec("select set_config('test.reviewer', 'no', false)")
    await assert.rejects(db.query('select public.grant_reviewer_surprise_credit($1)', [third]), /Reviewer access/)
    await db.exec("select set_config('test.reviewer', 'yes', false)")
    const creditId = (await db.query('select public.grant_reviewer_surprise_credit($1) as id', [third])).rows[0].id
    const credit = (await db.query('select user_id, entry_type, amount_usd::text, status, reference from public.ledger_entries where id = $1', [creditId])).rows[0]
    assert.deepEqual(credit, {
      user_id: third,
      entry_type: 'adjustment',
      amount_usd: '5.000000',
      status: 'confirmed',
      reference: `reviewer-surprise:${creditId}`,
    })
    assert.deepEqual((await db.query('select user_id, reviewer_id, amount_usd::text from public.reviewer_surprise_credits where ledger_entry_id = $1', [creditId])).rows[0], {
      user_id: third,
      reviewer_id: reviewer,
      amount_usd: '5.00',
    })
    assert.deepEqual((await db.query('select kind, title, body from public.notifications where source_id = $1', [creditId])).rows[0], {
      kind: 'surprise_credit',
      title: 'A $5 surprise bonus arrived',
      body: 'A reviewer added $5.00 to your wallet.',
    })
    assert.equal((await db.query("select has_function_privilege('anon', 'public.grant_reviewer_surprise_credit(uuid)', 'execute') as allowed")).rows[0].allowed, false)

    await db.query('select public.grant_reviewer_surprise_credit($1)', [second])
    await db.query('select set_config(\'test.uid\', $1, false)', [third])
    assert.equal((await db.query('select public.get_my_qualifying_referral_count()::int as count')).rows[0].count, 1)

    await db.query('select set_config(\'test.uid\', $1, false)', [reviewer])
    await db.exec("select set_config('test.reviewer', 'no', false)")
    await assert.rejects(db.query('select public.set_reviewer_account_frozen($1, true)', [third]), /Reviewer access/)
    await db.exec("select set_config('test.reviewer', 'yes', false)")
    await assert.rejects(db.query('select public.set_reviewer_account_frozen($1, true)', [reviewer]), /own account/)
    await db.query("update auth.users set banned_until = '2030-01-01T00:00:00Z' where id = $1", [third])
    await db.query('select public.set_reviewer_account_frozen($1, true)', [third])
    assert.equal((await db.query('select account_frozen from public.profiles where id = $1', [third])).rows[0].account_frozen, true)
    assert.ok(new Date((await db.query('select banned_until from auth.users where id = $1', [third])).rows[0].banned_until) > new Date())
    await db.query('select public.set_reviewer_account_frozen($1, false)', [third])
    assert.equal((await db.query('select account_frozen from public.profiles where id = $1', [third])).rows[0].account_frozen, false)
    assert.equal((await db.query('select banned_until::text from auth.users where id = $1', [third])).rows[0].banned_until, '2030-01-01 00:00:00+00')
    assert.deepEqual((await db.query('select is_frozen, reviewer_id from public.reviewer_account_freeze_changes where user_id = $1 order by changed_at', [third])).rows.map((row) => row.is_frozen), [true, false])
  } finally {
    await db.close()
  }
})