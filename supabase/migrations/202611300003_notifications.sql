create table public.notifications (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  kind text not null check (kind in ('support_message', 'community_message', 'task_reward', 'referral_commission', 'deposit_approved', 'withdrawal_paid')),
  source_id uuid not null,
  title text not null,
  body text not null,
  customer_id uuid references auth.users (id) on delete cascade,
  created_at timestamptz not null default now(),
  read_at timestamptz,
  unique (user_id, kind, source_id)
);

create index notifications_user_created_idx on public.notifications (user_id, created_at desc, id desc);
create index notifications_unread_idx on public.notifications (user_id) where read_at is null;
alter table public.notifications enable row level security;
revoke all on public.notifications from public, anon, authenticated;
grant select on public.notifications to authenticated;
create policy "Users can read their notifications" on public.notifications
  for select to authenticated using (user_id = (select auth.uid()));

create function public.mark_notification_read(p_id uuid)
returns void
language plpgsql security definer set search_path = ''
as $$
begin
  if (select auth.uid()) is null then
    raise exception 'Sign in to update notifications.';
  end if;
  update public.notifications set read_at = coalesce(read_at, now())
  where id = p_id and user_id = (select auth.uid());
  if not found then
    raise exception 'Notification not found.';
  end if;
end;
$$;

create function public.mark_all_notifications_read()
returns void
language plpgsql security definer set search_path = ''
as $$
begin
  if (select auth.uid()) is null then
    raise exception 'Sign in to update notifications.';
  end if;
  update public.notifications set read_at = now()
  where user_id = (select auth.uid()) and read_at is null;
end;
$$;

create function public.mark_chat_notifications_read(p_message_ids uuid[])
returns integer
language plpgsql security definer set search_path = ''
as $$
declare
  updated_count integer;
begin
  if (select auth.uid()) is null then
    raise exception 'Sign in to update notifications.';
  end if;
  if p_message_ids is null or cardinality(p_message_ids) > 100 then
    raise exception 'Provide at most 100 message IDs.';
  end if;
  update public.notifications
  set read_at = now()
  where user_id = (select auth.uid())
    and read_at is null
    and kind in ('support_message', 'community_message')
    and source_id = any(p_message_ids);
  get diagnostics updated_count = row_count;
  return updated_count;
end;
$$;

create function public.notify_chat_message()
returns trigger
language plpgsql security definer set search_path = ''
as $$
begin
  if new.channel = 'support' then
    insert into public.notifications (user_id, kind, source_id, title, body, customer_id)
    select agent.user_id, 'support_message', new.id, 'New support message',
      'A user sent a support message.', new.customer_id
    from public.chat_support_agent agent
    where agent.user_id <> new.sender_id and new.sender_id = new.customer_id
    on conflict (user_id, kind, source_id) do nothing;

    insert into public.notifications (user_id, kind, source_id, title, body)
    select new.customer_id, 'support_message', new.id, 'New support message',
      'Support sent you a message.'
    where new.sender_id <> new.customer_id
    on conflict (user_id, kind, source_id) do nothing;
  elsif new.channel = 'community' then
    insert into public.notifications (user_id, kind, source_id, title, body)
    select recipient.user_id, 'community_message', new.id, 'New community message',
      'There is a new message in the community.'
    from (
      select user_id from public.chat_community_members
      union
      select user_id from public.chat_support_agent
    ) recipient
    where recipient.user_id <> new.sender_id
    on conflict (user_id, kind, source_id) do nothing;
  end if;
  return new;
end;
$$;

create trigger notify_chat_message
  after insert on public.chat_messages
  for each row execute function public.notify_chat_message();

create function public.notify_earning()
returns trigger
language plpgsql security definer set search_path = ''
as $$
begin
  if new.status = 'confirmed'
    and new.entry_type in ('task_reward', 'referral_commission')
    and (tg_op = 'INSERT' or old.status is distinct from 'confirmed') then
    insert into public.notifications (user_id, kind, source_id, title, body)
    values (
      new.user_id, new.entry_type, new.id,
      case when new.entry_type = 'task_reward' then 'Task reward earned' else 'Referral commission earned' end,
      'Your account received $' || new.amount_usd::text || '.'
    ) on conflict (user_id, kind, source_id) do nothing;
  end if;
  return new;
end;
$$;

create trigger notify_earning
  after insert or update of status on public.ledger_entries
  for each row execute function public.notify_earning();

create function public.notify_transaction_approval()
returns trigger
language plpgsql security definer set search_path = ''
as $$
declare
  notification_kind text;
  notification_title text;
begin
  if tg_table_name = 'deposit_requests' and new.status = 'confirmed'
    and (tg_op = 'INSERT' or old.status is distinct from 'confirmed') then
    notification_kind := 'deposit_approved';
    notification_title := 'Deposit approved';
  elsif tg_table_name = 'withdrawal_requests' and new.status = 'paid'
    and (tg_op = 'INSERT' or old.status is distinct from 'paid') then
    notification_kind := 'withdrawal_paid';
    notification_title := 'Withdrawal paid';
  else
    return new;
  end if;
  insert into public.notifications (user_id, kind, source_id, title, body)
  values (new.user_id, notification_kind, new.id, notification_title,
    'Your $' || new.amount_usd::text || ' request has been ' ||
    case when notification_kind = 'deposit_approved' then 'approved.' else 'marked paid.' end)
  on conflict (user_id, kind, source_id) do nothing;
  return new;
end;
$$;

create trigger notify_deposit_approval
  after insert or update of status on public.deposit_requests
  for each row execute function public.notify_transaction_approval();
create trigger notify_withdrawal_approval
  after insert or update of status on public.withdrawal_requests
  for each row execute function public.notify_transaction_approval();

revoke all on function public.notify_chat_message(), public.notify_earning(),
  public.notify_transaction_approval(), public.mark_notification_read(uuid),
  public.mark_all_notifications_read(), public.mark_chat_notifications_read(uuid[]) from public, anon, authenticated;
grant execute on function public.mark_notification_read(uuid), public.mark_all_notifications_read(),
  public.mark_chat_notifications_read(uuid[])
  to authenticated;
