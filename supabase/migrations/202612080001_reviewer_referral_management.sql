create table public.reviewer_referral_changes (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.profiles (id) on delete restrict,
  previous_referrer_id uuid references public.profiles (id) on delete restrict,
  new_referrer_id uuid references public.profiles (id) on delete restrict,
  reviewer_id uuid not null references auth.users (id) on delete restrict,
  changed_at timestamptz not null default clock_timestamp(),
  check (previous_referrer_id is distinct from new_referrer_id)
);

create index reviewer_referral_changes_user_idx
  on public.reviewer_referral_changes (user_id, changed_at desc);

alter table public.reviewer_referral_changes enable row level security;
revoke all on public.reviewer_referral_changes from public, anon, authenticated;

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
  created_at timestamptz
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
    p.referred_by, r.display_name, ru.email::text, r.referral_code, p.created_at
  from public.profiles p
  join auth.users u on u.id = p.id
  left join public.profiles r on r.id = p.referred_by
  left join auth.users ru on ru.id = r.id
  order by p.created_at desc, p.id;
end;
$$;

create function public.reassign_user_referrer(p_user_id uuid, p_referrer_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  previous_referrer_id uuid;
begin
  if not public.is_transaction_reviewer() then
    raise exception 'Reviewer access required.';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(922447361);

  select p.referred_by into previous_referrer_id
  from public.profiles p
  where p.id = p_user_id
  for update;

  if not found then
    raise exception 'User profile not found.';
  end if;

  if p_referrer_id = p_user_id then
    raise exception 'A user cannot refer themselves.';
  end if;

  if p_referrer_id is not null and not exists (
    select 1 from public.profiles where id = p_referrer_id
  ) then
    raise exception 'Referrer profile not found.';
  end if;

  if p_referrer_id is not null and exists (
    with recursive downline(id) as (
      select p.id from public.profiles p where p.referred_by = p_user_id
      union
      select p.id from public.profiles p join downline d on p.referred_by = d.id
    )
    select 1 from downline where id = p_referrer_id
  ) then
    raise exception 'This reassignment would create a referral cycle.';
  end if;

  if previous_referrer_id is not distinct from p_referrer_id then
    return;
  end if;

  update public.profiles set referred_by = p_referrer_id where id = p_user_id;

  insert into public.reviewer_referral_changes (
    user_id, previous_referrer_id, new_referrer_id, reviewer_id
  ) values (
    p_user_id, previous_referrer_id, p_referrer_id, (select auth.uid())
  );
end;
$$;

revoke all on function public.list_reviewer_referral_users() from public, anon;
revoke all on function public.reassign_user_referrer(uuid, uuid) from public, anon;
grant execute on function public.list_reviewer_referral_users() to authenticated;
grant execute on function public.reassign_user_referrer(uuid, uuid) to authenticated;