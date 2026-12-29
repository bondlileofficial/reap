import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { PGlite } from '@electric-sql/pglite'

const agent = '00000000-0000-0000-0000-000000000001'
const alice = '00000000-0000-0000-0000-000000000002'
const bob = '00000000-0000-0000-0000-000000000003'
const charlie = '00000000-0000-0000-0000-000000000004'
const temporaryUser = '00000000-0000-0000-0000-000000000005'
const attachment = '10000000-0000-0000-0000-000000000001'
const agentAttachment = '10000000-0000-0000-0000-000000000002'
const communityAttachment = '10000000-0000-0000-0000-000000000003'

test('support and community chats enforce membership, privacy and attachment access', async () => {
  const db = new PGlite()
  try {
    await db.exec(`
      create role anon;
      create role authenticated;
      create schema auth;
      create schema storage;
      create table auth.users (id uuid primary key, email text);
      create function auth.uid() returns uuid language sql stable
        as $$ select nullif(current_setting('test.uid', true), '')::uuid $$;
      create table public.profiles (id uuid primary key, display_name text);
      create table storage.buckets (
        id text primary key, name text, public boolean, file_size_limit bigint, allowed_mime_types text[]
      );
      create table storage.objects (bucket_id text, name text, owner_id text, primary key (bucket_id, name));
      alter table storage.objects enable row level security;
      grant usage on schema auth, storage to authenticated;
      grant execute on function auth.uid() to authenticated;
      grant select, insert, delete on storage.objects to authenticated;
    `)
    await db.exec(await readFile(new URL('../supabase/migrations/202611300002_support_community_chat.sql', import.meta.url), 'utf8'))
    await db.query(`insert into auth.users values ($1, 'agent@example.test'), ($2, 'alice@example.test'), ($3, 'bob@example.test')`, [agent, alice, bob])
    await db.query(`insert into public.profiles values ($1, 'Private Agent Name'), ($2, 'Alice'), ($3, 'Bob')`, [agent, alice, bob])
    await db.query(`insert into public.chat_support_agent (user_id) values ($1)`, [agent])
    await db.exec(`set role authenticated`)

    const asUser = async (id) => db.query(`select set_config('test.uid', $1, false)`, [id])
    await asUser(alice)
    await assert.rejects(db.query(`select * from public.chat_messages`), /permission denied/)
    await assert.rejects(db.query(`select * from public.get_support_conversations()`), /Only the support agent/)
    await assert.rejects(db.query(`select public.add_chat_community_member('bob@example.test')`), /Only the support agent/)
    await assert.rejects(db.query(`select * from public.get_chat_messages('community', null)`), /not a community member/)
    await assert.rejects(db.query(`select public.send_chat_message('support', $1, 'intrusion', null, null)`, [bob]), /cannot access/)
    await assert.rejects(db.query(`insert into storage.objects values ('chat-attachments', $1, $2)`, [attachment, bob]), /row-level security/)
    await db.query(`insert into storage.objects values ('chat-attachments', $1, $2)`, [attachment, alice])
    await db.query(`select public.send_chat_message('support', null, 'Help', $1, 'help.pdf')`, [attachment])
    await db.query(`delete from storage.objects where name = $1`, [attachment])
    assert.equal((await db.query(`select public.can_read_chat_attachment($1) as allowed`, [attachment])).rows[0].allowed, true)
    assert.equal((await db.query(`select * from storage.objects where name = $1`, [attachment])).rows.length, 0)

    await asUser(bob)
    assert.equal((await db.query(`select * from public.get_chat_messages('support', null)`)).rows.length, 0)
    await assert.rejects(db.query(`select * from public.get_chat_messages('support', $1)`, [alice]), /cannot access/)
    assert.equal((await db.query(`select * from storage.objects where name = $1`, [attachment])).rows.length, 0)
    await assert.rejects(db.query(`select public.send_chat_message('support', null, '', $1, 'stolen.pdf')`, [attachment]), /does not belong/)

    await asUser(agent)
    const inbox = await db.query(`select customer_id, display_name from public.get_support_conversations()`)
    assert.deepEqual(inbox.rows, [{ customer_id: alice, display_name: 'Alice' }])
    assert.equal((await db.query(`select public.can_read_chat_attachment($1) as allowed`, [attachment])).rows[0].allowed, true)
    assert.equal((await db.query(`select * from storage.objects where name = $1`, [attachment])).rows.length, 0)
    await db.query(`insert into storage.objects values ('chat-attachments', $1, $2)`, [agentAttachment, agent])
    await db.query(`select public.send_chat_message('support', $1, 'How can I help?', $2, 'guide.pdf')`, [alice, agentAttachment])
    await db.query(`select public.add_chat_community_member('alice@example.test')`)
    await db.query(`select public.add_chat_community_member('alice@example.test')`)
    assert.equal((await db.query(`select * from public.get_chat_community_members()`)).rows.length, 1)

    await asUser(alice)
    const messages = await db.query(`select sender_label, is_mine, attachment_path from public.get_chat_messages('support', null) order by is_mine`)
    assert.deepEqual(messages.rows, [
      { sender_label: 'Support', is_mine: false, attachment_path: agentAttachment },
      { sender_label: 'You', is_mine: true, attachment_path: attachment },
    ])
    const newest = (await db.query(`select id, created_at::text from public.get_chat_messages('support', null) limit 1`)).rows[0]
    const earlier = await db.query(`select body from public.get_chat_messages('support', null, $1, $2)`, [newest.created_at, newest.id])
    assert.deepEqual(earlier.rows, [{ body: 'Help' }])
    await assert.rejects(db.query(`select * from public.get_chat_messages('support', null, now(), null)`), /Invalid message cursor/)
    assert.equal((await db.query(`select public.can_read_chat_attachment($1) as allowed`, [agentAttachment])).rows[0].allowed, true)
    assert.equal((await db.query(`select * from storage.objects where name = $1`, [agentAttachment])).rows.length, 0)
    await db.query(`insert into storage.objects values ('chat-attachments', $1, $2)`, [communityAttachment, alice])
    await db.query(`select public.send_chat_message('community', null, 'Hello community', $1, 'community.png')`, [communityAttachment])

    await asUser(bob)
    await assert.rejects(db.query(`select * from public.get_chat_messages('community', null)`), /not a community member/)
    await assert.rejects(db.query(`select public.send_chat_message('community', null, 'Hello', null, null)`), /not a community member/)
    assert.equal((await db.query(`select * from storage.objects where name = $1`, [communityAttachment])).rows.length, 0)
    await asUser(agent)
    assert.equal((await db.query(`select public.can_read_chat_attachment($1) as allowed`, [communityAttachment])).rows[0].allowed, true)
    assert.equal((await db.query(`select * from storage.objects where name = $1`, [communityAttachment])).rows.length, 0)
    const community = await db.query(`select body, sender_label from public.get_chat_messages('community', null)`)
    assert.deepEqual(community.rows, [{ body: 'Hello community', sender_label: 'Alice' }])
    await db.query(`select public.send_chat_message('community', null, 'Welcome', null, null)`)
    await asUser(alice)
    const communityLabels = await db.query(`select sender_label from public.get_chat_messages('community', null)`)
    assert.ok(communityLabels.rows.some((row) => row.sender_label === 'Support'))
    await db.exec(`reset role`)
    await db.query(`
      insert into public.chat_messages (channel, customer_id, sender_id, body, created_at)
      select 'support', $1, $1, 'history ' || n, now() - make_interval(secs => n + 60)
      from generate_series(1, 105) n
    `, [alice])
    await db.exec(`set role authenticated`)
    const firstPage = await db.query(`select id, created_at::text from public.get_chat_messages('support', null)`)
    assert.equal(firstPage.rows.length, 100)
    const cursor = firstPage.rows.at(-1)
    const secondPage = await db.query(`select id from public.get_chat_messages('support', null, $1, $2)`, [cursor.created_at, cursor.id])
    assert.equal(secondPage.rows.length, 7)
    const firstPageIds = new Set(firstPage.rows.map((row) => row.id))
    assert.ok(secondPage.rows.every((row) => !firstPageIds.has(row.id)))
    const permissions = await db.query(`select has_function_privilege('anon', 'public.get_chat_messages(text,uuid,timestamp with time zone,uuid)', 'execute') as anon_allowed`)
    assert.equal(permissions.rows[0].anon_allowed, false)

    await db.exec(`
      reset role;
      create table public.ledger_entries (id uuid primary key default gen_random_uuid(), user_id uuid, entry_type text, status text, amount_usd numeric);
      create table public.deposit_requests (id uuid primary key default gen_random_uuid(), user_id uuid, status text, amount_usd numeric);
      create table public.withdrawal_requests (id uuid primary key default gen_random_uuid(), user_id uuid, status text, amount_usd numeric);
    `)
    await db.exec(await readFile(new URL('../supabase/migrations/202611300003_notifications.sql', import.meta.url), 'utf8'))
    await db.exec(await readFile(new URL('../supabase/migrations/202611300005_automatic_community_membership.sql', import.meta.url), 'utf8'))
    const enrolled = await db.query(`select user_id from public.chat_community_members order by user_id`)
    assert.deepEqual(enrolled.rows.map((row) => row.user_id), [agent, alice, bob])
    await db.query(`insert into auth.users values ($1, 'charlie@example.test'), ($2, 'temporary@example.test')`, [charlie, temporaryUser])
    await db.query(`insert into public.profiles values ($1, 'Charlie')`, [charlie])
    assert.equal((await db.query(`select count(*)::int as count from public.chat_community_members`)).rows[0].count, 5)
    await db.query(`delete from auth.users where id = $1`, [temporaryUser])
    assert.equal((await db.query(`select count(*)::int as count from public.chat_community_members where user_id = $1`, [temporaryUser])).rows[0].count, 0)
    await db.exec(`set role authenticated`)
    await asUser(bob)
    assert.equal((await db.query(`select is_community_member from public.get_chat_access()`)).rows[0].is_community_member, true)
    assert.equal((await db.query(`select public.can_read_chat_attachment($1) as allowed`, [communityAttachment])).rows[0].allowed, true)
    await db.query(`select public.send_chat_message('community', null, 'Hello everyone', null, null)`)
    await assert.rejects(db.query(`select * from public.get_chat_messages('support', $1)`, [alice]), /cannot access/)
    await asUser(charlie)
    assert.equal((await db.query(`select is_community_member from public.get_chat_access()`)).rows[0].is_community_member, true)
    assert.ok((await db.query(`select body from public.get_chat_messages('community', null)`)).rows.some((row) => row.body === 'Hello everyone'))
    assert.equal((await db.query(`select count(*)::int as count from public.notifications where kind = 'community_message'`)).rows[0].count, 1)
    await asUser(alice)
    assert.equal((await db.query(`select count(*)::int as count from public.notifications where kind = 'community_message'`)).rows[0].count, 1)
    await asUser(bob)
    assert.equal((await db.query(`select count(*)::int as count from public.notifications where kind = 'community_message'`)).rows[0].count, 0)
    await asUser(agent)
    assert.equal((await db.query(`select count(*)::int as count from public.notifications where kind = 'community_message'`)).rows[0].count, 1)
    assert.equal((await db.query(`select has_function_privilege('authenticated', 'public.add_new_user_to_chat_community()', 'execute') as allowed`)).rows[0].allowed, false)

    await db.exec('reset role')
    await db.exec(await readFile(new URL('../supabase/migrations/202611300006_chat_receipts.sql', import.meta.url), 'utf8'))
    await db.exec('set role authenticated')
    await asUser(alice)
    const old = await db.query(`select id from public.get_chat_messages('community', null) limit 1`)
    assert.equal((await db.query(`select * from public.get_chat_receipt_status(array[$1]::uuid[])`, [old.rows[0].id])).rows.length, 0)
    const sent = await db.query(`select public.send_chat_message('community', null, 'Receipt test', null, null) as id`)
    const id = sent.rows[0].id
    let status = (await db.query(`select recipient_count::int, delivered_count::int, read_count::int, readers from public.get_chat_receipt_status(array[$1]::uuid[])`, [id])).rows[0]
    assert.deepEqual(status, { recipient_count: 3, delivered_count: 0, read_count: 0, readers: null })
    await db.exec('reset role')
    await db.query(`insert into auth.users values ($1, 'later@example.test')`, [temporaryUser])
    await db.query(`insert into public.profiles values ($1, 'Later')`, [temporaryUser])
    await db.exec('set role authenticated')
    await asUser(temporaryUser)
    assert.equal((await db.query(`select * from public.pending_chat_deliveries()`)).rows.length, 0)
    assert.equal((await db.query(`select * from public.get_chat_receipt_status(array[$1]::uuid[])`, [id])).rows.length, 0)
    await db.query(`select public.acknowledge_chat_delivery(array[$1]::uuid[])`, [id])
    await db.query(`select public.mark_chat_messages_seen(array[$1]::uuid[])`, [id])
    await asUser(bob)
    const delivery = await db.query(`select message_id, body from public.pending_chat_deliveries()`)
    assert.deepEqual(delivery.rows, [{ message_id: id, body: 'Receipt test' }])
    await db.query(`select public.acknowledge_chat_delivery(array[$1]::uuid[])`, [id])
    await db.query(`select public.mark_chat_messages_seen(array[$1]::uuid[])`, [id])
    assert.equal((await db.query(`select count(*)::int as count from public.notifications where source_id = $1 and read_at is null`, [id])).rows[0].count, 0)
    await asUser(charlie)
    await db.query(`select public.acknowledge_chat_delivery(array[$1]::uuid[])`, [id])
    await db.query(`select public.mark_all_notifications_read()`)
    await asUser(agent)
    await db.query(`select public.acknowledge_chat_delivery(array[$1]::uuid[])`, [id])
    status = (await db.query(`select recipient_count::int, delivered_count::int, read_count::int, readers from public.get_chat_receipt_status(array[$1]::uuid[])`, [id])).rows[0]
    assert.deepEqual([status.recipient_count, status.delivered_count, status.read_count], [3, 3, 1])
    assert.equal(status.readers[0].name, 'Bob')
    assert.equal(status.readers[0].email, 'bob@example.test')
    await asUser(charlie)
    await db.query(`select public.mark_chat_messages_seen(array[$1]::uuid[])`, [id])
    await asUser(agent)
    await db.query(`select public.mark_chat_messages_seen(array[$1]::uuid[])`, [id])
    await asUser(alice)
    status = (await db.query(`select recipient_count::int, delivered_count::int, read_count::int, readers from public.get_chat_receipt_status(array[$1]::uuid[])`, [id])).rows[0]
    assert.deepEqual(status, { recipient_count: 3, delivered_count: 3, read_count: 3, readers: null })
    const support = await db.query(`select public.send_chat_message('support', null, 'Private receipt', null, null) as id`)
    const supportId = support.rows[0].id
    await asUser(bob)
    assert.equal((await db.query(`select * from public.get_chat_receipt_status(array[$1]::uuid[])`, [supportId])).rows.length, 0)
    assert.equal((await db.query(`select * from public.pending_chat_deliveries() where message_id = $1`, [supportId])).rows.length, 0)
    await asUser(agent)
    assert.equal((await db.query(`select body from public.pending_chat_deliveries() where message_id = $1`, [supportId])).rows[0].body, 'Private receipt')
    await db.query(`select public.mark_chat_messages_seen(array[$1]::uuid[])`, [supportId])
    await asUser(alice)
    status = (await db.query(`select recipient_count::int, delivered_count::int, read_count::int from public.get_chat_receipt_status(array[$1]::uuid[])`, [supportId])).rows[0]
    assert.deepEqual(status, { recipient_count: 1, delivered_count: 1, read_count: 1 })
    await asUser(agent)
    const reply = (await db.query(`select public.send_chat_message('support', $1, 'Support reply', null, null) as id`, [alice])).rows[0].id
    await asUser(alice)
    assert.equal((await db.query(`select body from public.pending_chat_deliveries() where message_id = $1`, [reply])).rows[0].body, 'Support reply')
    await db.query(`select public.mark_chat_messages_seen(array[$1]::uuid[])`, [reply])
    await asUser(agent)
    const replyStatus = (await db.query(`select recipient_count::int, read_count::int, readers from public.get_chat_receipt_status(array[$1]::uuid[])`, [reply])).rows[0]
    assert.deepEqual([replyStatus.recipient_count, replyStatus.read_count, replyStatus.readers[0].name], [1, 1, 'Alice'])
    await assert.rejects(db.query(`select public.mark_chat_messages_seen(array_fill($1::uuid, array[101]))`, [id]), /at most 100/)
    await assert.rejects(db.query(`select * from public.chat_message_receipts`), /permission denied/)
    assert.equal((await db.query(`select has_function_privilege('anon', 'public.get_chat_receipt_status(uuid[])', 'execute') as allowed`)).rows[0].allowed, false)

    await db.exec(`reset role; create function public.is_transaction_reviewer() returns boolean language sql stable as $$ select coalesce(current_setting('test.reviewer', true) = 'yes', false) $$;`)
    await db.exec(await readFile(new URL('../supabase/migrations/202612290002_community_message_moderation.sql', import.meta.url), 'utf8'))
    await db.exec('set role authenticated')
    await asUser(alice)
    const moderated = await db.query(`select public.send_chat_message('community', null, 'Remove me', null, null) as id`)
    await assert.rejects(db.query(`select public.delete_community_message($1)`, [moderated.rows[0].id]), /Reviewer access/)
    await assert.rejects(db.query(`select public.delete_community_message($1)`, [supportId]), /Reviewer access/)
    await asUser(agent)
    await db.exec("select set_config('test.reviewer', 'yes', false)")
    await assert.rejects(db.query(`select public.delete_community_message($1)`, [supportId]), /Community message not found/)
    const attachmentMessage = (await db.query(`select id from public.get_chat_messages('community', null) where attachment_path = $1`, [communityAttachment])).rows[0].id
    assert.equal((await db.query(`select public.delete_community_message($1) as path`, [attachmentMessage])).rows[0].path, communityAttachment)
    assert.equal((await db.query(`select public.can_read_chat_attachment($1) as allowed`, [communityAttachment])).rows[0].allowed, false)
    assert.equal((await db.query(`select public.can_remove_moderated_chat_attachment($1) as allowed`, [communityAttachment])).rows[0].allowed, true)
    assert.deepEqual((await db.query(`select * from public.pending_moderated_chat_attachments()`)).rows, [{ path: communityAttachment }])
    await db.query(`delete from storage.objects where name = $1`, [communityAttachment])
    assert.deepEqual((await db.query(`select * from public.pending_moderated_chat_attachments()`)).rows, [])
    await asUser(alice)
    await db.query(`insert into storage.objects values ('chat-attachments', $1, $2)`, [communityAttachment, alice])
    const reusedMessage = (await db.query(`select public.send_chat_message('community', null, 'Reused attachment', $1, 'community.png') as id`, [communityAttachment])).rows[0].id
    await asUser(agent)
    assert.equal((await db.query(`select public.can_remove_moderated_chat_attachment($1) as allowed`, [communityAttachment])).rows[0].allowed, false)
    await db.query(`select public.delete_community_message($1)`, [reusedMessage])
    assert.equal((await db.query(`select public.can_remove_moderated_chat_attachment($1) as allowed`, [communityAttachment])).rows[0].allowed, true)
    await db.query(`delete from storage.objects where name = $1`, [communityAttachment])
    await db.query(`select public.delete_community_message($1)`, [moderated.rows[0].id])
    assert.deepEqual((await db.query(`select * from public.existing_community_message_ids(array[$1, $2]::uuid[])`, [moderated.rows[0].id, id])).rows, [{ message_id: id }])
    await assert.rejects(db.query(`select public.existing_community_message_ids(array_fill($1::uuid, array[101]))`, [id]), /at most 100/)
    await asUser(alice)
    assert.deepEqual((await db.query(`select * from public.get_chat_receipt_status(array[$1]::uuid[])`, [moderated.rows[0].id])).rows, [])
    await asUser(bob)
    await db.exec("select set_config('test.reviewer', 'no', false)")
    await assert.rejects(db.query(`select * from public.pending_moderated_chat_attachments()`), /Reviewer access/)
    assert.equal((await db.query(`select public.can_remove_moderated_chat_attachment($1) as allowed`, [communityAttachment])).rows[0].allowed, false)
    assert.equal((await db.query(`select count(*)::int as count from public.notifications where source_id = $1`, [moderated.rows[0].id])).rows[0].count, 0)
    assert.equal((await db.query(`select has_function_privilege('anon', 'public.delete_community_message(uuid)', 'execute') as allowed`)).rows[0].allowed, false)
    await db.exec(`reset role`)
    await db.query(`delete from public.chat_community_members where user_id = $1`, [bob])
    await db.exec(`set role authenticated`)
    await assert.rejects(db.query(`select * from public.existing_community_message_ids(array[$1]::uuid[])`, [id]), /not a community member/)
  } finally {
    await db.close()
  }
})
