create table public.reviewer_ads (
  id uuid primary key default gen_random_uuid(),
  title text not null check (length(trim(title)) between 1 and 100),
  message text not null check (length(trim(message)) between 1 and 1000),
  kind text not null check (kind in ('announcement', 'deposit_bonus')),
  starts_at timestamptz not null,
  ends_at timestamptz not null,
  bonus_percent numeric(5,2),
  minimum_deposit numeric(18,2),
  cancelled boolean not null default false,
  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default clock_timestamp(),
  updated_at timestamptz not null default clock_timestamp(),
  check (ends_at > starts_at),
  check ((kind = 'announcement' and bonus_percent is null and minimum_deposit is null)
    or (kind = 'deposit_bonus' and bonus_percent between 0.01 and 100 and minimum_deposit >= 5))
);
alter table public.reviewer_ads enable row level security;
revoke all on public.reviewer_ads from public, anon, authenticated;

create table public.reviewer_ad_history (
  id bigint generated always as identity primary key,
  ad_id uuid not null references public.reviewer_ads(id),
  actor_id uuid references auth.users(id) on delete set null,
  changed_at timestamptz not null default clock_timestamp(),
  snapshot jsonb not null
);
alter table public.reviewer_ad_history enable row level security;
revoke all on public.reviewer_ad_history from public, anon, authenticated;

create table public.reviewer_ad_awards (
  deposit_request_id uuid primary key references public.deposit_requests(id),
  ad_id uuid not null references public.reviewer_ads(id),
  approved_at timestamptz not null,
  bonus_percent numeric(5,2) not null,
  minimum_deposit numeric(18,2) not null,
  bonus_amount numeric(18,2) not null
);
alter table public.reviewer_ad_awards enable row level security;
revoke all on public.reviewer_ad_awards from public, anon, authenticated;

create function public.list_active_ads()
returns table (id uuid, title text, message text, kind text, ends_at timestamptz,
  bonus_percent numeric, minimum_deposit numeric)
language sql stable security definer set search_path = ''
as $$
  select a.id, a.title, a.message, a.kind, a.ends_at, a.bonus_percent, a.minimum_deposit
  from public.reviewer_ads a
  where (select auth.uid()) is not null and not a.cancelled
    and a.starts_at <= statement_timestamp() and a.ends_at > statement_timestamp()
  order by a.starts_at, a.id;
$$;

create function public.list_reviewer_ads()
returns setof public.reviewer_ads
language plpgsql stable security definer set search_path = ''
as $$
begin
  if not public.is_transaction_reviewer() then raise exception 'Reviewer access required.'; end if;
  return query select * from public.reviewer_ads order by created_at desc;
end;
$$;

create function public.save_reviewer_ad(
  p_id uuid, p_title text, p_message text, p_kind text,
  p_starts_at timestamptz, p_ends_at timestamptz,
  p_bonus_percent numeric, p_minimum_deposit numeric
)
returns uuid language plpgsql security definer set search_path = ''
as $$
declare
  current_ad public.reviewer_ads%rowtype;
  result_id uuid;
  checked_at timestamptz;
begin
  if not public.is_transaction_reviewer() then raise exception 'Reviewer access required.'; end if;
  perform pg_catalog.pg_advisory_xact_lock(922447361);
  checked_at := clock_timestamp();
  if p_title is null or length(trim(p_title)) not between 1 and 100
    or p_message is null or length(trim(p_message)) not between 1 and 1000
    or p_kind is null or p_kind not in ('announcement', 'deposit_bonus')
    or p_starts_at is null or p_ends_at is null or p_ends_at <= p_starts_at
    or p_ends_at <= checked_at then
    raise exception 'Provide a title, message and valid future end time.';
  end if;
  if p_kind = 'deposit_bonus' and (
    p_bonus_percent is null or p_bonus_percent < 0.01 or p_bonus_percent > 100
    or p_bonus_percent <> round(p_bonus_percent, 2)
    or p_minimum_deposit is null or p_minimum_deposit < 5 or p_minimum_deposit >= 10000000000000000
    or p_minimum_deposit <> round(p_minimum_deposit, 2)) then
    raise exception 'Bonus must be 0.01%% to 100%% and minimum deposit at least $5, with at most two decimals.';
  end if;
  if p_kind = 'announcement' and (p_bonus_percent is not null or p_minimum_deposit is not null) then
    raise exception 'Announcements cannot have a deposit bonus.';
  end if;
  if p_id is not null then
    select * into current_ad from public.reviewer_ads where id = p_id for update;
    if not found or current_ad.cancelled or current_ad.ends_at <= checked_at then
      raise exception 'Ad not found, cancelled or ended. Create a new ad instead.';
    end if;
    if current_ad.kind <> p_kind then raise exception 'Ad type cannot be changed; create a new ad.'; end if;
    if current_ad.starts_at <= checked_at and p_starts_at <> current_ad.starts_at then
      raise exception 'The start time of an active ad cannot be changed.';
    end if;
  end if;
  if (p_id is null or current_ad.starts_at > checked_at) and p_starts_at < checked_at - interval '1 minute' then
    raise exception 'Start time cannot be in the past.';
  end if;
  if p_kind = 'deposit_bonus' then
    if p_starts_at < timestamptz '2026-12-03 10:30:00+02'
      and p_ends_at > timestamptz '2026-11-30 10:30:00+02' then
      raise exception 'Bonus overlaps the existing 25%% offer.';
    end if;
    if exists (select 1 from public.reviewer_ads a
      where a.kind = 'deposit_bonus' and not a.cancelled and a.id is distinct from p_id
        and a.starts_at < p_ends_at and a.ends_at > p_starts_at) then
      raise exception 'Deposit bonus promotions cannot overlap.';
    end if;
  end if;
  if p_id is null then
    insert into public.reviewer_ads (title, message, kind, starts_at, ends_at, bonus_percent, minimum_deposit, created_by)
    values (trim(p_title), trim(p_message), p_kind, p_starts_at, p_ends_at, p_bonus_percent, p_minimum_deposit, (select auth.uid()))
    returning id into result_id;
  else
    update public.reviewer_ads set title = trim(p_title), message = trim(p_message),
      starts_at = p_starts_at, ends_at = p_ends_at, bonus_percent = p_bonus_percent,
      minimum_deposit = p_minimum_deposit, updated_at = checked_at
    where id = p_id returning id into result_id;
  end if;
  insert into public.reviewer_ad_history (ad_id, actor_id, snapshot)
  select id, (select auth.uid()), to_jsonb(a) from public.reviewer_ads a where id = result_id;
  return result_id;
end;
$$;

create function public.cancel_reviewer_ad(p_id uuid)
returns void language plpgsql security definer set search_path = ''
as $$
begin
  if not public.is_transaction_reviewer() then raise exception 'Reviewer access required.'; end if;
  perform pg_catalog.pg_advisory_xact_lock(922447361);
  update public.reviewer_ads set cancelled = true, updated_at = clock_timestamp()
  where id = p_id and not cancelled and ends_at > clock_timestamp();
  if not found then raise exception 'Ad not found, already cancelled or ended.'; end if;
  insert into public.reviewer_ad_history (ad_id, actor_id, snapshot)
  select id, (select auth.uid()), to_jsonb(a) from public.reviewer_ads a where id = p_id;
end;
$$;

create or replace function public.award_deposit_promotion()
returns trigger language plpgsql security definer set search_path = ''
as $$
declare bonus_amount numeric; selected_ad public.reviewer_ads%rowtype; approved_at timestamptz; inserted_reference text;
begin
  if new.status = 'confirmed' and old.status is distinct from new.status then
    perform pg_catalog.pg_advisory_xact_lock(922447361);
    approved_at := clock_timestamp();
    if new.amount_usd >= 50
      and new.created_at >= timestamptz '2026-11-27 08:30:00+02'
      and new.created_at < timestamptz '2026-11-28 08:30:00+02' then
      bonus_amount := round(new.amount_usd * 0.5, 2);
    elsif new.created_at >= timestamptz '2026-11-30 10:30:00+02'
      and new.created_at < timestamptz '2026-12-03 10:30:00+02' then
      bonus_amount := round(new.amount_usd * 0.25, 2);
    else
      select * into selected_ad from public.reviewer_ads
      where kind = 'deposit_bonus' and not cancelled and starts_at <= approved_at
        and ends_at > approved_at and minimum_deposit <= new.amount_usd;
      if found then bonus_amount := round(new.amount_usd * selected_ad.bonus_percent / 100, 2); end if;
    end if;
    if bonus_amount > 0 then
      insert into public.ledger_entries (user_id, entry_type, amount_usd, status, reference)
      values (new.user_id, 'adjustment', bonus_amount, 'confirmed', 'deposit-promotion:' || new.id::text)
      on conflict (reference) do nothing returning reference into inserted_reference;
      if inserted_reference is not null and selected_ad.id is not null then
        insert into public.reviewer_ad_awards (deposit_request_id, ad_id, approved_at, bonus_percent, minimum_deposit, bonus_amount)
        values (new.id, selected_ad.id, approved_at, selected_ad.bonus_percent, selected_ad.minimum_deposit, bonus_amount);
      end if;
    end if;
  end if;
  return new;
end;
$$;

revoke all on function public.list_active_ads(), public.list_reviewer_ads(),
  public.save_reviewer_ad(uuid,text,text,text,timestamptz,timestamptz,numeric,numeric),
  public.cancel_reviewer_ad(uuid) from public, anon, authenticated;
grant execute on function public.list_active_ads(), public.list_reviewer_ads(),
  public.save_reviewer_ad(uuid,text,text,text,timestamptz,timestamptz,numeric,numeric),
  public.cancel_reviewer_ad(uuid) to authenticated;
