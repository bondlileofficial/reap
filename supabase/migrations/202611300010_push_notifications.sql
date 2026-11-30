create table public.push_subscriptions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  endpoint text not null unique,
  p256dh text not null,
  auth_key text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
alter table public.push_subscriptions enable row level security;
revoke all on public.push_subscriptions from public, anon, authenticated;

create table public.push_delivery_queue (
  id uuid primary key default gen_random_uuid(),
  notification_id uuid not null references public.notifications(id) on delete cascade,
  subscription_id uuid not null references public.push_subscriptions(id) on delete cascade,
  available_at timestamptz not null default now(),
  lease_id uuid,
  lease_until timestamptz,
  attempts integer not null default 0,
  delivered_at timestamptz,
  last_error text,
  unique (notification_id, subscription_id)
);
create index push_delivery_pending_idx on public.push_delivery_queue (available_at)
  where delivered_at is null;
alter table public.push_delivery_queue enable row level security;
revoke all on public.push_delivery_queue from public, anon, authenticated;

create function public.register_push_subscription(p_endpoint text, p_p256dh text, p_auth text)
returns void language plpgsql security definer set search_path = ''
as $$
declare requester uuid := (select auth.uid());
begin
  if requester is null then raise exception 'Sign in to enable notifications.'; end if;
  if p_endpoint is null or length(p_endpoint) > 2048
    or p_endpoint !~ '^https://(fcm[.]googleapis[.]com|updates[.]push[.]services[.]mozilla[.]com|[a-z0-9-]+[.]push[.]apple[.]com)/[^[:space:]?#]+([?][^[:space:]#]*)?$'
    or p_p256dh is null or p_p256dh !~ '^[A-Za-z0-9_-]{80,100}$'
    or p_auth is null or p_auth !~ '^[A-Za-z0-9_-]{20,30}$' then
    raise exception 'Invalid push subscription.';
  end if;
  delete from public.push_delivery_queue q
  using public.push_subscriptions s
  where q.subscription_id = s.id and s.endpoint = p_endpoint and s.user_id <> requester;
  insert into public.push_subscriptions (user_id, endpoint, p256dh, auth_key)
  values (requester, p_endpoint, p_p256dh, p_auth)
  on conflict (endpoint) do update set user_id = excluded.user_id, p256dh = excluded.p256dh,
    auth_key = excluded.auth_key, updated_at = clock_timestamp();
end;
$$;

create function public.unregister_push_subscription(p_endpoint text)
returns void language plpgsql security definer set search_path = ''
as $$
begin
  if (select auth.uid()) is null then raise exception 'Sign in to disable notifications.'; end if;
  delete from public.push_subscriptions where user_id = (select auth.uid()) and endpoint = p_endpoint;
end;
$$;

create function public.has_push_subscription(p_endpoint text)
returns boolean language sql stable security definer set search_path = ''
as $$
  select exists (select 1 from public.push_subscriptions
    where user_id = (select auth.uid()) and endpoint = p_endpoint);
$$;

create function public.queue_push_notification()
returns trigger language plpgsql security definer set search_path = ''
as $$
begin
  insert into public.push_delivery_queue (notification_id, subscription_id)
  select new.id, id from public.push_subscriptions where user_id = new.user_id
  on conflict (notification_id, subscription_id) do nothing;
  return new;
end;
$$;
create trigger queue_push_notification after insert on public.notifications
  for each row execute function public.queue_push_notification();

create table public.watch_reminder_days (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  reminder_date date not null,
  unique (user_id, reminder_date)
);
alter table public.watch_reminder_days enable row level security;
revoke all on public.watch_reminder_days from public, anon, authenticated;

alter table public.notifications drop constraint notifications_kind_check;
alter table public.notifications add constraint notifications_kind_check
  check (kind in ('support_message', 'community_message', 'task_reward', 'referral_commission',
    'weekly_referral_reward', 'deposit_approved', 'withdrawal_paid', 'watch_reminder'));

create function public.queue_watch_reminders()
returns integer language plpgsql security definer set search_path = ''
as $$
declare inserted integer;
begin
  with eligible as (
    select p.id as user_id, timezone('Africa/Harare', clock_timestamp())::date as reminder_date
    from public.profiles p
    cross join lateral (
      select coalesce(sum(plan.daily_task_limit), 0) as task_limit
      from public.user_packages package
      join public.plans plan on plan.id = package.plan_id
      where package.user_id = p.id and package.status = 'active' and plan.active
        and (package.starts_at is null or package.starts_at <= now())
        and (package.ends_at is null or package.ends_at > now())
    ) packages
    left join lateral (
      select c.id, c.status, c.resets_at
      from public.user_task_cycles c
      where c.user_id = p.id and c.status in ('active', 'cooldown')
      order by c.started_at desc limit 1
    ) current_cycle on true
    left join lateral (
      select c.resets_at from public.user_task_cycles c
      where c.user_id = p.id and c.resets_at <= clock_timestamp()
      order by c.resets_at desc limit 1
    ) previous_reset on true
    where packages.task_limit > 0
      and public.task_allowed_at(p.id, clock_timestamp())
      and (current_cycle.status is null or current_cycle.status = 'active'
        or current_cycle.resets_at <= clock_timestamp())
      and (current_cycle.status is distinct from 'active' or (
        select count(*) from public.task_completions completion
        where completion.task_cycle_id = current_cycle.id and completion.status = 'approved'
      ) < packages.task_limit)
      and (
        timezone('Africa/Harare', clock_timestamp())::time >= coalesce(
          timezone('Africa/Harare', previous_reset.resets_at)::time, time '08:00')
        or (current_cycle.status = 'cooldown'
          and not public.task_allowed_at(p.id, current_cycle.resets_at)
          and not exists (
            select 1 from public.watch_reminder_days prior
            where prior.user_id = p.id
              and prior.reminder_date >= timezone('Africa/Harare', current_cycle.resets_at)::date
          ))
      )
  ), reminders as (
    insert into public.watch_reminder_days (user_id, reminder_date)
    select user_id, reminder_date from eligible
    on conflict (user_id, reminder_date) do nothing
    returning id, user_id
  )
  insert into public.notifications (user_id, kind, source_id, title, body)
  select reminders.user_id, 'watch_reminder', reminders.id, 'Your tasks are ready',
    'Your next video tasks are available. Open Reap to watch.'
  from reminders;
  get diagnostics inserted = row_count;
  return inserted;
end;
$$;

create function public.claim_push_deliveries(p_limit integer)
returns table (delivery_id uuid, lease uuid, endpoint text, p256dh text, auth_key text, kind text, notification_id uuid)
language plpgsql security definer set search_path = ''
as $$
begin
  if p_limit is null or p_limit < 1 or p_limit > 50 then raise exception 'Invalid batch size.'; end if;
  return query
    with candidates as (
      select q.id from public.push_delivery_queue q
      where q.delivered_at is null and q.available_at <= clock_timestamp()
        and (q.lease_until is null or q.lease_until < clock_timestamp())
      order by q.available_at, q.id
      for update skip locked limit p_limit
    ), claimed as (
      update public.push_delivery_queue q
      set lease_id = gen_random_uuid(), lease_until = clock_timestamp() + interval '2 minutes',
          attempts = q.attempts + 1
      from candidates c where q.id = c.id
      returning q.id, q.lease_id, q.subscription_id, q.notification_id
    )
    select c.id, c.lease_id, s.endpoint, s.p256dh, s.auth_key, n.kind, n.id
    from claimed c join public.push_subscriptions s on s.id = c.subscription_id
    join public.notifications n on n.id = c.notification_id;
end;
$$;

create function public.finish_push_delivery(p_id uuid, p_lease uuid, p_result text)
returns void language plpgsql security definer set search_path = ''
as $$
declare sub_id uuid;
begin
  if p_result not in ('sent', 'expired', 'retry') then raise exception 'Invalid delivery result.'; end if;
  select subscription_id into sub_id from public.push_delivery_queue
  where id = p_id and lease_id = p_lease and delivered_at is null for update;
  if not found then raise exception 'Delivery lease is no longer valid.'; end if;
  if p_result = 'expired' then
    delete from public.push_subscriptions where id = sub_id;
  elsif p_result = 'sent' then
    update public.push_delivery_queue set delivered_at = clock_timestamp(), lease_id = null,
      lease_until = null, last_error = null where id = p_id;
  else
    update public.push_delivery_queue set available_at = clock_timestamp() + interval '5 minutes',
      lease_id = null, lease_until = null, last_error = 'Push delivery failed; retry scheduled.'
    where id = p_id;
  end if;
end;
$$;

revoke all on function public.register_push_subscription(text, text, text),
  public.unregister_push_subscription(text), public.has_push_subscription(text), public.queue_push_notification(),
  public.queue_watch_reminders(), public.claim_push_deliveries(integer),
  public.finish_push_delivery(uuid, uuid, text) from public, anon, authenticated;
grant execute on function public.register_push_subscription(text, text, text),
  public.unregister_push_subscription(text), public.has_push_subscription(text) to authenticated;
grant execute on function public.queue_watch_reminders(), public.claim_push_deliveries(integer),
  public.finish_push_delivery(uuid, uuid, text) to service_role;
