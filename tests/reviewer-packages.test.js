import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { PGlite } from '@electric-sql/pglite'

test('higher-value package migration adds tiers without changing existing packages', async () => {
  const db = new PGlite()
  try {
    await db.exec(`
      create table public.plans (amount_usd numeric(18,2) unique not null, daily_task_limit integer not null,
        daily_reward_usd numeric(18,6), term_days integer not null, active boolean not null,
        available_for_purchase boolean not null default true);
      insert into public.plans values (800, 7, 9, 180, true, false);
    `)
    const migration = await readFile(new URL('../supabase/migrations/202612090001_higher_value_packages.sql', import.meta.url), 'utf8')
    await db.exec(migration)
    await db.exec(migration)
    const { rows } = await db.query('select amount_usd::int as amount, daily_task_limit as tasks, daily_reward_usd::int as reward, term_days as term, available_for_purchase as available from public.plans order by amount_usd')
    assert.deepEqual(rows, [
      { amount: 800, tasks: 7, reward: 9, term: 180, available: false },
      { amount: 1000, tasks: 10, reward: 40, term: 365, available: true },
      { amount: 1500, tasks: 10, reward: 60, term: 365, available: true },
      { amount: 2000, tasks: 10, reward: 80, term: 365, available: true },
      { amount: 2500, tasks: 10, reward: 100, term: 365, available: true },
      { amount: 5000, tasks: 10, reward: 200, term: 365, available: true },
    ])
    await db.exec('delete from public.plans where amount_usd = 800')
    await db.exec(migration)
    assert.deepEqual((await db.query('select daily_task_limit as tasks, daily_reward_usd::int as reward, term_days as term, available_for_purchase as available from public.plans where amount_usd = 800')).rows[0],
      { tasks: 10, reward: 32, term: 365, available: true })
  } finally { await db.close() }
})

test('reviewers manage package rewards and remove packages without disabling existing purchases', async () => {
  const db = new PGlite()
  try {
    await db.exec(`
      create role anon; create role authenticated;
      create schema auth;
      create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('test.uid', true), '')::uuid $$;
      create function public.is_transaction_reviewer() returns boolean language sql stable as $$ select coalesce(current_setting('test.reviewer', true) = 'yes', false) $$;
      create table public.plans (id uuid primary key default gen_random_uuid(), amount_usd numeric(18,2) unique not null, daily_task_limit integer not null, daily_reward_usd numeric(18,6), term_days integer not null, active boolean not null);
      create table public.profiles (id uuid primary key);
      create table public.user_packages (id uuid primary key default gen_random_uuid(), user_id uuid, plan_id uuid, status text, starts_at timestamptz, ends_at timestamptz);
      create table public.ledger_entries (user_id uuid, entry_type text, amount_usd numeric, status text, reference text);
      create function public.available_wallet_balance(uuid) returns numeric language sql as $$ select 1000 $$;
      select set_config('test.uid', '00000000-0000-0000-0000-000000000001', false);
      insert into public.profiles values ('00000000-0000-0000-0000-000000000001');
    `)
    await db.exec(await readFile(new URL('../supabase/migrations/202612040001_reviewer_packages.sql', import.meta.url), 'utf8'))
    const save = (id, amount = 25, limit = 5, reward = 0.5, term = 365) => db.query('select public.save_reviewer_package($1,$2,$3,$4,$5) as id', [id, amount, limit, reward, term])
    await assert.rejects(save(null), /Reviewer access/)
    await db.exec("select set_config('test.reviewer', 'yes', false)")
    await assert.rejects(save(null, 25, 5, 0), /valid price/)
    const id = (await save(null)).rows[0].id
    await db.query('select public.purchase_package($1)', [id])
    await save(id, 25, 5, 0.75)
    assert.equal((await db.query('select daily_reward_usd::text as reward from public.plans where id = $1', [id])).rows[0].reward, '3.750000')
    await db.query('select public.remove_reviewer_package($1)', [id])
    assert.deepEqual((await db.query('select active, available_for_purchase from public.plans where id = $1', [id])).rows[0], { active: true, available_for_purchase: false })
    assert.equal((await db.query('select count(*)::int as count from public.user_packages where plan_id = $1', [id])).rows[0].count, 1)
    await assert.rejects(db.query('select public.purchase_package($1)', [id]), /not available/)
    await db.exec("select set_config('test.reviewer', 'no', false)")
    await assert.rejects(db.query('select public.remove_reviewer_package($1)', [id]), /Reviewer access/)
    assert.equal((await db.query("select has_function_privilege('anon', 'public.save_reviewer_package(uuid,numeric,integer,numeric,integer)', 'execute') as allowed")).rows[0].allowed, false)
  } finally { await db.close() }
})