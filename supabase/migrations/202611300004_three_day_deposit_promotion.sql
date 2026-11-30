create or replace function public.award_deposit_promotion()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  bonus_amount numeric;
begin
  if new.status = 'confirmed' and old.status is distinct from new.status then
    if new.amount_usd >= 50
      and new.created_at >= timestamptz '2026-11-27 08:30:00+02'
      and new.created_at < timestamptz '2026-11-28 08:30:00+02' then
      bonus_amount := round(new.amount_usd * 0.5, 2);
    elsif new.created_at >= timestamptz '2026-11-30 10:30:00+02'
      and new.created_at < timestamptz '2026-12-03 10:30:00+02' then
      bonus_amount := round(new.amount_usd * 0.25, 2);
    end if;

    if bonus_amount > 0 then
      insert into public.ledger_entries (user_id, entry_type, amount_usd, status, reference)
      values (
        new.user_id, 'adjustment', bonus_amount, 'confirmed',
        'deposit-promotion:' || new.id::text
      )
      on conflict (reference) do nothing;
    end if;
  end if;
  return new;
end;
$$;
