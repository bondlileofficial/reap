create function public.get_my_qualifying_referral_count()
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
      select coalesce(sum(deposit.amount_usd), 0)
      from public.deposit_requests deposit
      where deposit.user_id = referral.id
        and deposit.status = 'confirmed'
    ) >= 5;
$$;

revoke all on function public.get_my_qualifying_referral_count()
  from public, anon;
grant execute on function public.get_my_qualifying_referral_count()
  to authenticated;

create or replace function public.request_withdrawal(
  p_amount_usd numeric,
  p_network text,
  p_destination_address text
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  requesting_user uuid := (select auth.uid());
  account_balance numeric(18, 2);
  fee_amount numeric(18, 2);
  payout_amount numeric(18, 2);
  qualifying_referrals bigint;
  request_id uuid;
begin
  if requesting_user is null then
    raise exception 'You must be signed in to request a withdrawal.';
  end if;

  if p_amount_usd is null
    or p_amount_usd < 5
    or p_amount_usd <> round(p_amount_usd, 2) then
    raise exception 'Withdrawal amount must be at least $5.00 and use cents.';
  end if;

  if p_network is null or p_network not in ('TRC20', 'BEP20') then
    raise exception 'Unsupported withdrawal network.';
  end if;

  if p_destination_address is null
    or length(trim(p_destination_address)) not between 20 and 128 then
    raise exception 'Wallet address must be between 20 and 128 characters.';
  end if;

  perform 1
  from public.profiles
  where id = requesting_user
  for update;

  if not found then
    raise exception 'User profile was not found.';
  end if;

  qualifying_referrals := public.get_my_qualifying_referral_count();
  if qualifying_referrals < 5 then
    raise exception 'You need 5 direct referrals with confirmed deposits totaling at least $5.00 each before withdrawing.';
  end if;

  account_balance := public.available_wallet_balance(requesting_user);
  if p_amount_usd > account_balance then
    raise exception 'Withdrawal amount exceeds your available balance.';
  end if;

  fee_amount := round(p_amount_usd * 0.05, 2);
  payout_amount := p_amount_usd - fee_amount;

  insert into public.withdrawal_requests (
    user_id, amount_usd, asset, network, destination_address,
    status, fee_usd, payout_usd
  )
  values (
    requesting_user, p_amount_usd, 'USDT', p_network, trim(p_destination_address),
    'pending', fee_amount, payout_amount
  )
  returning id into request_id;

  return request_id;
end;
$$;

revoke all on function public.request_withdrawal(numeric, text, text)
  from public, anon;
grant execute on function public.request_withdrawal(numeric, text, text)
  to authenticated;
