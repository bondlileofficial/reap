import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { PGlite } from '@electric-sql/pglite'

const uuid = (n) => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`

test('weekly rewards apply cutoff, tiers, retry safety and notifications', async () => {
  const db = new PGlite()
  try {
    await db.exec(`
      create role anon;
      create role authenticated;
      create function public.test_clock() returns timestamptz language sql stable
        as $$ select current_setting('test.clock')::timestamptz $$;
      select set_config('test.clock', '2026-11-30 10:00:00+00', false);
      create table public.profiles (
        id uuid primary key, referred_by uuid references public.profiles(id),
        created_at timestamptz not null default public.test_clock()
      );
      create table public.deposit_requests (
        id uuid primary key default gen_random_uuid(), user_id uuid not null,
        amount_usd numeric not null, status text not null
      );
      create table public.ledger_entries (
        id uuid primary key default gen_random_uuid(), user_id uuid not null,
        entry_type text not null, amount_usd numeric not null, status text not null,
        reference text unique, created_at timestamptz not null default public.test_clock()
      );
      create table public.notifications (
        id uuid primary key default gen_random_uuid(), user_id uuid not null,
        kind text not null constraint notifications_kind_check
          check (kind in ('support_message', 'community_message', 'task_reward', 'referral_commission', 'deposit_approved', 'withdrawal_paid')),
        source_id uuid not null, title text not null, body text not null,
        unique (user_id, kind, source_id)
      );
    `)
    const migration = await readFile(new URL('../supabase/migrations/202611300008_weekly_referral_rewards.sql', import.meta.url), 'utf8')
    await db.exec(migration.replaceAll('clock_timestamp()', 'public.test_clock()'))
    await db.exec(`create trigger notify_earning after insert or update of status on public.ledger_entries
      for each row execute function public.notify_earning()`)

    for (let owner = 1; owner <= 7; owner++) {
      await db.query('insert into public.profiles (id) values ($1)', [uuid(owner)])
    }
    let id = 100
    for (const [owner, count] of [[1, 4], [2, 5], [3, 10], [4, 20], [5, 9], [6, 19], [7, 21]]) {
      for (let i = 0; i < count; i++) {
        await db.query('insert into public.profiles (id, referred_by) values ($1, $2)', [uuid(id), uuid(owner)])
        await db.query("insert into public.deposit_requests (user_id, amount_usd, status) values ($1, 5, 'confirmed')", [uuid(id)])
        id++
      }
    }
    await db.query('insert into public.profiles (id, referred_by) values ($1, $2)', [uuid(id), uuid(1)])
    await db.query("insert into public.deposit_requests (user_id, amount_usd, status) values ($1, 5, 'pending')", [uuid(id)])
    await db.query('insert into public.profiles (id, referred_by) values ($1, $2)', [uuid(id + 1), uuid(100)])
    await db.query("insert into public.deposit_requests (user_id, amount_usd, status) values ($1, 50, 'confirmed')", [uuid(id + 1)])
    await db.query('insert into public.profiles (id, referred_by) values ($1, $2)', [uuid(id + 2), uuid(1)])
    await db.query("insert into public.deposit_requests (user_id, amount_usd, status) values ($1, 2, 'confirmed'), ($1, 2.99, 'confirmed'), ($1, 10, 'rejected')", [uuid(id + 2)])

    await db.exec("select set_config('test.clock', '2026-12-04 08:29:59+00', false)")
    assert.equal((await db.query('select public.process_weekly_referral_rewards() as count')).rows[0].count, 0)
    await db.exec("select set_config('test.clock', '2026-12-04 08:30:01+00', false)")
    await db.query("update public.deposit_requests set status = 'confirmed' where user_id = $1", [uuid(id)])
    assert.equal((await db.query('select public.process_weekly_referral_rewards() as count')).rows[0].count, 1)
    const first = await db.query("select user_id, amount_usd::int as amount from public.ledger_entries order by user_id")
    assert.deepEqual(first.rows, [
      { user_id: uuid(2), amount: 5 }, { user_id: uuid(3), amount: 10 }, { user_id: uuid(4), amount: 20 },
      { user_id: uuid(5), amount: 5 }, { user_id: uuid(6), amount: 10 }, { user_id: uuid(7), amount: 20 },
    ])
    assert.equal((await db.query('select count(*)::int as count from public.notifications where kind = $1', ['weekly_referral_reward'])).rows[0].count, 6)
    assert.equal((await db.query('select public.process_weekly_referral_rewards() as count')).rows[0].count, 0)

    await db.exec("select set_config('test.clock', '2026-12-18 08:31:00+00', false)")
    assert.equal((await db.query('select public.process_weekly_referral_rewards() as count')).rows[0].count, 2)
    const totals = await db.query('select user_id, count(*)::int as count, sum(amount_usd)::int as amount from public.ledger_entries group by user_id order by user_id')
    assert.deepEqual(totals.rows, [
      { user_id: uuid(1), count: 2, amount: 10 }, { user_id: uuid(2), count: 3, amount: 15 },
      { user_id: uuid(3), count: 3, amount: 30 }, { user_id: uuid(4), count: 3, amount: 60 },
      { user_id: uuid(5), count: 3, amount: 15 }, { user_id: uuid(6), count: 3, amount: 30 },
      { user_id: uuid(7), count: 3, amount: 60 },
    ])
    assert.equal((await db.query('select count(*)::int as count from public.weekly_referral_reward_runs')).rows[0].count, 3)
    const privileges = await db.query(`select
      has_function_privilege('anon', 'public.process_weekly_referral_rewards()', 'execute') as anon_allowed,
      has_function_privilege('authenticated', 'public.process_weekly_referral_rewards()', 'execute') as user_allowed`)
    assert.deepEqual(privileges.rows[0], { anon_allowed: false, user_allowed: false })
  } finally {
    await db.close()
  }
})

test('migration refuses installation after the first payout cutoff', async () => {
  const db = new PGlite()
  try {
    await db.exec(`create function public.test_clock() returns timestamptz language sql stable
      as $$ select '2026-12-04 08:30:00+00'::timestamptz $$`)
    const migration = await readFile(new URL('../supabase/migrations/202611300008_weekly_referral_rewards.sql', import.meta.url), 'utf8')
    await assert.rejects(db.exec(migration.replaceAll('clock_timestamp()', 'public.test_clock()')), /installed before the first payout/)
  } finally {
    await db.close()
  }
})
