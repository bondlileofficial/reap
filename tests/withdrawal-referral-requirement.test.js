import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { PGlite } from '@electric-sql/pglite'

const user = '00000000-0000-0000-0000-000000000001'
const directReferrals = Array.from({ length: 6 }, (_, index) =>
  `00000000-0000-0000-0000-00000000000${index + 2}`)
const indirectReferral = '00000000-0000-0000-0000-000000000008'

test('withdrawals require five direct referrals with at least $5 in confirmed deposits each', async () => {
  const db = new PGlite()
  try {
    await db.exec(`
      create role anon;
      create role authenticated;
      create schema auth;
      create table auth.users (id uuid primary key);
      create function auth.uid() returns uuid language sql stable
        as $$ select nullif(current_setting('test.uid', true), '')::uuid $$;
      create table public.profiles (
        id uuid primary key,
        referred_by uuid references public.profiles(id)
      );
      create table public.deposit_requests (
        id uuid primary key,
        user_id uuid not null references auth.users(id),
        amount_usd numeric(18, 2) not null,
        status text not null
      );
      create table public.ledger_entries (
        id uuid primary key default gen_random_uuid(),
        user_id uuid not null references auth.users(id),
        entry_type text not null,
        amount_usd numeric(18, 6) not null,
        status text not null
      );
      create table public.withdrawal_requests (
        id uuid primary key default gen_random_uuid(),
        user_id uuid not null references auth.users(id),
        amount_usd numeric(18, 2) not null,
        asset text not null,
        network text not null,
        destination_address text not null,
        status text not null,
        provider_reference text unique
      );
    `)
    await db.exec(await readFile(new URL('../supabase/migrations/202611240001_withdrawal_requests.sql', import.meta.url), 'utf8'))
    const walletMigration = await readFile(new URL('../supabase/migrations/202611240009_wallet_package_purchases.sql', import.meta.url), 'utf8')
    for (const functionName of ['confirmed_wallet_balance', 'available_wallet_balance', 'request_withdrawal']) {
      const definition = walletMigration.match(new RegExp(`create or replace function public\\.${functionName}\\([\\s\\S]*?\\n\\$\\$;`))
      assert.ok(definition)
      await db.exec(definition[0])
    }
    await db.exec(await readFile(new URL('../supabase/migrations/202611300001_withdrawal_referral_requirement.sql', import.meta.url), 'utf8'))

    await db.query(`insert into auth.users (id) values ($1), ($2), ($3), ($4), ($5), ($6), ($7), ($8)`, [
      user, ...directReferrals, indirectReferral,
    ])
    await db.query(`insert into public.profiles (id, referred_by) values ($1, null)`, [user])
    for (const referralId of directReferrals) {
      await db.query(`insert into public.profiles (id, referred_by) values ($1, $2)`, [referralId, user])
    }
    await db.query(`insert into public.profiles (id, referred_by) values ($1, $2)`, [indirectReferral, directReferrals[0]])

    await db.query(`
      insert into public.deposit_requests (id, user_id, amount_usd, status) values
      ('10000000-0000-0000-0000-000000000001', $1, 5, 'confirmed'),
      ('10000000-0000-0000-0000-000000000002', $2, 2, 'confirmed'),
      ('10000000-0000-0000-0000-000000000003', $2, 3, 'confirmed'),
      ('10000000-0000-0000-0000-000000000004', $3, 4.99, 'confirmed'),
      ('10000000-0000-0000-0000-000000000005', $3, 0.01, 'pending'),
      ('10000000-0000-0000-0000-000000000006', $4, 50, 'pending'),
      ('10000000-0000-0000-0000-000000000007', $5, 5, 'confirmed'),
      ('10000000-0000-0000-0000-000000000008', $6, 5, 'confirmed'),
      ('10000000-0000-0000-0000-000000000009', $7, 100, 'confirmed')
    `, [...directReferrals, indirectReferral])
    await db.query(`
      insert into public.ledger_entries (user_id, entry_type, amount_usd, status)
      values ($1, 'task_reward', 100, 'confirmed'),
             ($1, 'package_purchase', 94, 'confirmed')
    `, [user])
    await db.query(`select set_config('test.uid', $1, false)`, [user])

    const initialCount = await db.query(`select public.get_my_qualifying_referral_count()::int as count`)
    assert.equal(initialCount.rows[0].count, 4)
    await assert.rejects(
      db.query(`select public.request_withdrawal(5, 'TRC20', $1)`, ['T'.repeat(20)]),
      /You need 5 direct referrals/,
    )

    await db.query(`
      update public.deposit_requests set status = 'confirmed'
      where id = '10000000-0000-0000-0000-000000000005'
    `)
    const eligibleCount = await db.query(`select public.get_my_qualifying_referral_count()::int as count`)
    assert.equal(eligibleCount.rows[0].count, 5)

    await assert.rejects(
      db.query(`select public.request_withdrawal(7, 'TRC20', $1)`, ['T'.repeat(20)]),
      /exceeds your available balance/,
    )
    const request = await db.query(`select public.request_withdrawal(5, 'TRC20', $1) as id`, ['T'.repeat(20)])
    assert.ok(request.rows[0].id)
    const withdrawal = await db.query(`select status, fee_usd::text, payout_usd::text from public.withdrawal_requests`)
    assert.deepEqual(withdrawal.rows, [{ status: 'pending', fee_usd: '0.25', payout_usd: '4.75' }])
    await assert.rejects(
      db.query(`select public.request_withdrawal(5, 'TRC20', $1)`, ['T'.repeat(20)]),
      /exceeds your available balance/,
    )

    const privileges = await db.query(`
      select
        has_function_privilege('anon', 'public.get_my_qualifying_referral_count()', 'execute') as anon_allowed,
        has_function_privilege('authenticated', 'public.get_my_qualifying_referral_count()', 'execute') as authenticated_allowed
    `)
    assert.deepEqual(privileges.rows[0], { anon_allowed: false, authenticated_allowed: true })
  } finally {
    await db.close()
  }
})
