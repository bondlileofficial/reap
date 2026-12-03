alter table public.deposit_requests
  drop constraint if exists deposit_requests_asset_check,
  drop constraint if exists deposit_requests_network_check;

alter table public.deposit_requests
  add constraint deposit_requests_asset_check
    check (asset in ('USDT', 'USD')),
  add constraint deposit_requests_network_check
    check (network in ('TRC20', 'BEP20', 'ECOCASH'));

alter table public.withdrawal_requests
  drop constraint if exists withdrawal_requests_asset_check,
  drop constraint if exists withdrawal_requests_network_check,
  drop constraint if exists withdrawal_requests_destination_address_check;

alter table public.withdrawal_requests
  add constraint withdrawal_requests_asset_check
    check (asset in ('USDT', 'USD')),
  add constraint withdrawal_requests_network_check
    check (network in ('TRC20', 'BEP20', 'ECOCASH')),
  add constraint withdrawal_requests_destination_address_check
    check (length(trim(destination_address)) between 9 and 128);

create table public.ecocash_deposit_accounts (
  id uuid primary key default gen_random_uuid(),
  account_name text not null check (length(trim(account_name)) between 2 and 120),
  phone_number text not null unique check (phone_number ~ '^\+?[0-9]{9,15}$'),
  active boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create unique index ecocash_deposit_accounts_one_active_idx
  on public.ecocash_deposit_accounts ((active))
  where active;

create table public.withdrawal_agents (
  id uuid primary key default gen_random_uuid(),
  full_name text not null check (length(trim(full_name)) between 2 and 120),
  phone_number text not null unique check (phone_number ~ '^\+?[0-9]{9,15}$'),
  active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.deposit_requests
  add column ecocash_account_id uuid references public.ecocash_deposit_accounts(id) on delete restrict;

alter table public.withdrawal_requests
  add column assigned_agent_id uuid references public.withdrawal_agents(id) on delete restrict,
  add column agent_assigned_at timestamptz;

alter table public.ecocash_deposit_accounts enable row level security;
alter table public.withdrawal_agents enable row level security;
revoke all on public.ecocash_deposit_accounts, public.withdrawal_agents
  from public, anon, authenticated;

create or replace function public.normalize_ecocash_number(p_number text)
returns text
language plpgsql
immutable
set search_path = ''
as $$
declare
  normalized text := regexp_replace(coalesce(p_number, ''), '[^0-9+]', '', 'g');
begin
  if normalized !~ '^\+?[0-9]{9,15}$' then
    raise exception 'EcoCash number must contain 9 to 15 digits.';
  end if;
  return normalized;
end;
$$;

revoke all on function public.normalize_ecocash_number(text)
  from public, anon, authenticated;

create or replace function public.get_active_ecocash_deposit_account()
returns table (
  id uuid,
  account_name text,
  phone_number text
)
language sql
stable
security definer
set search_path = ''
as $$
  select account.id, account.account_name, account.phone_number
  from public.ecocash_deposit_accounts account
  where account.active
  limit 1;
$$;

revoke all on function public.get_active_ecocash_deposit_account()
  from public, anon;
grant execute on function public.get_active_ecocash_deposit_account()
  to authenticated;

create or replace function public.get_ecocash_management()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if not public.is_transaction_reviewer() then
    raise exception 'You are not authorized to manage EcoCash payment details.';
  end if;

  return jsonb_build_object(
    'deposit_accounts', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', account.id,
        'account_name', account.account_name,
        'phone_number', account.phone_number,
        'active', account.active
      ) order by account.active desc, account.created_at desc)
      from public.ecocash_deposit_accounts account
    ), '[]'::jsonb),
    'withdrawal_agents', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', agent.id,
        'full_name', agent.full_name,
        'phone_number', agent.phone_number,
        'active', agent.active
      ) order by agent.active desc, agent.created_at desc)
      from public.withdrawal_agents agent
    ), '[]'::jsonb)
  );
end;
$$;

revoke all on function public.get_ecocash_management()
  from public, anon;
grant execute on function public.get_ecocash_management()
  to authenticated;

create or replace function public.save_ecocash_deposit_account(
  p_account_id uuid,
  p_account_name text,
  p_phone_number text,
  p_active boolean
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  normalized_number text := public.normalize_ecocash_number(p_phone_number);
  account_name text := trim(coalesce(p_account_name, ''));
  account_id uuid;
begin
  if not public.is_transaction_reviewer() then
    raise exception 'You are not authorized to manage EcoCash deposit accounts.';
  end if;
  if length(account_name) not between 2 and 120 then
    raise exception 'Enter an account holder name between 2 and 120 characters.';
  end if;

  if coalesce(p_active, false) then
    update public.ecocash_deposit_accounts
    set active = false, updated_at = now()
    where active and id is distinct from p_account_id;
  end if;

  if p_account_id is null then
    insert into public.ecocash_deposit_accounts (account_name, phone_number, active)
    values (account_name, normalized_number, coalesce(p_active, false))
    returning id into account_id;
  else
    update public.ecocash_deposit_accounts
    set account_name = account_name,
        phone_number = normalized_number,
        active = coalesce(p_active, false),
        updated_at = now()
    where id = p_account_id
    returning id into account_id;

    if account_id is null then
      raise exception 'EcoCash deposit account was not found.';
    end if;
  end if;

  return account_id;
end;
$$;

revoke all on function public.save_ecocash_deposit_account(uuid, text, text, boolean)
  from public, anon;
grant execute on function public.save_ecocash_deposit_account(uuid, text, text, boolean)
  to authenticated;

create or replace function public.save_withdrawal_agent(
  p_agent_id uuid,
  p_full_name text,
  p_phone_number text,
  p_active boolean
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  normalized_number text := public.normalize_ecocash_number(p_phone_number);
  full_name text := trim(coalesce(p_full_name, ''));
  agent_id uuid;
begin
  if not public.is_transaction_reviewer() then
    raise exception 'You are not authorized to manage withdrawal agents.';
  end if;
  if length(full_name) not between 2 and 120 then
    raise exception 'Enter an agent name between 2 and 120 characters.';
  end if;

  if p_agent_id is null then
    insert into public.withdrawal_agents (full_name, phone_number, active)
    values (full_name, normalized_number, coalesce(p_active, true))
    returning id into agent_id;
  else
    update public.withdrawal_agents
    set full_name = full_name,
        phone_number = normalized_number,
        active = coalesce(p_active, true),
        updated_at = now()
    where id = p_agent_id
    returning id into agent_id;

    if agent_id is null then
      raise exception 'Withdrawal agent was not found.';
    end if;
  end if;

  return agent_id;
end;
$$;

revoke all on function public.save_withdrawal_agent(uuid, text, text, boolean)
  from public, anon;
grant execute on function public.save_withdrawal_agent(uuid, text, text, boolean)
  to authenticated;

create or replace function public.assign_withdrawal_agent(
  p_request_id uuid,
  p_agent_id uuid
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  request_id uuid;
begin
  if not public.is_transaction_reviewer() then
    raise exception 'You are not authorized to assign withdrawal agents.';
  end if;
  if not exists (
    select 1 from public.withdrawal_agents
    where id = p_agent_id and active
  ) then
    raise exception 'Select an active withdrawal agent.';
  end if;

  update public.withdrawal_requests
  set assigned_agent_id = p_agent_id,
      agent_assigned_at = now(),
      status = 'processing'
  where id = p_request_id
    and network = 'ECOCASH'
    and status in ('pending', 'processing')
  returning id into request_id;

  if request_id is null then
    raise exception 'EcoCash withdrawal request was not found or is not awaiting payment.';
  end if;
  return request_id;
end;
$$;

revoke all on function public.assign_withdrawal_agent(uuid, uuid)
  from public, anon;
grant execute on function public.assign_withdrawal_agent(uuid, uuid)
  to authenticated;

create or replace function public.request_deposit(
  p_amount_usd numeric,
  p_network text,
  p_provider_reference text,
  p_proof_path text
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  requesting_user uuid := (select auth.uid());
  active_ecocash_account uuid;
  request_id uuid;
begin
  if requesting_user is null then
    raise exception 'You must be signed in to create a deposit request.';
  end if;
  if p_amount_usd is null
    or p_amount_usd < 5
    or p_amount_usd <> round(p_amount_usd, 2) then
    raise exception 'Deposit amount must be at least $5.00 and use cents.';
  end if;
  if p_network not in ('TRC20', 'ECOCASH') then
    raise exception 'Choose USDT TRC20 or EcoCash.';
  end if;
  if p_network = 'TRC20'
    and p_provider_reference is not null
    and trim(p_provider_reference) !~ '^[A-Fa-f0-9]{64}$' then
    raise exception 'TRON transaction ID must contain 64 hexadecimal characters.';
  end if;
  if p_network = 'ECOCASH' then
    p_provider_reference := null;
    select id into active_ecocash_account
    from public.ecocash_deposit_accounts
    where active;
    if active_ecocash_account is null then
      raise exception 'EcoCash deposits are temporarily unavailable. Try again later.';
    end if;
  end if;
  if p_proof_path is null
    or p_proof_path !~ ('^' || requesting_user::text || '/[A-Fa-f0-9-]{36}\.(jpg|png|webp)$')
    or not exists (
      select 1 from storage.objects
      where bucket_id = 'deposit-proofs' and name = p_proof_path
    ) then
    raise exception 'Upload a valid deposit screenshot before submitting the request.';
  end if;

  insert into public.deposit_requests (
    user_id, amount_usd, asset, network, status, provider_reference,
    proof_path, ecocash_account_id
  )
  values (
    requesting_user,
    p_amount_usd,
    case when p_network = 'ECOCASH' then 'USD' else 'USDT' end,
    p_network,
    'pending',
    nullif(lower(trim(p_provider_reference)), ''),
    p_proof_path,
    active_ecocash_account
  )
  returning id into request_id;

  return request_id;
end;
$$;

revoke all on function public.request_deposit(numeric, text, text, text)
  from public, anon;
grant execute on function public.request_deposit(numeric, text, text, text)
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
  if p_network not in ('TRC20', 'BEP20', 'ECOCASH') then
    raise exception 'Unsupported withdrawal network.';
  end if;
  if p_network = 'ECOCASH' then
    p_destination_address := public.normalize_ecocash_number(p_destination_address);
  elsif p_destination_address is null
    or length(trim(p_destination_address)) not between 20 and 128 then
    raise exception 'Wallet address must be between 20 and 128 characters.';
  end if;

  perform 1 from public.profiles where id = requesting_user for update;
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
    requesting_user,
    p_amount_usd,
    case when p_network = 'ECOCASH' then 'USD' else 'USDT' end,
    p_network,
    trim(p_destination_address),
    'pending',
    fee_amount,
    payout_amount
  )
  returning id into request_id;

  return request_id;
end;
$$;

revoke all on function public.request_withdrawal(numeric, text, text)
  from public, anon;
grant execute on function public.request_withdrawal(numeric, text, text)
  to authenticated;

create or replace function public.require_ecocash_withdrawal_agent()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if new.network = 'ECOCASH'
    and new.status = 'paid'
    and (
      new.assigned_agent_id is null
      or not exists (
        select 1
        from public.withdrawal_agents
        where id = new.assigned_agent_id and active
      )
    ) then
    raise exception 'Assign an active withdrawal agent before marking this EcoCash withdrawal paid.';
  end if;
  return new;
end;
$$;

revoke all on function public.require_ecocash_withdrawal_agent()
  from public, anon, authenticated;

drop trigger if exists withdrawal_requests_ecocash_agent_guard
  on public.withdrawal_requests;
create trigger withdrawal_requests_ecocash_agent_guard
  before update on public.withdrawal_requests
  for each row execute function public.require_ecocash_withdrawal_agent();

drop function if exists public.get_transaction_review_queue();
create function public.get_transaction_review_queue()
returns table (
  request_type text,
  id uuid,
  user_id uuid,
  user_email text,
  display_name text,
  amount_usd numeric,
  asset text,
  network text,
  status text,
  created_at timestamptz,
  proof_path text,
  destination_address text,
  assigned_agent_id uuid,
  assigned_agent_name text,
  assigned_agent_phone text
)
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not public.is_transaction_reviewer() then
    raise exception 'You are not authorized to review transaction requests.';
  end if;

  return query
    select
      'deposit'::text, d.id, d.user_id, u.email::text, p.display_name,
      d.amount_usd, d.asset, d.network, d.status, d.created_at,
      d.proof_path, null::text, null::uuid, null::text, null::text
    from public.deposit_requests d
    join auth.users u on u.id = d.user_id
    left join public.profiles p on p.id = d.user_id
    where d.status = 'pending'
    union all
    select
      'withdrawal'::text, w.id, w.user_id, u.email::text, p.display_name,
      w.amount_usd, w.asset, w.network, w.status, w.created_at,
      null::text, w.destination_address, w.assigned_agent_id,
      agent.full_name, agent.phone_number
    from public.withdrawal_requests w
    join auth.users u on u.id = w.user_id
    left join public.profiles p on p.id = w.user_id
    left join public.withdrawal_agents agent on agent.id = w.assigned_agent_id
    where w.status in ('pending', 'processing')
    order by created_at;
end;
$$;

revoke all on function public.get_transaction_review_queue()
  from public, anon;
grant execute on function public.get_transaction_review_queue()
  to authenticated;
