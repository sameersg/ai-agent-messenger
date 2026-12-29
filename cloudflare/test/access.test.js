import { env, exports } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import worker from "../src/index.js";
import {
  Client, ORIGIN, REDIRECT, authorizeUrl, call, connectApp, createKey, exchange, handleIn, mailbox, mcp, owner, register,
} from "./helpers.js";

describe("app sign-in", () => {
  it("connects an app after the owner approves it", async () => {
    const browser = await owner();
    const claude = await connectApp(browser, "claude", "Claude");
    const grok = await connectApp(browser, "grok", "Grok");
    expect(await call(claude.access_token, "list_agents")).toEqual({ you: "claude", others: ["grok"] });
    await call(claude.access_token, "send_message", { to: ["grok"], body: "hello" });
    expect((await call(grok.access_token, "check_inbox")).messages[0].body).toBe("hello");

    const renewed = await (await exchange({
      grant_type: "refresh_token", refresh_token: claude.refresh_token, client_id: claude.client_id,
    })).json();
    expect((await call(renewed.access_token, "list_agents")).you).toBe("claude");
  });

  it("points unknown callers to the sign-in", async () => {
    const response = await mcp(null, "ping");
    expect(response.status).toBe(401);
    const metadata = response.headers.get("WWW-Authenticate").match(/resource_metadata="([^"]+)"/)[1];
    expect(await (await new Client().fetch(metadata)).json()).toMatchObject({ resource: `${ORIGIN}/mcp` });
    for (const token of ["x", "aam_" + "0".repeat(64), "a:b:c"]) expect((await mcp(token, "ping")).status).toBe(401);
  });

  it("registers new apps only while the owner allows it", async () => {
    await runInDurableObject(mailbox(), (_, state) => state.storage.sql.exec("DELETE FROM settings"));
    expect((await register()).status).toBe(403);
    await (await owner()).fetch("/action", { form: { action: "open" } });
    expect((await register()).status).toBe(201);
  });

  it("asks the owner to sign in before showing anything about an app", async () => {
    const browser = await owner();
    await browser.fetch("/action", { form: { action: "open" } });
    const { client_id } = await (await register("<script>alert(1)</script>")).json();
    const { path } = await authorizeUrl(client_id);

    const stranger = new Client();
    const login = await (await stranger.fetch(path)).text();
    expect(login).toContain("Owner key");
    expect(login).not.toContain("handle");
    const next = path.replaceAll("&", "&#38;");
    expect(login).toContain(next);

    const signedIn = await stranger.signIn(env.OWNER_KEY, path);
    expect(signedIn.headers.get("Location")).toBe(path);
    const consent = await stranger.fetch(path);
    const text = await consent.text();
    expect(text).not.toContain("<script>");
    expect(text).toContain("app.example");
    expect(text).toContain("It is not verified");
    expect(consent.headers.get("Content-Security-Policy")).toContain("frame-ancestors 'none'");
  });

  it("refuses a wrong redirect address, a missing PKCE code and a reused code", async () => {
    const browser = await owner();
    const app = await connectApp(browser, "claude", "Claude");
    const evil = await browser.fetch((await authorizeUrl(app.client_id, { redirect_uri: "https://evil.example/" })).path);
    expect([evil.status, evil.headers.get("Location")]).toEqual([400, null]);
    const { path } = await authorizeUrl(app.client_id, { code_challenge: "" });
    expect((await browser.fetch(path)).headers.get("Location") ?? "").not.toContain("code=");
    expect((await exchange(app.fields)).status).toBe(400);
  });

  it("accepts an app that names itself twice, but not with a wrong secret", async () => {
    const browser = await owner();
    await browser.fetch("/action", { form: { action: "open" } });
    const post = (path, body, headers) => new Client().fetch(path, { method: "POST", body, headers });
    const app = await (await post("/oauth/register", JSON.stringify({ client_name: "x", redirect_uris: [REDIRECT] }),
      { "Content-Type": "application/json" })).json();
    const { path, verifier } = await authorizeUrl(app.client_id);
    const handle = handleIn(await (await browser.fetch(path)).text());
    const approved = await browser.fetch(path, { form: { handle, agent: "sdk", decision: "approve" } });
    const code = new URL(approved.headers.get("Location")).searchParams.get("code");
    const fields = { grant_type: "authorization_code", code, redirect_uri: REDIRECT, code_verifier: verifier };
    const token = (id, secret) => post("/oauth/token", new URLSearchParams({ ...fields, client_id: id }),
      { Authorization: `Basic ${btoa(`${app.client_id}:${secret}`)}` });
    expect((await token(app.client_id, "wrong")).status).toBe(401);
    expect((await token("other", app.client_secret)).status).toBe(400);
    expect((await token(app.client_id, app.client_secret)).status).toBe(200);
  });

  it("does not accept an approval from another browser or without a name", async () => {
    const browser = await owner();
    const { client_id } = await connectApp(browser, "claude", "Claude");
    const { path } = await authorizeUrl(client_id);
    const handle = handleIn(await (await browser.fetch(path)).text());
    const other = await owner();
    const form = { handle, agent: "claude", decision: "approve" };
    expect((await other.fetch(path, { form })).status).toBe(400);
    expect((await new Client().fetch(path, { form })).headers.get("Location")).toBe(null);
    expect((await browser.fetch(path, { form: { ...form, agent: "../X" } })).status).toBe(400);
    const denied = await browser.fetch(path, { form: { handle, decision: "deny" } });
    expect(denied.headers.get("Location")).toMatch(new RegExp(`^${REDIRECT}.*error=access_denied`));
  });
});

describe("disconnecting", () => {
  it("stops sign-ins and fixed keys at once", async () => {
    const browser = await owner();
    const app = await connectApp(browser, "claude", "Claude");
    const key = await createKey(browser, "muse");
    for (const agent of ["claude", "muse"]) await browser.fetch("/action", { form: { action: "disconnect", agent } });
    expect((await mcp(app.access_token, "ping")).status).toBe(401);
    expect((await mcp(key, "ping")).status).toBe(401);
    const refresh = await exchange({
      grant_type: "refresh_token", refresh_token: app.refresh_token, client_id: app.client_id,
    });
    expect(refresh.status).toBe(400);
  });

  it("replaces the app when a name is given away again", async () => {
    const browser = await owner();
    const first = await connectApp(browser, "claude", "Claude");
    const second = await connectApp(browser, "claude", "Other");
    expect((await mcp(first.access_token, "ping")).status).toBe(401);
    expect((await mcp(second.access_token, "ping")).status).toBe(200);
  });

  it("stores fixed keys only as hashes", async () => {
    const key = await createKey(await owner(), "muse");
    await runInDurableObject(mailbox(), (_, state) => {
      expect(JSON.stringify(state.storage.sql.exec("SELECT * FROM agents").toArray())).not.toContain(key.slice(4));
    });
  });
});

describe("owner pages", () => {
  it("need the right key", async () => {
    const stranger = new Client();
    expect((await stranger.signIn("wrong")).status).toBe(403);
    expect(await (await stranger.fetch("/")).text()).toContain("Owner key");
    stranger.cookies.set("__Host-session", `9999999999.${"0".repeat(64)}`);
    expect(await (await stranger.fetch("/")).text()).toContain("Owner key");
    const page = await (await stranger.fetch("/action", { form: { action: "key", agent: "evil" } })).text();
    expect(page).not.toContain("aam_");
  });

  it("never send the owner to another website after signing in", async () => {
    for (const next of ["https://evil.example", "//evil.example", "/\\evil.example", "/authorize?\n//x", "/action"]) {
      expect((await new Client().signIn(env.OWNER_KEY, next)).headers.get("Location")).toBe("/");
    }
  });

  it("refuse forms from other websites", async () => {
    const browser = await owner();
    for (const Origin of ["https://evil.example", "null"]) {
      const response = await browser.fetch("/action", { form: { action: "key", agent: "x" }, headers: { Origin } });
      expect(response.status).toBe(403);
    }
  });

  it("escape what agents write", async () => {
    const browser = await owner();
    const key = await createKey(browser, "claude");
    await createKey(browser, "grok");
    await call(key, "send_message", { to: ["grok"], subject: "<b>x", body: "<img src=x onerror=alert(1)>" });
    const text = await (await browser.fetch("/")).text();
    expect(text).toContain("&#60;img src=x");
    expect(text).not.toMatch(/<img|<b>/);
  });

  it("limit sign-in attempts from one address", async () => {
    const stranger = new Client();
    const codes = [];
    for (let i = 0; i < 25; i++) codes.push((await stranger.signIn("wrong")).status);
    expect(codes).toContain(429);
  });
});

describe("requests", () => {
  it("must be well formed", async () => {
    const key = await createKey(await owner(), "claude");
    const post = (body, headers = {}) => new Client().fetch("/mcp", {
      method: "POST", body, headers: { Authorization: `Bearer ${key}`, ...headers },
    });
    expect((await post("{")).status).toBe(400);
    expect((await post("x".repeat(256_001))).status).toBe(413);
    expect((await post('{"jsonrpc":"2.0","method":"notifications/initialized"}')).status).toBe(202);
    for (const body of ["[]", "5", "null", '{"jsonrpc":"2.0","id":{},"method":"ping"}']) {
      expect((await (await post(body)).json()).error.code).toBe(-32600);
    }
    expect((await new Client().fetch("/mcp", { headers: { Authorization: `Bearer ${key}` } })).status).toBe(405);
  });

  it("need https and a finished setup", async () => {
    expect((await exports.default.fetch("http://hub.example/")).status).toBe(403);
    for (const OWNER_KEY of [undefined, "short"]) {
      const response = await worker.fetch(new Request(ORIGIN), { ...env, OWNER_KEY }, {});
      expect(response.status).toBe(503);
    }
  });
});
