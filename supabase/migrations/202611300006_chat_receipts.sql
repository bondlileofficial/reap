create table public.chat_receipt_messages (
  message_id uuid primary key references public.chat_messages (id) on delete cascade
);

create table public.chat_message_receipts (
  id bigint generated always as identity primary key,
  message_id uuid not null references public.chat_receipt_messages (message_id) on delete cascade,
  recipient_id uuid references auth.users (id) on delete set null,
  delivered_at timestamptz,
  read_at timestamptz,
  unique (message_id, recipient_id),
  check (read_at is null or delivered_at is not null)
);

create index chat_receipts_pending_idx on public.chat_message_receipts (recipient_id, id)
  where delivered_at is null;
alter table public.chat_receipt_messages enable row level security;
alter table public.chat_message_receipts enable row level security;
revoke all on public.chat_receipt_messages, public.chat_message_receipts from public, anon, authenticated;

create function public.create_chat_message_receipts()
returns trigger language plpgsql security definer set search_path = ''
as $$
begin
  insert into public.chat_receipt_messages (message_id) values (new.id);
  if new.channel = 'support' then
    insert into public.chat_message_receipts (message_id, recipient_id)
    select new.id, recipient.user_id
    from (
      select user_id from public.chat_support_agent where new.sender_id = new.customer_id
      union
      select new.customer_id where new.sender_id <> new.customer_id
    ) recipient
    where recipient.user_id <> new.sender_id;
  else
    insert into public.chat_message_receipts (message_id, recipient_id)
    select new.id, recipient.user_id
    from (
      select user_id from public.chat_community_members
      union
      select user_id from public.chat_support_agent
    ) recipient
    where recipient.user_id <> new.sender_id;
  end if;
  return new;
end;
$$;

create trigger create_chat_message_receipts
after insert on public.chat_messages
for each row execute function public.create_chat_message_receipts();

create function public.pending_chat_deliveries()
returns table (message_id uuid, channel text, body text, attachment_name text, created_at timestamptz)
language sql stable security definer set search_path = ''
as $$
  select r.message_id, m.channel, m.body, m.attachment_name, m.created_at
  from public.chat_message_receipts r join public.chat_messages m on m.id = r.message_id
  where r.recipient_id = (select auth.uid()) and r.delivered_at is null
    and ((m.channel = 'community' and public.is_chat_community_member())
      or (m.channel = 'support' and (m.customer_id = (select auth.uid()) or public.is_chat_support_agent())))
  order by r.id limit 100;
$$;

create function public.acknowledge_chat_delivery(p_message_ids uuid[])
returns void language plpgsql security definer set search_path = ''
as $$
begin
  if (select auth.uid()) is null then raise exception 'Sign in to update receipts.'; end if;
  if p_message_ids is null or cardinality(p_message_ids) > 100 then raise exception 'Provide at most 100 message IDs.'; end if;
  update public.chat_message_receipts set delivered_at = now()
  where recipient_id = (select auth.uid()) and delivered_at is null and message_id = any(p_message_ids);
end;
$$;

create function public.mark_chat_messages_seen(p_message_ids uuid[])
returns integer language plpgsql security definer set search_path = ''
as $$
declare updated_count integer;
begin
  if (select auth.uid()) is null then raise exception 'Sign in to update receipts.'; end if;
  if p_message_ids is null or cardinality(p_message_ids) > 100 then raise exception 'Provide at most 100 message IDs.'; end if;
  update public.chat_message_receipts set delivered_at = coalesce(delivered_at, now()), read_at = now()
  where recipient_id = (select auth.uid()) and read_at is null and message_id = any(p_message_ids);
  update public.notifications set read_at = now()
  where user_id = (select auth.uid()) and read_at is null
    and kind in ('support_message', 'community_message') and source_id = any(p_message_ids);
  get diagnostics updated_count = row_count;
  return updated_count;
end;
$$;

create function public.get_chat_receipt_status(p_message_ids uuid[])
returns table (message_id uuid, recipient_count bigint, delivered_count bigint, read_count bigint, readers jsonb)
language plpgsql stable security definer set search_path = ''
as $$
begin
  if (select auth.uid()) is null then raise exception 'Sign in to view receipts.'; end if;
  if p_message_ids is null or cardinality(p_message_ids) > 100 then raise exception 'Provide at most 100 message IDs.'; end if;
  return query
    select m.id, count(r.id), count(r.delivered_at), count(r.read_at),
      case when public.is_chat_support_agent() then
        coalesce(jsonb_agg(jsonb_build_object('name', coalesce(nullif(trim(p.display_name), ''), 'Member'),
          'email', u.email, 'read_at', r.read_at) order by r.read_at, r.id)
          filter (where r.read_at is not null), '[]'::jsonb)
      else null end
    from public.chat_receipt_messages tracked
    join public.chat_messages m on m.id = tracked.message_id
    left join public.chat_message_receipts r on r.message_id = m.id
    left join auth.users u on u.id = r.recipient_id
    left join public.profiles p on p.id = r.recipient_id
    where m.id = any(p_message_ids)
      and (m.sender_id = (select auth.uid()) or public.is_chat_support_agent())
    group by m.id;
end;
$$;

revoke all on function public.create_chat_message_receipts(), public.pending_chat_deliveries(),
  public.acknowledge_chat_delivery(uuid[]), public.mark_chat_messages_seen(uuid[]),
  public.get_chat_receipt_status(uuid[]) from public, anon, authenticated;
grant execute on function public.pending_chat_deliveries(), public.acknowledge_chat_delivery(uuid[]),
  public.mark_chat_messages_seen(uuid[]), public.get_chat_receipt_status(uuid[]) to authenticated;
