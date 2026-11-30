import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'
import { PGlite } from '@electric-sql/pglite'
import { deliverPushBatch } from '../netlify/functions/send-push.mjs'

const user = '00000000-0000-0000-0000-000000000001'
const other = '00000000-0000-0000-0000-000000000002'
const endpoint = 'https://fcm.googleapis.com/fcm/send/example'

test('push subscriptions, delivery leases and reminders enforce access and timing', async () => {
  const db = new PGlite()
  try {
    await db.exec(`
      create role anon; create role authenticated; create role service_role;
      create schema auth;
      create table auth.users (id uuid primary key);
      create function auth.uid() returns uuid language sql stable as $$
        select nullif(current_setting('test.uid', true), '')::uuid
      $$;
      create function public.test_clock() returns timestamptz language sql stable as $$
        select current_setting('test.clock')::timestamptz
      $$;
      select set_config('test.clock', '2026-12-01 05:59:00+00', false);
      create table public.profiles (id uuid primary key);
      create table public.notifications (
        id uuid primary key default gen_random_uuid(), user_id uuid not null,
        kind text not null constraint notifications_kind_check check (kind in ('task_reward')),
        source_id uuid not null, title text not null, body text not null,
        unique (user_id, kind, source_id)
      );
      create table public.plans (id uuid primary key, active boolean, daily_task_limit integer);
      create table public.user_packages (user_id uuid, plan_id uuid, status text, starts_at timestamptz, ends_at timestamptz);
      create table public.user_task_cycles (
        id uuid primary key, user_id uuid, status text, resets_at timestamptz, started_at timestamptz
      );
      create table public.task_completions (task_cycle_id uuid, status text);
      create function public.task_allowed_at(uuid, timestamptz) returns boolean language sql stable as $$
        select extract(isodow from timezone('Africa/Harare', $2)) < 6
      $$;
      insert into auth.users values ('${user}'), ('${other}');
      insert into public.profiles values ('${user}'), ('${other}');
      insert into public.plans values ('${other}', true, 3);
      insert into public.user_packages values ('${user}', '${other}', 'active', null, null);
    `)
    const sql = await readFile(new URL('../supabase/migrations/202611300010_push_notifications.sql', import.meta.url), 'utf8')
    await db.exec(sql.replaceAll('clock_timestamp()', 'public.test_clock()').replaceAll('now()', 'public.test_clock()'))
    await db.query("select set_config('test.uid', $1, false)", [user])
    await assert.rejects(db.query('select public.register_push_subscription($1,$2,$3)', ['https://localhost/private', 'a'.repeat(87), 'b'.repeat(22)]), /Invalid push subscription/)
    await db.query('select public.register_push_subscription($1,$2,$3)', [endpoint, 'a'.repeat(87), 'b'.repeat(22)])
    assert.equal((await db.query('select public.has_push_subscription($1) as enabled', [endpoint])).rows[0].enabled, true)
    assert.equal((await db.query('select public.queue_watch_reminders() as count')).rows[0].count, 0)
    await db.exec("select set_config('test.clock', '2026-12-01 06:00:00+00', false)")
    assert.equal((await db.query('select public.queue_watch_reminders() as count')).rows[0].count, 1)
    assert.equal((await db.query('select public.queue_watch_reminders() as count')).rows[0].count, 0)
    const first = (await db.query('select * from public.claim_push_deliveries(10)')).rows[0]
    assert.equal(first.endpoint, endpoint)
    assert.equal(first.kind, 'watch_reminder')
    assert.equal((await db.query('select * from public.claim_push_deliveries(10)')).rows.length, 0)
    await db.query("select public.finish_push_delivery($1,$2,'retry')", [first.delivery_id, first.lease])
    assert.equal((await db.query('select * from public.claim_push_deliveries(10)')).rows.length, 0)
    await db.exec("select set_config('test.clock', '2026-12-01 06:05:00+00', false)")
    const retry = (await db.query('select * from public.claim_push_deliveries(10)')).rows[0]
    await assert.rejects(db.query("select public.finish_push_delivery($1,$2,'sent')", [retry.delivery_id, first.lease]), /lease/)
    await db.query("select public.finish_push_delivery($1,$2,'sent')", [retry.delivery_id, retry.lease])
    assert.equal((await db.query('select count(*)::int as n from public.push_delivery_queue where delivered_at is not null')).rows[0].n, 1)

    await db.exec(`insert into public.user_task_cycles values
      ('${other}', '${user}', 'cooldown', '2026-12-05 13:00:00+00', '2026-12-04 13:00:00+00');
      select set_config('test.clock', '2026-12-05 14:00:00+00', false)`)
    assert.equal((await db.query('select public.queue_watch_reminders() as count')).rows[0].count, 0)
    await db.exec("select set_config('test.clock', '2026-12-07 00:01:00+00', false)")
    assert.equal((await db.query('select public.queue_watch_reminders() as count')).rows[0].count, 1)
    await db.exec("select set_config('test.clock', '2026-12-08 12:59:00+00', false)")
    assert.equal((await db.query('select public.queue_watch_reminders() as count')).rows[0].count, 0)
    await db.exec("select set_config('test.clock', '2026-12-08 13:00:00+00', false)")
    assert.equal((await db.query('select public.queue_watch_reminders() as count')).rows[0].count, 1)

    await db.query("select set_config('test.uid', $1, false)", [other])
    assert.equal((await db.query('select public.has_push_subscription($1) as enabled', [endpoint])).rows[0].enabled, false)
    await db.query('select public.register_push_subscription($1,$2,$3)', [endpoint, 'a'.repeat(87), 'b'.repeat(22)])
    assert.equal((await db.query('select count(*)::int as n from public.push_delivery_queue')).rows[0].n, 0)
    assert.equal((await db.query('select user_id from public.push_subscriptions')).rows[0].user_id, other)
    const privileges = (await db.query(`select
      has_function_privilege('authenticated','public.queue_watch_reminders()','execute') as reminders,
      has_function_privilege('authenticated','public.claim_push_deliveries(integer)','execute') as claim,
      has_function_privilege('service_role','public.claim_push_deliveries(integer)','execute') as service`)).rows[0]
    assert.deepEqual(privileges, { reminders: false, claim: false, service: true })
  } finally {
    await db.close()
  }
})

test('push dispatcher sends generic payloads, expires old endpoints and retries failures', async () => {
  const deliveries = ['sent', 'expired', 'retry'].map((value, index) => ({
    delivery_id: value, lease: `lease${index}`, endpoint, p256dh: 'public', auth_key: 'secret',
    kind: index === 0 ? 'watch_reminder' : 'support_message', notification_id: `notification${index}`,
  }))
  const results = []
  const db = { rpc: async (name, args) => {
    if (name === 'queue_watch_reminders') return { data: 1 }
    if (name === 'claim_push_deliveries') return { data: deliveries }
    results.push(args)
    return { data: null }
  } }
  const payloads = []
  const push = { sendNotification: async (_subscription, payload, options) => {
    const data = JSON.parse(payload)
    payloads.push({ data, options })
    if (data.id === 'notification1') throw Object.assign(new Error('expired'), { statusCode: 410 })
    if (data.id === 'notification2') throw Object.assign(new Error('failed'), { statusCode: 503 })
  } }
  await assert.rejects(deliverPushBatch(db, push), /scheduled for retry/)
  assert.deepEqual(results.map((item) => item.p_result).sort(), ['expired', 'retry', 'sent'])
  assert.equal(payloads[0].data.body, 'Your next video tasks are available. Open Reap to watch.')
  assert.equal(payloads[0].options.TTL, 3600)
  assert.equal(payloads[1].data.body, 'Open Reap to view your notification.')
})

test('service worker displays push and focuses an existing app window', async () => {
  const handlers = {}
  let shown
  let focused = false
  const self = {
    addEventListener: (name, handler) => { handlers[name] = handler },
    location: { origin: 'https://reapnow.online' },
    registration: { showNotification: async (title, options) => { shown = { title, options } } },
    clients: { matchAll: async () => [{ url: 'https://reapnow.online/', focus: async () => { focused = true } }] },
  }
  vm.runInNewContext(await readFile(new URL('../public/service-worker.js', import.meta.url), 'utf8'), { self, URL, console })
  let pending
  handlers.push({ data: { json: () => ({ title: 'Tasks ready', body: 'Open Reap', id: 'one' }) }, waitUntil: (promise) => { pending = promise } })
  await pending
  assert.equal(shown.title, 'Tasks ready')
  assert.equal(shown.options.tag, 'one')
  let closed = false
  handlers.notificationclick({ notification: { close: () => { closed = true } }, waitUntil: (promise) => { pending = promise } })
  await pending
  assert.equal(closed, true)
  assert.equal(focused, true)
})
