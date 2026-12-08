create table public.reviewer_surprise_credits (
  id uuid primary key default gen_random_uuid(),
  ledger_entry_id uuid not null unique references public.ledger_entries (id) on delete restrict,
  user_id uuid not null references public.profiles (id) on delete restrict,
  reviewer_id uuid not null references auth.users (id) on delete restrict,
  amount_usd numeric(18, 2) not null default 5.00 check (amount_usd = 5.00),
  created_at timestamptz not null default clock_timestamp()
);

create index reviewer_surprise_credits_user_idx
  on public.reviewer_surprise_credits (user_id, created_at desc);

alter table public.reviewer_surprise_credits enable row level security;
revoke all on public.reviewer_surprise_credits from public, anon, authenticated;

alter table public.notifications drop constraint notifications_kind_check;
alter table public.notifications add constraint notifications_kind_check
  check (kind in ('support_message', 'community_message', 'task_reward', 'referral_commission',
    'weekly_referral_reward', 'deposit_approved', 'withdrawal_paid', 'watch_reminder', 'surprise_credit'));

create function public.grant_reviewer_surprise_credit(p_user_id uuid)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  credit_id uuid := pg_catalog.gen_random_uuid();
begin
  if not public.is_transaction_reviewer() then
    raise exception 'Reviewer access required.';
  end if;

  if not exists (select 1 from public.profiles where id = p_user_id) then
    raise exception 'User profile not found.';
  end if;

  insert into public.ledger_entries (id, user_id, entry_type, amount_usd, status, reference)
  values (credit_id, p_user_id, 'adjustment', 5.00, 'confirmed', 'reviewer-surprise:' || credit_id::text);

  insert into public.reviewer_surprise_credits (ledger_entry_id, user_id, reviewer_id, amount_usd)
  values (credit_id, p_user_id, (select auth.uid()), 5.00);

  insert into public.notifications (user_id, kind, source_id, title, body)
  values (
    p_user_id,
    'surprise_credit',
    credit_id,
    'A $5 surprise bonus arrived',
    'A reviewer added $5.00 to your wallet.'
  );

  return credit_id;
end;
$$;

revoke all on function public.grant_reviewer_surprise_credit(uuid) from public, anon;
grant execute on function public.grant_reviewer_surprise_credit(uuid) to authenticated;