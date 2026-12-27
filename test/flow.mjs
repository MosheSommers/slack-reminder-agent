import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { getPlatformProxy } from "wrangler";
import app, { tick, dueDate } from "../src/index.ts";

test("dates, month ends and invalid commands", () => {
  const start = Date.UTC(2026, 0, 31);
  assert.equal(dueDate("save this convo", start), start + 90 * 86400000);
  assert.equal(dueDate("remind us in 1 month", start), Date.UTC(2026, 1, 28));
  assert.equal(dueDate("remind us in 0 days", start), null);
  assert.equal(dueDate("remind us in 365 days", start), null);
});
test("signed events → isolated local D1 → paginated Slack replay", async (t) => {
  const platform = await getPlatformProxy({ persist: false });
  t.after(() => platform.dispose());
  const env = {
    DB: platform.env.DB,
    SLACK_TEAM_ID: "T1",
    SLACK_SIGNING_SECRET: "local",
    SLACK_BOT_TOKEN: "fake",
    CHANNEL_IDS: "C1",
  };
  const db = env.DB;
  await db.batch(
    readFileSync("migrations/0001.sql", "utf8")
      .split(";")
      .filter((s) => s.trim())
      .map((s) => db.prepare(s)),
  );
  let posts = [],
    limited = true;
  const root = "1798219745.695969";
  t.mock.method(globalThis, "fetch", async (url, options) => {
    const u = new URL(url);
    assert.equal(u.hostname, "slack.com");
    if (u.pathname.endsWith("users.info"))
      return Response.json({ ok: true, user: { real_name: "Taylor" } });
    if (u.pathname.endsWith("chat.postMessage")) {
      posts.push(JSON.parse(options.body));
      return Response.json({ ok: true, ts: String(posts.length) });
    }
    assert.equal(u.searchParams.get("ts"), root);
    if (limited) {
      limited = false;
      return new Response(null, {
        status: 429,
        headers: { "retry-after": "65" },
      });
    }
    if (u.searchParams.has("oldest")) {
      assert.equal(u.searchParams.get("oldest"), "1798219746.000001");
      return Response.json({
        ok: true,
        messages: [
          { user: "U2", ts: "1798219747.000001", text: "Later reply" },
        ],
      });
    }
    return Response.json({
      ok: true,
      has_more: true,
      messages: [
        { ts: root, user: "U1", text: "Predictions?" },
        { ts: "1798219746.000001", user: "U2", text: "<!channel> @here" },
      ],
    });
  });
  const event = async (
    id,
    text,
    user = "U1",
    secret = "local",
    channel = "C1",
  ) => {
    const body = JSON.stringify({
      team_id: "T1",
      event_id: id,
      event: {
        type: "app_mention",
        user,
        channel,
        thread_ts: root,
        text: "<@BOT> " + text,
      },
    });
    const ts = String(Math.floor(Date.now() / 1000));
    const signature =
      "v0=" +
      createHmac("sha256", secret)
        .update("v0:" + ts + ":" + body)
        .digest("hex");
    let tasks = [];
    const r = await app.fetch(
      new Request("https://local/slack/events", {
        method: "POST",
        body,
        headers: {
          "x-slack-signature": signature,
          "x-slack-request-timestamp": ts,
        },
      }),
      env,
      { waitUntil: (p) => tasks.push(p) },
    );
    await Promise.all(tasks);
    return r.status;
  };
  assert.equal(await event("bad", "save this", "U1", "wrong"), 401);
  await event("ignored", "save this", "U1", "local", "C2");
  assert.equal(posts.length, 0);
  await event("a", "save this");
  await event("a", "save this");
  assert.equal(posts.length, 1);
  await event("b", "cancel", "U2");
  await event("c", "cancel");
  const row = (id) =>
    db.prepare("SELECT * FROM reminders WHERE id=?").bind(id).first();
  assert.equal((await row("a")).state, "cancelled");
  await event("d", "remind us of this in 90 days");
  const { due } = await row("d");
  await tick(env, due - 1);
  assert.equal(limited, true);
  await tick(env, due);
  assert.equal((await row("d")).ready, due + 65000);
  await tick(env, due + 65000);
  await tick(env, due + 125000);
  await tick(env, due + 200000);
  assert.equal((await row("d")).state, "completed");
  assert.equal(posts.length, 7);
  assert.match(posts[4].text, /Taylor.*[\s\S]*Predictions/);
  assert.equal(posts[5].thread_ts, "5");
  assert.doesNotMatch(posts[5].text, /@here|<!channel>/);
  assert.match(posts[6].text, /Later reply/);
  console.log(
    posts
      .slice(4)
      .map((p) => p.text)
      .join("\n"),
  );
});
