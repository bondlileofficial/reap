-- Fix ambiguous column/variable names that made agent and account updates fail.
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
  v_number text := public.normalize_ecocash_number(p_phone_number);
  v_name text := trim(coalesce(p_full_name, ''));
  v_agent_id uuid;
begin
  if not public.is_transaction_reviewer() then
    raise exception 'You are not authorized to manage withdrawal agents.';
  end if;
  if length(v_name) not between 2 and 120 then
    raise exception 'Enter an agent name between 2 and 120 characters.';
  end if;

  if p_agent_id is null then
    insert into public.withdrawal_agents (full_name, phone_number, active)
    values (v_name, v_number, coalesce(p_active, true))
    returning id into v_agent_id;
  else
    update public.withdrawal_agents
    set full_name = v_name,
        phone_number = v_number,
        active = coalesce(p_active, true),
        updated_at = now()
    where id = p_agent_id
    returning id into v_agent_id;

    if v_agent_id is null then
      raise exception 'Withdrawal agent was not found.';
    end if;
  end if;

  return v_agent_id;
end;
$$;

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
  v_number text := public.normalize_ecocash_number(p_phone_number);
  v_name text := trim(coalesce(p_account_name, ''));
  v_account_id uuid;
begin
  if not public.is_transaction_reviewer() then
    raise exception 'You are not authorized to manage EcoCash deposit accounts.';
  end if;
  if length(v_name) not between 2 and 120 then
    raise exception 'Enter an account holder name between 2 and 120 characters.';
  end if;

  if coalesce(p_active, false) then
    update public.ecocash_deposit_accounts
    set active = false, updated_at = now()
    where active and id is distinct from p_account_id;
  end if;

  if p_account_id is null then
    insert into public.ecocash_deposit_accounts (account_name, phone_number, active)
    values (v_name, v_number, coalesce(p_active, false))
    returning id into v_account_id;
  else
    update public.ecocash_deposit_accounts
    set account_name = v_name,
        phone_number = v_number,
        active = coalesce(p_active, false),
        updated_at = now()
    where id = p_account_id
    returning id into v_account_id;

    if v_account_id is null then
      raise exception 'EcoCash deposit account was not found.';
    end if;
  end if;

  return v_account_id;
end;
$$;

-- A null agent clears the assignment so the reviewer can switch or unassign.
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
  v_request_id uuid;
begin
  if not public.is_transaction_reviewer() then
    raise exception 'You are not authorized to assign withdrawal agents.';
  end if;
  if p_agent_id is not null and not exists (
    select 1 from public.withdrawal_agents
    where id = p_agent_id and active
  ) then
    raise exception 'Select an active withdrawal agent.';
  end if;

  update public.withdrawal_requests
  set assigned_agent_id = p_agent_id,
      agent_assigned_at = case when p_agent_id is null then null else now() end,
      status = case when p_agent_id is null then 'pending' else 'processing' end
  where id = p_request_id
    and network = 'ECOCASH'
    and status in ('pending', 'processing')
  returning id into v_request_id;

  if v_request_id is null then
    raise exception 'EcoCash withdrawal request was not found or is not awaiting payment.';
  end if;
  return v_request_id;
end;
$$;

-- Removes an agent; keeps it as inactive if past payouts still reference it.
create or replace function public.delete_withdrawal_agent(p_agent_id uuid)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not public.is_transaction_reviewer() then
    raise exception 'You are not authorized to manage withdrawal agents.';
  end if;

  update public.withdrawal_requests
  set assigned_agent_id = null, agent_assigned_at = null, status = 'pending'
  where assigned_agent_id = p_agent_id and status in ('pending', 'processing');

  begin
    delete from public.withdrawal_agents where id = p_agent_id;
    return true;
  exception when foreign_key_violation then
    update public.withdrawal_agents set active = false, updated_at = now() where id = p_agent_id;
    return false;
  end;
end;
$$;

revoke all on function public.delete_withdrawal_agent(uuid) from public, anon;
grant execute on function public.delete_withdrawal_agent(uuid) to authenticated;
