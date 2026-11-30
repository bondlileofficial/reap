# Reap

Reap is a React app built with Vite and Supabase. Supabase Auth manages account credentials and persistent sessions. The database migration defines profiles, plans, packages, a ledger, tasks, task completions, referral attribution and commissions, verified ad revenue, and USDT deposit/withdrawal request records with row-level security.

## Set up Supabase

1. Create a project at [supabase.com](https://supabase.com/).
2. In **Project Settings → API**, copy the Project URL and the publishable key (or legacy anon key).
3. Copy `.env.example` to `.env.local` and fill in `VITE_SUPABASE_URL` and `VITE_SUPABASE_ANON_KEY`. Never put a service-role key in a `VITE_` variable or browser code.
4. In the Supabase SQL Editor, run the files in [`supabase/migrations/`](./supabase/migrations/) in filename order. If earlier migrations are already applied, run only the migrations not yet applied. Apply [`202611270003_downline_contacts.sql`](./supabase/migrations/202611270003_downline_contacts.sql) for automatic downline contact visibility.
5. In **Authentication → URL Configuration**, set the Site URL to `https://reapnow.online`. Allow each of `https://reapnow.online`, `https://www.reapnow.online`, and `https://reapnow.netlify.app` both exactly and with `/**` appended as Redirect URLs. Add `http://localhost:5173/**` only for local development. Signup confirmation emails explicitly redirect to the origin where the user registered. Wait for DNS and HTTPS to be ready before sharing the new URL.
6. In **Authentication → Email Templates → Reset password**, configure the email to display the six-digit verification value with `{{ .Token }}`. The app uses this code to verify the reset request; a link-only recovery template will not work with the code-entry screen. Review the Supabase email rate limits and SMTP settings before production use.
7. Start the app with `npm run dev`.

Without Supabase environment variables, the dashboard opens in preview mode so it can be explored without a database connection. Account features, referral data, and crypto actions remain unavailable in preview mode. Once configured, users can create accounts and sign in; the website enforces a five-minute maximum session and requires sign-in again if the site is closed for more than ten seconds. New users must enter a valid referral code or follow a `https://your-site/?ref=REFERRALCODE` link. Existing `https://your-site/REFERRALCODE` links also work. Email confirmation behavior is controlled in the Supabase Auth settings.

## Deploy to Netlify

1. Push this project to a Git provider such as GitHub, GitLab, or Bitbucket.
2. In Netlify, select **Add new site → Import an existing project**, authorize the provider, and choose this repository. Netlify reads [`netlify.toml`](./netlify.toml) for the build command (`npm run build`) and publish directory (`dist`).
3. If enabling Supabase, set `VITE_SUPABASE_URL` and `VITE_SUPABASE_ANON_KEY` in **Site configuration → Environment variables**, then trigger a new deploy. These are public client values; do not set a service-role key.
4. Attach `reapnow.online` to the existing Netlify project and wait for DNS propagation and a valid HTTPS certificate. Configure Supabase authentication URLs as described above; retain the Netlify URL to support existing links. Both domains use the same deployment and Supabase project.

The referral page displays a copyable invite URL; opening it takes a new visitor to signup with the referral code prefilled. A referred user's first approved deposit pays 10% to their direct referrer, 5% to the second-level referrer and 3% to the third-level referrer, credited once to each recipient's ledger on approval. The additional levels apply only to first deposits approved after migration 202611270002; previously confirmed deposits are not rewarded retroactively. No new ad-revenue commissions are awarded. Existing referral and ledger history is retained and included in displayed earnings; a user with an earlier confirmed deposit is not eligible on a later deposit. Names, emails and phone numbers of existing and new downliners are visible to their own uplines up to three levels, including members who previously opted out. The old sharing preference is retained for compatibility but no longer controls visibility. Missing phone numbers are shown as not provided.

## Security and next steps

Withdrawals require five direct referrals, each with at least $5 in total confirmed deposits. Pending or rejected deposits and indirect referrals do not count. Apply migration [`202611300001_withdrawal_referral_requirement.sql`](./supabase/migrations/202611300001_withdrawal_referral_requirement.sql) before deploying the matching website.

Support chat and the invitation-only community require [`202611300002_support_community_chat.sql`](./supabase/migrations/202611300002_support_community_chat.sql) and the [`chat-attachment-urls`](./supabase/functions/chat-attachment-urls/index.ts) Supabase Edge Function. Deploy the function with `supabase functions deploy chat-attachment-urls`; it uses the standard server-side Supabase URL, anon key and service-role key environment variables. Never expose the service-role key to the browser. After applying the migration, configure the single support agent in the Supabase SQL Editor using the exact email for the intended reviewer account; replace the placeholder locally and do not commit the email to the repository:

```sql
insert into public.chat_support_agent (user_id)
select u.id
from auth.users u
join public.transaction_review_admins a on a.user_id = u.id
where lower(u.email) = lower('reviewer@example.com');
```

Confirm that the statement inserted exactly one row. Until an agent is configured, support chat is unavailable. Only that account can read the support inbox and add community members by their account email. Other users see the agent as “Support,” not the agent's identity. Support conversations are private to the customer and agent; community messages are visible to all added members. Messages refresh while the chat page is open. Attachments are stored in a private bucket and limited to JPG, PNG, WebP or PDF files up to 5 MB; links expire and are refreshed while the page is open. Users should not share passwords or other sensitive information in chat.

Row-level security restricts personal records to their owner. The browser can update only the signed-in user's profile name and phone number; email is managed by Supabase Auth and shown as read-only in Settings. Ledger, task completion, verified ad revenue, referral commission, deposit, and package writes are intentionally not available to the browser. Withdrawal requests are created through a database function that checks the authenticated user's confirmed balance, reserves pending requests, and records the fee and net payout; never expose a service-role key in React.

Deposit requests require a screenshot (JPG, PNG, or WebP up to 5 MB), stored in the private `deposit-proofs` bucket. The admin-only **Review** page shows pending requests and uses short-lived signed links to display proofs. To grant access, first sign in to Reap with the operator's account, then run this once in the Supabase SQL Editor (replace the email):

```sql
insert into public.transaction_review_admins (user_id)
select id from auth.users where lower(email) = lower('operator@example.com')
on conflict (user_id) do nothing;
```

The allowlist is empty by default, so no account has review access until an operator is explicitly added. The page's database functions independently verify reviewer authorization. Verify deposits on-chain before using **Approve & credit**; approval confirms the request and adds a confirmed deposit ledger entry and, when eligible, a direct referral commission in the same transaction. For withdrawals, send the payout manually first, then use **Approve & mark paid** to debit the wallet and mark the request paid. Rejection does not credit a deposit and releases a withdrawal reservation. Each decision is transactional and cannot be repeated after the request status changes. Existing pending deposits without a proof image cannot be approved by the new function. Wallet balances refresh while the user is signed in.

Withdrawal requests are recorded in `withdrawal_requests`, have a $5 minimum and 5% fee, reserve funds while pending, and require manual review and payment. New withdrawal requests are accepted from 9:00 AM to 4:00 PM Africa/Kampala time. Users can buy an active package with their confirmed wallet balance; the purchase is debited from the wallet and the package activates immediately, while any remainder stays available. Video tasks use the local files in `public/task videos`; the timed-task migration seeds them and adds server-side start/completion functions. Migration 010 gives each user a cycle of task slots based on active packages, repeats the available videos to fill those slots, and starts a server-enforced 24-hour cooldown after all rewards for the cycle are earned. Migration 011 limits task starts and completions to weekdays in Africa/Kampala time, and migration 012 updates active video tasks when replacing their local media. The Tasks page displays every slot and a live renewal countdown, with a single-column mobile layout. Rewards are split evenly across the daily rewards and task limits of the user's active packages, and are credited only after the server confirms the task has been started for at least 30 seconds. The timer only counts while the video is playing and the page is visible; task eligibility and rewards are validated by the database. To sync transaction inserts and status updates to the linked Google Sheet, deploy [`google-apps-script/Code.gs`](./google-apps-script/Code.gs) as a Web App, store its secret in Apps Script properties and Netlify environment variables, and configure Supabase Database Webhooks for insert/update events on both request tables to call `/.netlify/functions/sync-transactions` with the matching `x-sync-secret` header. Never put the sync secret in frontend variables or source control. The sheet should be restricted to the intended operator before syncing transaction details. Package terms should be reviewed before publishing.

The 24-hour deposit promotion runs from 27 November 2026 at 08:30 to 28 November 2026 at 08:30 Zimbabwe time (Africa/Harare). Each deposit of at least $50 submitted during that interval earns a 50% bonus when approved, even if approval occurs later; rejected deposits earn no bonus. The bonus is a separate wallet adjustment and does not increase referral commission. The $5 and $10 packages may each be purchased once per account, including existing purchases. The $500 package has a 365-day term and pays $20 per completed 10-task cycle. Tasks remain available on weekdays; accounts created Friday through Sunday in Zimbabwe time may also complete tasks on that same first weekend. Existing 24-hour task cooldowns still apply.
