create extension if not exists pg_cron with schema pg_catalog;

select cron.schedule(
  'weekly-referral-rewards',
  '* * * * *',
  'select public.process_weekly_referral_rewards()'
);
