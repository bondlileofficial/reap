alter table public.plans
  add column available_for_purchase boolean not null default true;

create function public.save_reviewer_package(
  p_id uuid, p_amount numeric, p_task_limit integer, p_task_reward numeric, p_term_days integer
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  saved_id uuid;
begin
  if not public.is_transaction_reviewer() then
    raise exception 'Reviewer access required.';
  end if;
  if p_amount is null or p_amount::text in ('NaN', 'Infinity', '-Infinity') or p_amount <= 0 or p_amount > 9999999999999999.99 or p_amount <> round(p_amount, 2)
    or p_task_limit is null or p_task_limit < 1 or p_task_limit > 10000
    or p_task_reward is null or p_task_reward::text in ('NaN', 'Infinity', '-Infinity') or p_task_reward <= 0 or p_task_reward > 999999 or p_task_reward <> round(p_task_reward, 6)
    or p_term_days is null or p_term_days < 1 or p_term_days > 36500 then
    raise exception 'Enter a valid price, task limit, task reward and term.';
  end if;
  if p_id is null then
    insert into public.plans (amount_usd, daily_task_limit, daily_reward_usd, term_days, active, available_for_purchase)
    values (p_amount, p_task_limit, p_task_reward * p_task_limit, p_term_days, true, true)
    returning id into saved_id;
  else
    update public.plans
    set daily_reward_usd = p_task_reward * daily_task_limit
    where id = p_id and active and available_for_purchase
    returning id into saved_id;
    if saved_id is null then raise exception 'Package is not available.'; end if;
  end if;
  return saved_id;
end;
$$;

create function public.remove_reviewer_package(p_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not public.is_transaction_reviewer() then raise exception 'Reviewer access required.'; end if;
  update public.plans set available_for_purchase = false where id = p_id and active and available_for_purchase;
  if not found then raise exception 'Package is not available.'; end if;
end;
$$;

create or replace function public.purchase_package(p_plan_id uuid)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  requesting_user uuid := (select auth.uid());
  package_amount numeric(18, 2);
  package_term_days integer;
  account_balance numeric(18, 2);
  package_id uuid;
begin
  if requesting_user is null then raise exception 'You must be signed in to purchase a package.'; end if;
  if p_plan_id is null then raise exception 'Select a package before purchasing.'; end if;
  perform 1 from public.profiles where id = requesting_user for update;
  if not found then raise exception 'User profile was not found.'; end if;
  select amount_usd, term_days into package_amount, package_term_days
  from public.plans where id = p_plan_id and active and available_for_purchase for share;
  if not found then raise exception 'This package is not available.'; end if;
  if package_amount in (5, 10) and exists (
    select 1 from public.user_packages where user_id = requesting_user and plan_id = p_plan_id
  ) then
    raise exception 'The $% package may only be purchased once per account.', package_amount;
  end if;
  account_balance := public.available_wallet_balance(requesting_user);
  if package_amount > account_balance then raise exception 'Your available wallet balance is not enough for this package.'; end if;
  insert into public.user_packages (user_id, plan_id, status, starts_at, ends_at)
  values (requesting_user, p_plan_id, 'active', now(), now() + make_interval(days => package_term_days))
  returning id into package_id;
  insert into public.ledger_entries (user_id, entry_type, amount_usd, status, reference)
  values (requesting_user, 'package_purchase', package_amount, 'confirmed', 'package-purchase:' || package_id::text);
  return package_id;
end;
$$;

revoke all on function public.save_reviewer_package(uuid, numeric, integer, numeric, integer) from public, anon;
revoke all on function public.remove_reviewer_package(uuid) from public, anon;
grant execute on function public.save_reviewer_package(uuid, numeric, integer, numeric, integer) to authenticated;
grant execute on function public.remove_reviewer_package(uuid) to authenticated;