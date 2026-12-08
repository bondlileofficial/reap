alter table public.profiles
  add column account_frozen boolean not null default false;

create table public.reviewer_account_freeze_changes (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.profiles (id) on delete restrict,
  reviewer_id uuid not null references auth.users (id) on delete restrict,
  is_frozen boolean not null,
  previous_banned_until timestamptz,
  changed_at timestamptz not null default clock_timestamp()
);

create index reviewer_account_freeze_changes_user_idx
  on public.reviewer_account_freeze_changes (user_id, changed_at desc);

alter table public.reviewer_account_freeze_changes enable row level security;
revoke all on public.reviewer_account_freeze_changes from public, anon, authenticated;

create or replace function public.get_my_qualifying_referral_count()
returns bigint
language sql
stable
security definer
set search_path = ''
as $$
  select count(*)::bigint
  from public.profiles referral
  where referral.referred_by = (select auth.uid())
    and (
      (select coalesce(sum(deposit.amount_usd), 0)
       from public.deposit_requests deposit
       where deposit.user_id = referral.id and deposit.status = 'confirmed') >= 5
      or exists (
        select 1
        from public.reviewer_surprise_credits gift
        join public.ledger_entries entry on entry.id = gift.ledger_entry_id
        where gift.user_id = referral.id
          and gift.amount_usd = 5.00
          and entry.entry_type = 'adjustment'
          and entry.status = 'confirmed'
      )
    );
$$;

revoke all on function public.get_my_qualifying_referral_count() from public, anon;
grant execute on function public.get_my_qualifying_referral_count() to authenticated;

drop function public.list_reviewer_referral_users();

create function public.list_reviewer_referral_users()
returns table (
  user_id uuid,
  email text,
  display_name text,
  phone_number text,
  referral_code text,
  referred_by uuid,
  referrer_name text,
  referrer_email text,
  referrer_code text,
  created_at timestamptz,
  account_frozen boolean
)
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if not public.is_transaction_reviewer() then
    raise exception 'Reviewer access required.';
  end if;

  return query
  select p.id, u.email::text, p.display_name, p.phone_number, p.referral_code,
    p.referred_by, r.display_name, ru.email::text, r.referral_code, p.created_at, p.account_frozen
  from public.profiles p
  join auth.users u on u.id = p.id
  left join public.profiles r on r.id = p.referred_by
  left join auth.users ru on ru.id = r.id
  order by p.created_at desc, p.id;
end;
$$;

create function public.set_reviewer_account_frozen(p_user_id uuid, p_frozen boolean)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  current_frozen boolean;
  previous_banned_until timestamptz;
begin
  if not public.is_transaction_reviewer() then
    raise exception 'Reviewer access required.';
  end if;
  if p_frozen is null then
    raise exception 'Choose whether to freeze or unfreeze the account.';
  end if;
  if p_user_id = (select auth.uid()) then
    raise exception 'Reviewers cannot freeze or unfreeze their own account.';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(922447362);

  select p.account_frozen into current_frozen
  from public.profiles p
  where p.id = p_user_id
  for update;

  if not found then
    raise exception 'User profile not found.';
  end if;
  if current_frozen = p_frozen then
    return;
  end if;

  if p_frozen then
    select u.banned_until into previous_banned_until
    from auth.users u where u.id = p_user_id for update;

    update auth.users
    set banned_until = clock_timestamp() + interval '100 years'
    where id = p_user_id;

    if not found then
      raise exception 'Auth account not found.';
    end if;
  else
    select changes.previous_banned_until into previous_banned_until
    from public.reviewer_account_freeze_changes changes
    where changes.user_id = p_user_id and changes.is_frozen
    order by changes.changed_at desc
    limit 1;

    update auth.users set banned_until = previous_banned_until where id = p_user_id;
    if not found then
      raise exception 'Auth account not found.';
    end if;
  end if;

  update public.profiles set account_frozen = p_frozen where id = p_user_id;

  insert into public.reviewer_account_freeze_changes (
    user_id, reviewer_id, is_frozen, previous_banned_until
  ) values (
    p_user_id, (select auth.uid()), p_frozen,
    case when p_frozen then previous_banned_until else null end
  );
end;
$$;

revoke all on function public.list_reviewer_referral_users() from public, anon;
revoke all on function public.set_reviewer_account_frozen(uuid, boolean) from public, anon;
grant execute on function public.list_reviewer_referral_users() to authenticated;
grant execute on function public.set_reviewer_account_frozen(uuid, boolean) to authenticated;