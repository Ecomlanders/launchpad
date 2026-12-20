import { registerHooks } from "node:module";
import test from "node:test";
import assert from "node:assert/strict";

// Run the real POST handler with an account fixture and no Next.js server or LLM.
const fixtures = new Map([
  ["next/server", "export const NextResponse = Response"],
  ["@anthropic-ai/sdk", "export default class Anthropic {}"],
  ["@/lib/content-database/accounts", `
    export const getAccountById = () => ({ name: "Fixture", twitter: "alice" });
    export const getProfileUrl = () => "https://x.com/alice";
  `],
]);
const hooks = registerHooks({
  resolve(name, context, next) {
    if (!fixtures.has(name)) return next(name, context);
    return { shortCircuit: true, url: "data:text/javascript," + encodeURIComponent(fixtures.get(name)) };
  },
});
const { POST } = await import("../src/app/api/content-sync/route.ts");
hooks.deregister();

async function sync(t, respond, origin = "https://read.example/", key = "new") {
  const saved = process.env;
  process.env = { ...saved, ANTHROPIC_API_KEY: "", TWITTER_API_IO_KEY: "legacy",
    X_TIMELINE_ORIGIN: origin, X_TIMELINE_KEY: key };
  t.after(() => { process.env = saved; });
  t.mock.method(globalThis, "setTimeout", fn => queueMicrotask(fn));
  const request = t.mock.method(globalThis, "fetch", respond);
  const response = await POST(new Request("http://localhost/api/content-sync", {
    method: "POST", body: JSON.stringify({ accountId: "fixture", platform: "twitter" }),
  }));
  return { data: await response.json(), calls: request.mock.calls };
}

test("a repeated cursor stops billing and overlapping pages yield one post", async t => {
  const tweet = { id: "42", text: "one", createdAt: new Date().toISOString() };
  const { data, calls } = await sync(t, async () => Response.json({
    data: { tweets: [tweet, { ...tweet, id: "43", isReply: true }] },
    has_next_page: true, next_cursor: "A+B",
  }));
  assert.equal(calls.length, 2);
  assert.equal(data.posts.length, 1);
  assert.equal(data.posts[0].post_url, "https://x.com/alice/status/42");
  const [url, init] = calls[1].arguments;
  assert.equal(new URL(url).origin, "https://read.example");
  assert.equal(new URL(url).searchParams.get("cursor"), "A+B");
  assert.equal(new Headers(init.headers).get("X-API-Key"), "new");
  assert.equal(init.redirect, "error");
});

test("an origin without its own key never receives legacy credentials", async t => {
  const { data, calls } = await sync(t, async () => Response.json({}), "https://read.example", "");
  assert.equal(calls.length, 0);
  assert.match(data.error, /X_TIMELINE_KEY/);
});

test("410 is distinct from an empty timeline and does not echo upstream text", async t => {
  const { data, calls } = await sync(t, async () => new Response("private", { status: 410 }), "", "");
  assert.equal(calls.length, 1);
  assert.equal(new URL(calls[0].arguments[0]).origin, "https://api.twitterapi.io");
  assert.match(data.error, /410/);
  assert.doesNotMatch(data.error, /private/);
});
