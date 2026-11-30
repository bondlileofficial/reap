do $$
begin
  if clock_timestamp() >= timestamptz '2026-12-04 10:30:00+02' then
    raise exception 'Weekly referral rewards must be installed before the first payout; historical eligibility requires an explicit recovery plan.';
  end if;
end;
$$;

alter table public.deposit_requests add column weekly_reward_confirmed_at timestamptz;

update public.deposit_requests
set weekly_reward_confirmed_at = clock_timestamp()
where status = 'confirmed';

create function public.record_weekly_reward_deposit_confirmation()
returns trigger language plpgsql security definer set search_path = ''
as $$
begin
  perform pg_catalog.pg_advisory_xact_lock(922447360);
  if new.status = 'confirmed' and (tg_op = 'INSERT' or old.status is distinct from 'confirmed') then
    new.weekly_reward_confirmed_at := clock_timestamp();
  elsif new.status <> 'confirmed' then
    new.weekly_reward_confirmed_at := null;
  end if;
  return new;
end;
$$;

create trigger record_weekly_reward_deposit_confirmation
  before insert or update of status on public.deposit_requests
  for each row execute function public.record_weekly_reward_deposit_confirmation();

revoke all on function public.record_weekly_reward_deposit_confirmation() from public, anon, authenticated;

create table public.weekly_referral_reward_runs (
  payout_date date primary key,
  processed_at timestamptz not null default clock_timestamp()
);

alter table public.weekly_referral_reward_runs enable row level security;
revoke all on public.weekly_referral_reward_runs from public, anon, authenticated;

alter table public.notifications drop constraint notifications_kind_check;
alter table public.notifications add constraint notifications_kind_check
  check (kind in ('support_message', 'community_message', 'task_reward', 'referral_commission', 'weekly_referral_reward', 'deposit_approved', 'withdrawal_paid'));

create or replace function public.notify_earning()
returns trigger language plpgsql security definer set search_path = ''
as $$
declare
  notification_kind text;
  notification_title text;
begin
  if new.status = 'confirmed' and (tg_op = 'INSERT' or old.status is distinct from 'confirmed') then
    if new.entry_type = 'adjustment' and new.reference like 'weekly-referral-reward:%' then
      notification_kind := 'weekly_referral_reward';
      notification_title := 'Weekly referral reward earned';
    elsif new.entry_type = 'task_reward' then
      notification_kind := 'task_reward';
      notification_title := 'Task reward earned';
    elsif new.entry_type = 'referral_commission' then
      notification_kind := 'referral_commission';
      notification_title := 'Referral commission earned';
    else
      return new;
    end if;
    insert into public.notifications (user_id, kind, source_id, title, body)
    values (new.user_id, notification_kind, new.id, notification_title,
      'Your account received $' || new.amount_usd::text || '.')
    on conflict (user_id, kind, source_id) do nothing;
  end if;
  return new;
end;
$$;

create function public.process_weekly_referral_rewards()
returns integer
language plpgsql security definer set search_path = ''
as $$
declare
  payout_date date;
  cutoff timestamptz;
  processed integer := 0;
begin
  perform pg_catalog.pg_advisory_xact_lock(922447360);
  for payout_date in
    select series::date
    from pg_catalog.generate_series(
      date '2026-12-04'::timestamp,
      pg_catalog.timezone('Africa/Harare', clock_timestamp())::date::timestamp,
      interval '7 days'
    ) as series
    where (series::date + time '10:30') at time zone 'Africa/Harare' <= clock_timestamp()
      and not exists (select 1 from public.weekly_referral_reward_runs r where r.payout_date = series::date)
    order by series
  loop
    cutoff := (payout_date + time '10:30') at time zone 'Africa/Harare';

    insert into public.ledger_entries (user_id, entry_type, amount_usd, status, reference)
    select p.referred_by, 'adjustment',
      case when count(*) >= 20 then 20 when count(*) >= 10 then 10 else 5 end,
      'confirmed', 'weekly-referral-reward:' || payout_date::text || ':' || p.referred_by::text
    from public.profiles p
    join (
      select user_id
      from public.deposit_requests
      where status = 'confirmed' and weekly_reward_confirmed_at <= cutoff
      group by user_id
      having sum(amount_usd) >= 5
    ) qualifying on qualifying.user_id = p.id
    where p.referred_by is not null and p.created_at <= cutoff
    group by p.referred_by
    having count(*) >= 5
    on conflict (reference) do nothing;

    insert into public.weekly_referral_reward_runs (payout_date) values (payout_date);
    processed := processed + 1;
  end loop;
  return processed;
end;
$$;

revoke all on function public.process_weekly_referral_rewards() from public, anon, authenticated;
