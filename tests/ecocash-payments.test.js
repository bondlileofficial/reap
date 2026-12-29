import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { PGlite } from '@electric-sql/pglite'

test('reviewers manage EcoCash accounts and agents and assign EcoCash withdrawals', async () => {
  const db = new PGlite()
  const reviewer = '10000000-0000-0000-0000-000000000001'
  const user = '10000000-0000-0000-0000-000000000002'
  try {
    await db.exec(`
      create role anon;
      create role authenticated;
      create schema auth;
      create schema storage;
      create table auth.users (id uuid primary key, email text);
      create function auth.uid() returns uuid language sql stable as $$
        select nullif(current_setting('test.uid', true), '')::uuid
      $$;
      create table storage.objects (bucket_id text, name text);
      create table public.profiles (id uuid primary key);
      create table public.transaction_review_admins (user_id uuid primary key);
      create table public.deposit_requests (
        id uuid primary key default gen_random_uuid(),
        user_id uuid not null,
        amount_usd numeric(18, 2) not null,
        asset text not null default 'USDT' check (asset = 'USDT'),
        network text not null check (network in ('TRC20', 'BEP20')),
        status text not null default 'pending',
        provider_reference text unique,
        proof_path text,
        created_at timestamptz not null default now()
      );
      create table public.withdrawal_requests (
        id uuid primary key default gen_random_uuid(),
        user_id uuid not null,
        amount_usd numeric(18, 2) not null,
        asset text not null default 'USDT',
        network text not null check (network in ('TRC20', 'BEP20')),
        destination_address text not null check (length(trim(destination_address)) between 20 and 128),
        status text not null default 'pending',
        fee_usd numeric(18, 2) not null default 0,
        payout_usd numeric(18, 2) not null default 0,
        provider_reference text unique,
        created_at timestamptz not null default now()
      );
      create or replace function public.is_transaction_reviewer() returns boolean
      language sql stable as $$
        select exists (
          select 1 from public.transaction_review_admins where user_id = auth.uid()
        )
      $$;
      create or replace function public.available_wallet_balance(uuid) returns numeric
      language sql stable as $$ select 100::numeric $$;
      create or replace function public.get_my_qualifying_referral_count() returns bigint
      language sql stable as $$ select 0::bigint $$;
      insert into auth.users (id, email) values
        ('10000000-0000-0000-0000-000000000001', 'reviewer@example.test'),
        ('10000000-0000-0000-0000-000000000002', 'user@example.test');
      insert into public.profiles (id) values
        ('10000000-0000-0000-0000-000000000001'),
        ('10000000-0000-0000-0000-000000000002');
      insert into public.transaction_review_admins (user_id)
        values ('10000000-0000-0000-0000-000000000001');
    `)

    await db.exec(await readFile(
      new URL('../supabase/migrations/202612030001_ecocash_payments.sql', import.meta.url),
      'utf8',
    ))
    await db.exec(await readFile(
      new URL('../supabase/migrations/202612280001_remove_withdrawal_referral_requirement.sql', import.meta.url),
      'utf8',
    ))
    await db.exec(await readFile(
      new URL('../supabase/migrations/202612280002_lower_withdrawal_minimum.sql', import.meta.url),
      'utf8',
    ))

    await db.query(`select set_config('test.uid', $1, false)`, [user])
    await assert.rejects(
      db.query(`select public.save_ecocash_deposit_account(null, 'Merchant', '0772000000', true)`),
      /not authorized/,
    )

    await db.query(`select set_config('test.uid', $1, false)`, [reviewer])
    const firstAccount = await db.query(`
      select public.save_ecocash_deposit_account(null, 'First Merchant', '077 200 0000', true) as id
    `)
    const secondAccount = await db.query(`
      select public.save_ecocash_deposit_account(null, 'Second Merchant', '+263 77 200 0001', true) as id
    `)
    const accounts = await db.query(`
      select account_name, phone_number, active
      from public.ecocash_deposit_accounts
      order by account_name
    `)
    assert.deepEqual(accounts.rows, [
      { account_name: 'First Merchant', phone_number: '0772000000', active: false },
      { account_name: 'Second Merchant', phone_number: '+263772000001', active: true },
    ])

    const agent = await db.query(`
      select public.save_withdrawal_agent(null, 'Pay Agent', '077 300 0000', true) as id
    `)

    await db.query(`select set_config('test.uid', $1, false)`, [user])
    await db.query(`insert into storage.objects (bucket_id, name) values ('deposit-proofs', $1)`, [
      `${user}/10000000-0000-4000-8000-000000000001.png`,
    ])
    const deposit = await db.query(`
      select public.request_deposit(12.50, 'ECOCASH', null, $1) as id
    `, [`${user}/10000000-0000-4000-8000-000000000001.png`])
    const savedDeposit = await db.query(`
      select network, asset, ecocash_account_id
      from public.deposit_requests
      where id = $1
    `, [deposit.rows[0].id])
    assert.deepEqual(savedDeposit.rows, [{
      network: 'ECOCASH',
      asset: 'USD',
      ecocash_account_id: secondAccount.rows[0].id,
    }])

    const withdrawal = await db.query(`
      select public.request_withdrawal(2, 'ECOCASH', '077 400 0000') as id
    `)
    await assert.rejects(
      db.query(`select public.request_withdrawal(101, 'ECOCASH', '077 400 0000')`),
      /exceeds your available balance/,
    )
    const savedWithdrawal = await db.query(`
      select fee_usd::text, payout_usd::text from public.withdrawal_requests where id = $1
    `, [withdrawal.rows[0].id])
    assert.deepEqual(savedWithdrawal.rows, [{ fee_usd: '0.10', payout_usd: '1.90' }])
    await assert.rejects(
      db.query(`update public.withdrawal_requests set status = 'paid' where id = $1`, [withdrawal.rows[0].id]),
      /Assign an active withdrawal agent/,
    )

    await db.query(`select set_config('test.uid', $1, false)`, [reviewer])
    await db.query(`select public.assign_withdrawal_agent($1, $2)`, [
      withdrawal.rows[0].id,
      agent.rows[0].id,
    ])
    const assigned = await db.query(`
      select status, destination_address, assigned_agent_id
      from public.withdrawal_requests
      where id = $1
    `, [withdrawal.rows[0].id])
    assert.deepEqual(assigned.rows, [{
      status: 'processing',
      destination_address: '0774000000',
      assigned_agent_id: agent.rows[0].id,
    }])
    await db.query(`
      update public.withdrawal_agents set active = false where id = $1
    `, [agent.rows[0].id])
    await assert.rejects(
      db.query(`update public.withdrawal_requests set status = 'paid' where id = $1`, [withdrawal.rows[0].id]),
      /active withdrawal agent/,
    )
    await db.query(`
      update public.withdrawal_agents set active = true where id = $1
    `, [agent.rows[0].id])
    await db.query(`update public.withdrawal_requests set status = 'paid' where id = $1`, [withdrawal.rows[0].id])

    assert.ok(firstAccount.rows[0].id)
  } finally {
    await db.close()
  }
})
