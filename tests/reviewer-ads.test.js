import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { PGlite } from '@electric-sql/pglite'

const reviewer = '00000000-0000-0000-0000-000000000001'
const user = '00000000-0000-0000-0000-000000000002'

test('reviewer ads enforce permissions, scheduling, overlap and deposit bonus rules', async () => {
  const db = new PGlite()
  try {
    await db.exec(`
      create role anon; create role authenticated;
      create schema auth;
      create table auth.users (id uuid primary key);
      create function auth.uid() returns uuid language sql stable as $$
        select nullif(current_setting('test.uid', true), '')::uuid
      $$;
      create function public.test_clock() returns timestamptz language sql stable as $$
        select current_setting('test.clock')::timestamptz
      $$;
      create function public.is_transaction_reviewer() returns boolean language sql stable as $$
        select auth.uid() = '${reviewer}'::uuid
      $$;
      create table public.ledger_entries (
        id uuid primary key default gen_random_uuid(), user_id uuid, entry_type text,
        amount_usd numeric, status text, reference text unique
      );
      create table public.deposit_requests (
        id uuid primary key, user_id uuid, amount_usd numeric, status text, created_at timestamptz
      );
      insert into auth.users values ('${reviewer}'), ('${user}');
      select set_config('test.uid', '${reviewer}', false);
      select set_config('test.clock', '2026-12-03 08:00:00+00', false);
    `)
    const migration = await readFile(new URL('../supabase/migrations/202611300011_reviewer_ads.sql', import.meta.url), 'utf8')
    await db.exec(migration.replaceAll('clock_timestamp()', 'public.test_clock()').replaceAll('statement_timestamp()', 'public.test_clock()'))
    await db.exec(`create trigger promotion after update of status on public.deposit_requests
      for each row execute function public.award_deposit_promotion()`)
    const save = (id, title, kind, start, end, rate, minimum) => db.query(
      'select public.save_reviewer_ad($1,$2,$3,$4,$5,$6,$7,$8) as id',
      [id, title, 'Offer details', kind, start, end, rate, minimum],
    )
    await assert.rejects(save(null, 'Overlap old', 'deposit_bonus', '2026-12-03 08:15+00', '2026-12-03 10:00+00', 10, 5), /existing 25%/)
    const ad = (await save(null, 'New bonus', 'deposit_bonus', '2026-12-03 08:30+00', '2026-12-05 08:00+00', 10, 10)).rows[0].id
    await assert.rejects(save(null, 'Overlap', 'deposit_bonus', '2026-12-04 00:00+00', '2026-12-06 00:00+00', 5, 5), /cannot overlap/)
    await save(null, 'Notice', 'announcement', '2026-12-03 08:30+00', '2026-12-05 08:00+00', null, null)
    assert.equal((await db.query('select * from public.list_active_ads()')).rows.length, 0)
    await db.query("select set_config('test.uid', $1, false)", [user])
    await assert.rejects(save(null, 'Forbidden', 'announcement', '2026-12-03 08:30+00', '2026-12-05 08:00+00', null, null), /Reviewer access/)
    await assert.rejects(db.query('select * from public.list_reviewer_ads()'), /Reviewer access/)
    const privileges = (await db.query(`select
      has_table_privilege('authenticated','public.reviewer_ads','select') as direct_read,
      has_function_privilege('anon','public.save_reviewer_ad(uuid,text,text,text,timestamptz,timestamptz,numeric,numeric)','execute') as anon_write`)).rows[0]
    assert.deepEqual(privileges, { direct_read: false, anon_write: false })
    await db.exec("select set_config('test.clock', '2026-12-03 08:30:00+00', false)")
    assert.equal((await db.query('select * from public.list_active_ads()')).rows.length, 2)
    await db.query(`insert into public.deposit_requests values
      ('10000000-0000-0000-0000-000000000001', $1, 10, 'pending', '2026-12-03 08:30+00'),
      ('10000000-0000-0000-0000-000000000002', $1, 20, 'pending', '2026-12-02 08:00+00'),
      ('10000000-0000-0000-0000-000000000003', $1, 9.99, 'pending', '2026-12-03 08:30+00'),
      ('10000000-0000-0000-0000-000000000004', $1, 10, 'pending', '2026-12-03 08:30+00')`, [user])
    await db.exec("update public.deposit_requests set status = 'confirmed' where id <> '10000000-0000-0000-0000-000000000004'")
    assert.deepEqual((await db.query('select reference, amount_usd::text as amount from public.ledger_entries order by reference')).rows, [
      { reference: 'deposit-promotion:10000000-0000-0000-0000-000000000001', amount: '1.00' },
      { reference: 'deposit-promotion:10000000-0000-0000-0000-000000000002', amount: '5.00' },
    ])
    await db.query("select set_config('test.uid', $1, false)", [reviewer])
    await save(ad, 'Updated', 'deposit_bonus', '2026-12-03 08:30+00', '2026-12-05 08:00+00', 20, 5)
    await db.exec("update public.deposit_requests set status = 'confirmed' where id = '10000000-0000-0000-0000-000000000004'")
    assert.equal((await db.query("select amount_usd::text as amount from public.ledger_entries where reference like '%000004'")).rows[0].amount, '2.00')
    assert.equal((await db.query('select count(*)::int as n from public.reviewer_ad_history where ad_id=$1', [ad])).rows[0].n, 2)
    await db.query('select public.cancel_reviewer_ad($1)', [ad])
    assert.equal((await db.query('select * from public.list_active_ads()')).rows.length, 1)
    assert.equal((await db.query('select count(*)::int as n from public.ledger_entries')).rows[0].n, 3)
    assert.deepEqual((await db.query('select bonus_percent::text as rate, bonus_amount::text as amount from public.reviewer_ad_awards order by deposit_request_id')).rows, [
      { rate: '10.00', amount: '1.00' },
      { rate: '20.00', amount: '2.00' },
    ])
    await db.query(`insert into public.deposit_requests values
      ('10000000-0000-0000-0000-000000000005', $1, 10, 'pending', '2026-12-03 08:30+00'),
      ('10000000-0000-0000-0000-000000000006', $1, 50, 'pending', '2026-11-27 07:00+00'),
      ('10000000-0000-0000-0000-000000000007', $1, 50, 'pending', '2026-12-03 08:30+00'),
      ('10000000-0000-0000-0000-000000000008', $1, 5, 'pending', '2026-12-03 08:30+00'),
      ('10000000-0000-0000-0000-000000000009', $1, 5, 'pending', '2026-12-03 08:30+00')`, [user])
    await db.exec("update public.deposit_requests set status = 'confirmed' where id in ('10000000-0000-0000-0000-000000000005', '10000000-0000-0000-0000-000000000006')")
    assert.equal((await db.query("select count(*)::int as n from public.ledger_entries where reference like '%000005'")).rows[0].n, 0)
    assert.equal((await db.query("select amount_usd::text as amount from public.ledger_entries where reference like '%000006'")).rows[0].amount, '25.00')
    await save(null, 'Small bonus', 'deposit_bonus', '2026-12-03 08:30+00', '2026-12-03 09:00+00', 0.01, 5)
    await db.exec("update public.deposit_requests set status = 'confirmed' where id = '10000000-0000-0000-0000-000000000007'")
    assert.equal((await db.query("select amount_usd::text as amount from public.ledger_entries where reference like '%000007'")).rows[0].amount, '0.01')
    await db.exec("update public.deposit_requests set status = 'pending' where id = '10000000-0000-0000-0000-000000000007'; update public.deposit_requests set status = 'confirmed' where id = '10000000-0000-0000-0000-000000000007'")
    assert.equal((await db.query("select count(*)::int as n from public.ledger_entries where reference like '%000007'")).rows[0].n, 1)
    await db.exec("update public.deposit_requests set status = 'confirmed' where id = '10000000-0000-0000-0000-000000000009'")
    assert.equal((await db.query("select count(*)::int as n from public.ledger_entries where reference like '%000009'")).rows[0].n, 0)
    await db.exec("select set_config('test.clock', '2026-12-03 09:00:00+00', false); update public.deposit_requests set status = 'confirmed' where id = '10000000-0000-0000-0000-000000000008'")
    assert.equal((await db.query("select count(*)::int as n from public.ledger_entries where reference like '%000008'")).rows[0].n, 0)
  } finally { await db.close() }
})
