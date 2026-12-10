insert into public.plans (amount_usd, daily_task_limit, term_days, daily_reward_usd, active)
values
  (800, 10, 365, 32, true),
  (1000, 10, 365, 40, true),
  (1500, 10, 365, 60, true),
  (2000, 10, 365, 80, true),
  (2500, 10, 365, 100, true),
  (5000, 10, 365, 200, true)
on conflict (amount_usd) do nothing;