create or replace function public.get_reviewer_account_activity(
  p_user_id uuid,
  p_kind text,
  p_offset integer default 0,
  p_limit integer default 25
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  result jsonb;
begin
  if not public.is_transaction_reviewer() then
    raise exception 'Reviewer access required.';
  end if;
  if not exists (select 1 from public.profiles where id = p_user_id) then
    raise exception 'User profile not found.';
  end if;
  if p_kind is null or p_kind not in ('deposits', 'tasks', 'withdrawals', 'referrals') then
    raise exception 'Choose a valid activity type.';
  end if;
  if p_offset is null or p_offset < 0 or p_limit is null or p_limit < 1 or p_limit > 50 then
    raise exception 'Invalid activity page.';
  end if;

  with recursive downline as (
    select profile.id, profile.referred_by, profile.created_at, 1 as level, array[p_user_id, profile.id] as path
    from public.profiles profile
    where p_kind = 'referrals' and profile.referred_by = p_user_id
    union all
    select profile.id, profile.referred_by, profile.created_at, downline.level + 1, downline.path || profile.id
    from public.profiles profile
    join downline on profile.referred_by = downline.id
    where downline.level < 3 and not profile.id = any(downline.path)
  ), activity as (
    select deposit.id as item_id, deposit.created_at as occurred_at,
      jsonb_build_object('id', deposit.id, 'created_at', deposit.created_at, 'amount_usd', deposit.amount_usd,
        'asset', deposit.asset, 'network', deposit.network, 'status', deposit.status) as item
    from public.deposit_requests deposit
    where p_kind = 'deposits' and deposit.user_id = p_user_id
    union all
    select withdrawal.id, withdrawal.created_at,
      jsonb_build_object('id', withdrawal.id, 'created_at', withdrawal.created_at, 'amount_usd', withdrawal.amount_usd,
        'fee_usd', withdrawal.fee_usd, 'payout_usd', withdrawal.payout_usd, 'asset', withdrawal.asset,
        'network', withdrawal.network, 'status', withdrawal.status, 'destination_address', withdrawal.destination_address)
    from public.withdrawal_requests withdrawal
    where p_kind = 'withdrawals' and withdrawal.user_id = p_user_id
    union all
    select completion.id, coalesce(completion.completed_at, completion.created_at),
      jsonb_build_object('id', completion.id, 'completed_at', coalesce(completion.completed_at, completion.created_at),
        'title', task.title, 'reward_usd', reward.amount_usd)
    from public.task_completions completion
    join public.tasks task on task.id = completion.task_id
    left join public.ledger_entries reward on reward.reference = 'task_completion:' || completion.id::text
      and reward.user_id = p_user_id and reward.entry_type = 'task_reward' and reward.status = 'confirmed'
    where p_kind = 'tasks' and completion.user_id = p_user_id and completion.status = 'approved'
    union all
    select downline.id, downline.created_at,
      jsonb_build_object('id', downline.id, 'created_at', downline.created_at, 'level', downline.level,
        'display_name', profile.display_name, 'email', account.email, 'referred_by', downline.referred_by)
    from downline
    join public.profiles profile on profile.id = downline.id
    join auth.users account on account.id = downline.id
  ), page as (
    select activity.*, row_number() over (order by occurred_at desc, item_id desc) as page_row
    from activity
    order by occurred_at desc, item_id desc
    limit (p_limit + 1) offset p_offset
  )
  select jsonb_build_object(
    'items', coalesce(jsonb_agg(item order by page_row) filter (where page_row <= p_offset + p_limit), '[]'::jsonb),
    'has_more', count(*) > p_limit
  ) into result from page;

  return result;
end;
$$;

revoke all on function public.get_reviewer_account_activity(uuid, text, integer, integer) from public, anon;
grant execute on function public.get_reviewer_account_activity(uuid, text, integer, integer) to authenticated;