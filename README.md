# ReminderAgent

Single-workspace TypeScript Worker for public Slack threads. D1 stores reminder metadata and delivery progress. Slack supplies the text at delivery time. The app has no permanent transcript backup.

## Run locally

Use Node 22.22+ or Node 24 and npm on macOS or Linux. From this directory on a fresh checkout run `npm ci`, copy `.dev.vars.example` to `.dev.vars`, then run

```sh
npm run migrate
npm run check
npm test
npm run dev
```

The included local checkout is already installed and migrated. The test creates an isolated D1 database, signs sample Slack requests, advances a simulated clock and prints a replay. Slack API calls in the test are mocked. The development server uses fake credentials by default but calls the real Slack API for accepted mentions. Never expose the example secret on a public endpoint. Trigger a local cron tick at /__scheduled on the development server.

## Commands

Reply in a thread with the mention first. Use one active reminder per requester per thread. Cancel before scheduling a replacement.

- `@ReminderAgent save this` defaults to 90 days.
- `@ReminderAgent remind us of this in 2 weeks` accepts positive whole minutes, hours, days, weeks or months up to 364 days. Days are 24 hours. Months use the corresponding UTC calendar date or the last day of the target month.
- `@ReminderAgent cancel` cancels your own upcoming reminder.
- `@ReminderAgent help` shows usage.

## After workspace approval

1. Import slack-manifest.yaml at https://api.slack.com/apps for the approved workspace. Install it and invite the bot to one public test channel. Obtain the signing secret, bot token and workspace ID.
2. Create a D1 database with `npx wrangler d1 create reminders`. Replace the placeholder database_id in wrangler.toml. Apply `npx wrangler d1 migrations apply DB --remote` against the intended new database.
3. Configure the Worker secrets SLACK_SIGNING_SECRET, SLACK_BOT_TOKEN, SLACK_TEAM_ID and CHANNEL_IDS using Cloudflare's secrets interface. CHANNEL_IDS is a comma-separated allowlist of public channel IDs without spaces. Keep real values out of source control. Deploy with `npx wrangler deploy`. An unconfigured endpoint rejects unsigned requests.
4. Set Slack Event Subscriptions' Request URL to the deployed HTTPS origin plus /slack/events. Confirm URL verification and the app_mention subscription.
5. Test a one-minute reminder on a recent thread. Before promising 90-day delivery, verify conversations.replies using this installation's bot token against a known older thread in an approved channel. Compare the root and reply count. If history is restricted, stop and decide whether to request permission for snapshots.

## Pilot limits

One due job per minute, up to ten source messages per pass. The Worker quotes text in batches, neutralizes mentions and skips bot replies. File contents, reactions, rich formatting and historical names are excluded. An expired or deleted source can prevent delivery. Slack can also return incomplete history. One year of retention is not guaranteed.

Transient errors back off. Inspect failed rows with `SELECT id,error FROM reminders WHERE state='failed'`. A crash between posting and recording progress may duplicate a batch. The local test does not enforce production CPU quotas. Check deployed CPU use and Slack rate limits before opening more channels.
