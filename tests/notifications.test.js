import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { PGlite } from '@electric-sql/pglite'

const agent = '00000000-0000-0000-0000-000000000001'
const alice = '00000000-0000-0000-0000-000000000002'
const bob = '00000000-0000-0000-0000-000000000003'
const outsider = '00000000-0000-0000-0000-000000000004'

test('notification triggers deliver only to recipients and preserve unread state', async () => {
  const db = new PGlite()
  try {
    await db.exec(`
      create role anon;
      create role authenticated;
      create schema auth;
      create table auth.users (id uuid primary key);
      create function auth.uid() returns uuid language sql stable
        as $$ select nullif(current_setting('test.uid', true), '')::uuid $$;
      create table public.chat_support_agent (user_id uuid primary key);
      create table public.chat_community_members (user_id uuid primary key);
      create table public.chat_messages (
        id uuid primary key default gen_random_uuid(), channel text, customer_id uuid, sender_id uuid
      );
      create table public.ledger_entries (
        id uuid primary key default gen_random_uuid(), user_id uuid, entry_type text, status text, amount_usd numeric(18,6)
      );
      create table public.deposit_requests (
        id uuid primary key default gen_random_uuid(), user_id uuid, status text, amount_usd numeric(18,2)
      );
      create table public.withdrawal_requests (
        id uuid primary key default gen_random_uuid(), user_id uuid, status text, amount_usd numeric(18,2)
      );
      grant usage on schema auth to authenticated;
      grant execute on function auth.uid() to authenticated;
    `)
    await db.exec(await readFile(new URL('../supabase/migrations/202611300003_notifications.sql', import.meta.url), 'utf8'))
    await db.query(`insert into auth.users values ($1), ($2), ($3), ($4)`, [agent, alice, bob, outsider])
    await db.query(`insert into public.chat_support_agent values ($1)`, [agent])
    await db.query(`insert into public.chat_community_members values ($1), ($2), ($3)`, [agent, alice, bob])
    await db.query(`
      insert into public.chat_messages (channel, customer_id, sender_id) values
        ('support', $1, $1), ('support', $1, $2), ('community', null, $1)
    `, [alice, agent])
    await db.query(`
      insert into public.ledger_entries (user_id, entry_type, status, amount_usd) values
        ($1, 'task_reward', 'confirmed', 0.125), ($1, 'referral_commission', 'pending', 2),
        ($1, 'deposit', 'confirmed', 5), ($1, 'withdrawal', 'confirmed', 5)
    `, [alice])
    await db.exec(`update public.ledger_entries set status = 'confirmed' where entry_type = 'referral_commission'`)
    await db.exec(`update public.ledger_entries set status = 'confirmed' where entry_type = 'referral_commission'`)
    await db.query(`insert into public.deposit_requests (user_id, status, amount_usd) values ($1, 'pending', 10)`, [alice])
    await db.query(`insert into public.withdrawal_requests (user_id, status, amount_usd) values ($1, 'processing', 5)`, [alice])
    assert.equal((await db.query(`select count(*)::int as count from public.notifications where kind in ('deposit_approved', 'withdrawal_paid')`)).rows[0].count, 0)
    await db.exec(`
      update public.deposit_requests set status = 'confirmed';
      update public.deposit_requests set status = 'confirmed';
      update public.withdrawal_requests set status = 'paid';
      update public.withdrawal_requests set status = 'paid';
    `)
    const totals = await db.query(`select user_id, kind, count(*)::int as count from public.notifications group by user_id, kind order by user_id, kind`)
    assert.deepEqual(totals.rows, [
      { user_id: agent, kind: 'community_message', count: 1 },
      { user_id: agent, kind: 'support_message', count: 1 },
      { user_id: alice, kind: 'deposit_approved', count: 1 },
      { user_id: alice, kind: 'referral_commission', count: 1 },
      { user_id: alice, kind: 'support_message', count: 1 },
      { user_id: alice, kind: 'task_reward', count: 1 },
      { user_id: alice, kind: 'withdrawal_paid', count: 1 },
      { user_id: bob, kind: 'community_message', count: 1 },
    ])
    const supportRoute = await db.query(`select customer_id from public.notifications where user_id = $1 and kind = 'support_message'`, [agent])
    assert.deepEqual(supportRoute.rows, [{ customer_id: alice }])
    await db.exec('set role authenticated')
    await db.query(`select set_config('test.uid', $1, false)`, [alice])
    const aliceItems = await db.query(`select id, kind, customer_id, read_at from public.notifications`)
    assert.equal(aliceItems.rows.length, 5)
    assert.ok(aliceItems.rows.every((row) => row.customer_id === null && row.read_at === null))
    const messageCount = await db.query(`select count(*)::int as count from public.notifications where read_at is null and kind in ('support_message', 'community_message')`)
    assert.equal(messageCount.rows[0].count, 1)
    const aliceMessage = (await db.query(`select source_id from public.notifications where kind = 'support_message'`)).rows[0].source_id
    const earningSource = (await db.query(`select source_id from public.notifications where kind = 'task_reward'`)).rows[0].source_id
    assert.equal((await db.query(`select public.mark_chat_notifications_read(array[$1]::uuid[]) as marked`, [earningSource])).rows[0].marked, 0)
    await db.query(`select public.mark_chat_notifications_read(array[$1]::uuid[])`, [aliceMessage])
    assert.equal((await db.query(`select count(*)::int as count from public.notifications where read_at is null and kind in ('support_message', 'community_message')`)).rows[0].count, 0)
    assert.equal((await db.query(`select count(*)::int as count from public.notifications where read_at is null`)).rows[0].count, 4)
    await assert.rejects(db.query(`insert into public.notifications (user_id, kind, source_id, title, body) values ($1, 'task_reward', $2, 'fake', 'fake')`, [alice, bob]), /permission denied/)
    const notificationId = aliceItems.rows.find((row) => row.kind === 'task_reward').id
    await db.query(`select public.mark_notification_read($1)`, [notificationId])
    assert.equal((await db.query(`select count(*)::int as count from public.notifications where read_at is not null`)).rows[0].count, 2)
    await db.query(`select set_config('test.uid', $1, false)`, [bob])
    await assert.rejects(db.query(`select public.mark_notification_read($1)`, [notificationId]), /Notification not found/)
    assert.equal((await db.query(`select count(*)::int as count from public.notifications`)).rows[0].count, 1)
    assert.equal((await db.query(`select public.mark_chat_notifications_read(array[$1]::uuid[]) as marked`, [aliceMessage])).rows[0].marked, 0)
    await db.query(`select public.mark_all_notifications_read()`)
    await db.query(`select set_config('test.uid', $1, false)`, [alice])
    assert.equal((await db.query(`select count(*)::int as count from public.notifications where read_at is null`)).rows[0].count, 3)
    await db.query(`select public.mark_all_notifications_read()`)
    assert.equal((await db.query(`select count(*)::int as count from public.notifications where read_at is null`)).rows[0].count, 0)
    await db.query(`select set_config('test.uid', $1, false)`, [agent])
    const agentItems = await db.query(`select kind, source_id from public.notifications order by kind`)
    const supportMessage = agentItems.rows.find((row) => row.kind === 'support_message').source_id
    assert.equal((await db.query(`select public.mark_chat_notifications_read(array[$1]::uuid[]) as marked`, [supportMessage])).rows[0].marked, 1)
    assert.deepEqual((await db.query(`select kind from public.notifications where read_at is null`)).rows, [{ kind: 'community_message' }])
    await assert.rejects(db.query(`select public.mark_chat_notifications_read(array_fill($1::uuid, array[101]))`, [supportMessage]), /at most 100/)
    await db.exec('reset role')
    await db.query(`insert into public.chat_messages (channel, customer_id, sender_id)
      select 'support', $1::uuid, $1::uuid from generate_series(1, 105)`, [bob])
    await db.exec('set role authenticated')
    assert.equal((await db.query(`select count(*)::int as count from public.notifications where read_at is null and kind in ('support_message', 'community_message')`)).rows[0].count, 106)
    const page = await db.query(`select source_id from public.notifications where kind = 'support_message' and read_at is null limit 100`)
    assert.equal((await db.query(`select public.mark_chat_notifications_read($1::uuid[]) as marked`, [page.rows.map((row) => row.source_id)])).rows[0].marked, 100)
    assert.equal((await db.query(`select count(*)::int as count from public.notifications where read_at is null and kind in ('support_message', 'community_message')`)).rows[0].count, 6)
    await db.query(`select set_config('test.uid', $1, false)`, [outsider])
    assert.equal((await db.query(`select count(*)::int as count from public.notifications`)).rows[0].count, 0)
    const permissions = await db.query(`select has_function_privilege('anon', 'public.mark_all_notifications_read()', 'execute') as allowed`)
    assert.equal(permissions.rows[0].allowed, false)
    assert.equal((await db.query(`select has_function_privilege('anon', 'public.mark_chat_notifications_read(uuid[])', 'execute') as allowed`)).rows[0].allowed, false)
  } finally {
    await db.close()
  }
})
