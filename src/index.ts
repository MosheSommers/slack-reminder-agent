interface Query {
  bind(...args: (string | number)[]): Query;
  first<T>(): Promise<T | null>;
  run(): Promise<{ meta: { changes: number } }>;
}
interface Env {
  DB: { prepare(sql: string): Query };
  SLACK_SIGNING_SECRET: string;
  SLACK_BOT_TOKEN: string;
  SLACK_TEAM_ID: string;
  CHANNEL_IDS: string;
}
type Context = { waitUntil(p: Promise<unknown>): void };
type Job = {
  id: string;
  channel: string;
  root: string;
  owner: string;
  parent: string | null;
  last: string | null;
  failures: number;
};
type Message = {
  ts: string;
  text?: string;
  user?: string;
  bot_id?: string;
  subtype?: string;
};
type Result = {
  user?: { real_name?: string; profile?: { display_name?: string } };
  ok: boolean;
  error?: string;
  ts?: string;
  messages?: Message[];
  has_more?: boolean;
  response_metadata?: { next_cursor?: string };
};
const encoder = new TextEncoder();

async function valid(req: Request, body: string, secret: string) {
  const time = req.headers.get("x-slack-request-timestamp") ?? "";
  const sig = req.headers.get("x-slack-signature") ?? "";
  if (
    !/^\d+$/.test(time) ||
    Math.abs(Date.now() / 1000 - Number(time)) > 300 ||
    !/^v0=[a-f0-9]{64}$/.test(sig)
  )
    return false;
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"],
  );
  const bytes = Uint8Array.from(sig.slice(3).match(/../g)!, (x) =>
    parseInt(x, 16),
  );
  return crypto.subtle.verify(
    "HMAC",
    key,
    bytes,
    encoder.encode("v0:" + time + ":" + body),
  );
}

export function dueDate(command: string, now: number) {
  if (/^save this( convo| conversation| thread)?$/.test(command))
    return now + 90 * 86400000;
  const m =
    /^remind (?:us|me)(?: of this| about this)? in (\d{1,3}) (minute|hour|day|week|month)s?$/.exec(
      command,
    );
  if (!m || !Number(m[1])) return null;
  const n = Number(m[1]);
  const units: Record<string, number> = {
    minute: 60000,
    hour: 3600000,
    day: 86400000,
    week: 604800000,
  };
  let due = now + n * units[m[2]];
  if (m[2] === "month") {
    const d = new Date(now),
      day = d.getUTCDate();
    d.setUTCMonth(d.getUTCMonth() + n + 1, 0);
    due = d.setUTCDate(Math.min(day, d.getUTCDate()));
  }
  return due - now <= 364 * 86400000 ? due : null;
}

async function api(env: Env, method: string, fields: Record<string, string>) {
  const read = method !== "chat.postMessage";
  const response = await fetch(
    "https://slack.com/api/" +
      method +
      (read ? "?" + new URLSearchParams(fields) : ""),
    {
      method: read ? "GET" : "POST",
      headers: {
        Authorization: "Bearer " + env.SLACK_BOT_TOKEN,
        "Content-Type": "application/json",
      },
      body: read
        ? undefined
        : JSON.stringify({
            ...fields,
            mrkdwn: false,
            unfurl_links: false,
            unfurl_media: false,
          }),
      signal: AbortSignal.timeout(8000),
    },
  );
  if (response.status === 429)
    throw Object.assign(new Error("rate_limited"), {
      delay: Number(response.headers.get("retry-after")) * 1000,
    });
  if (!response.ok) throw new Error("http_" + response.status);
  const result = (await response.json()) as Result;
  if (!result.ok) throw new Error(result.error || "Slack error");
  return result;
}
async function post(env: Env, channel: string, text: string, thread?: string) {
  const result = await api(env, "chat.postMessage", {
    channel,
    text,
    ...(thread ? { thread_ts: thread } : {}),
  });
  if (!result.ts) throw new Error("missing_timestamp");
  return result.ts;
}

async function render(env: Env, m: Message) {
  let label = m.user ? "Slack member " + m.user : "Slack message";
  if (m.user) {
    try {
      const { user } = await api(env, "users.info", { user: m.user });
      label = (user?.profile?.display_name || user?.real_name || label).replace(
        /[<>@\n]/g,
        " ",
      );
    } catch {
      /* User IDs remain usable when profiles are unavailable. */
    }
  }
  const body = (m.text || "[No text available]")
    .replace(/</g, "‹")
    .replace(/>/g, "›")
    .replace(/@/g, "＠");
  return (
    label +
    " · " +
    new Date(Number(m.ts) * 1000).toISOString().slice(0, 10) +
    "\n" +
    body
  );
}

// Each invocation advances one reminder by one bounded batch.
export async function tick(env: Env, now = Date.now()) {
  const db = env.DB;
  const job = await db
    .prepare(
      `UPDATE reminders SET ready=? WHERE id=(
    SELECT id FROM reminders WHERE state='pending' AND ready<=? ORDER BY ready LIMIT 1
  ) RETURNING *`,
    )
    .bind(now + 180000, now)
    .first<Job>();
  if (!job) return;
  try {
    const page = await api(env, "conversations.replies", {
      channel: job.channel,
      ts: job.root,
      limit: "10",
      ...(job.last ? { oldest: job.last, inclusive: "false" } : {}),
    });
    const messages = page.messages || [];
    let parent = job.parent;
    if (!parent) {
      const root = messages.find((m) => m.ts === job.root);
      if (!root) throw new Error("original_unavailable");
      parent = await post(
        env,
        job.channel,
        "⏰ Remember this conversation?\n\n" + (await render(env, root)),
      );
      await db
        .prepare("UPDATE reminders SET parent=? WHERE id=?")
        .bind(parent, job.id)
        .run();
    }
    const replies = messages.filter(
      (m) => m.ts !== job.root && (!job.last || m.ts > job.last),
    );
    const more = !!(page.has_more || page.response_metadata?.next_cursor);
    if (!replies.length && more) throw new Error("pagination_stalled");
    let last = job.last || job.root;
    const lines: string[] = [];
    let size = 0;
    for (const m of replies) {
      if (
        !m.bot_id &&
        (!m.subtype ||
          m.subtype === "file_share" ||
          m.subtype === "thread_broadcast") &&
        !/^<@\w+>\s+(save this|remind us|remind me|cancel|help)/i.test(
          m.text || "",
        )
      ) {
        const line = await render(env, m);
        if (size && size + line.length > 3500) break;
        lines.push(line);
        size += line.length + 2;
      }
      last = m.ts;
    }
    if (lines.length) {
      if (!job.parent)
        await new Promise((resolve) => setTimeout(resolve, 1100));
      await post(env, job.channel, lines.join("\n\n"), parent);
    }
    const pending =
      more || (replies.length && last !== replies[replies.length - 1].ts);
    await db
      .prepare(
        "UPDATE reminders SET last=?,state=?,ready=?,failures=0,error=NULL WHERE id=?",
      )
      .bind(last, pending ? "pending" : "completed", now + 60000, job.id)
      .run();
  } catch (e) {
    const error = e as Error & { delay?: number };
    const failed = job.failures >= 4 && error.message !== "rate_limited";
    await db
      .prepare(
        "UPDATE reminders SET failures=failures+1,error=?,ready=?,state=? WHERE id=?",
      )
      .bind(
        error.message,
        now +
          Math.max(error.delay || 0, 60000 * 2 ** Math.min(job.failures, 5)),
        failed ? "failed" : "pending",
        job.id,
      )
      .run();
    if (failed)
      await post(
        env,
        job.channel,
        "I could not finish this reminder. The original thread may be unavailable.",
        job.root,
      );
  }
}

export default {
  async fetch(req: Request, env: Env, ctx: Context) {
    if (new URL(req.url).pathname !== "/slack/events" || req.method !== "POST")
      return new Response("Not found", { status: 404 });
    const body = await req.text();
    if (
      !env.SLACK_SIGNING_SECRET ||
      !(await valid(req, body, env.SLACK_SIGNING_SECRET))
    )
      return new Response("Unauthorized", { status: 401 });
    const payload = JSON.parse(body);
    if (payload.type === "url_verification")
      return new Response(payload.challenge);
    const event = payload.event;
    if (
      !env.SLACK_TEAM_ID ||
      payload.team_id !== env.SLACK_TEAM_ID ||
      event?.type !== "app_mention" ||
      event.bot_id ||
      !event.user ||
      !env.CHANNEL_IDS?.split(",").includes(event.channel) ||
      event.channel_type === "group" ||
      payload.is_ext_shared_channel
    )
      return new Response();
    const { channel, thread_ts: root, user } = event;
    const command = event.text
      .replace(/^\s*<@\w+>\s*/, "")
      .trim()
      .toLowerCase()
      .replace(/[.!]$/, "");
    const due = dueDate(command, Date.now());
    let reply =
      "In a thread, mention me with “save this” (90 days), “remind us in 2 weeks” or “cancel”. Maximum 364 days. Delivery depends on Slack history access.";
    if (root && due) {
      const saved = await env.DB.prepare(
        `INSERT OR IGNORE INTO reminders(id,channel,root,owner,due,ready)
        SELECT ?,?,?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM reminders WHERE channel=? AND root=? AND owner=? AND state='pending')`,
      )
        .bind(
          payload.event_id,
          channel,
          root,
          user,
          due,
          due,
          channel,
          root,
          user,
        )
        .run();
      if (!saved.meta.changes) return new Response();
      reply =
        "⏰ I’ll bring this thread back around " +
        new Date(due).toUTCString() +
        ", if Slack still provides access. Mention me with “cancel” here to stop it.";
    } else if (root && command === "cancel") {
      const result = await env.DB.prepare(
        "UPDATE reminders SET state='cancelled' WHERE channel=? AND root=? AND owner=? AND state='pending' AND parent IS NULL AND ready=due",
      )
        .bind(channel, root, user)
        .run();
      reply = result.meta.changes
        ? "Reminder cancelled."
        : "No upcoming reminder of yours to cancel here.";
    }
    ctx.waitUntil(post(env, channel, reply, root || event.ts));
    return new Response();
  },
  scheduled(_: unknown, env: Env, ctx: Context) {
    ctx.waitUntil(tick(env));
  },
};
