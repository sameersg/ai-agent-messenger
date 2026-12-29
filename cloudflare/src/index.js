// The entry point. Three kinds of requests arrive here:
//   /mcp                     agents, checked by Cloudflare's OAuth library or a fixed key
//   /oauth/..., /.well-known machine endpoints of the OAuth library
//   everything else          pages for the owner, who signs in with OWNER_KEY

import { AuthorizationError, CimdFetchError, OAuthProvider } from "@cloudflare/workers-oauth-provider";
import { Mailbox, NAME_PATTERN } from "./mailbox.js";
import { MAX_REQUEST_BYTES } from "./mcp.js";
import { consentPage, dashboardPage, keyPage, loginPage, problemPage } from "./pages.js";

export { Mailbox };

const SESSION_SECONDS = 60 * 60;
const SESSION_COOKIE = "__Host-session";
const LOOPBACK = ["localhost", "127.0.0.1", "[::1]"];
const PARSE_ERROR = { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Invalid JSON" } };

const mailboxOf = (env) => env.MAILBOX.get(env.MAILBOX.idFromName("main"));
const encode = (text) => new TextEncoder().encode(text);
const hex = (buffer) => [...new Uint8Array(buffer)].map((b) => b.toString(16).padStart(2, "0")).join("");
const sha256 = (text) => crypto.subtle.digest("SHA-256", encode(text));
const randomHex = (bytes) => hex(crypto.getRandomValues(new Uint8Array(bytes)));

/** Compare in constant time. Hashing first makes both sides equally long. */
async function sameSecret(a, b) {
  return crypto.subtle.timingSafeEqual(await sha256(a), await sha256(b));
}

// --- Agents: /mcp ------------------------------------------------------------

const mcpHandler = {
  async fetch(request, env, ctx) {
    if (request.method !== "POST") {
      return Response.json({ error: "use POST" }, { status: 405, headers: { Allow: "POST" } });
    }
    if (Number(request.headers.get("Content-Length")) > MAX_REQUEST_BYTES) {
      return Response.json({ error: "too large" }, { status: 413 });
    }
    const text = await request.text();
    if (text.length > MAX_REQUEST_BYTES) return Response.json({ error: "too large" }, { status: 413 });
    let message;
    try {
      message = JSON.parse(text);
    } catch {
      return Response.json(PARSE_ERROR, { status: 400 });
    }

    const { authorized, reply } = await mailboxOf(env).mcp(ctx.props.connection, message);
    if (!authorized) {
      const metadata = new URL("/.well-known/oauth-protected-resource/mcp", request.url);
      return Response.json({ error: "invalid_token" }, {
        status: 401,
        headers: { "WWW-Authenticate": `Bearer error="invalid_token", resource_metadata="${metadata}"` },
      });
    }
    return reply === null
      ? new Response(null, { status: 202 })
      : Response.json(reply, { headers: { "Cache-Control": "no-store" } });
  },
};

// --- Owner: session ----------------------------------------------------------

async function sessionSignature(env, expires) {
  const key = await crypto.subtle.importKey(
    "raw", encode(env.OWNER_KEY), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return hex(await crypto.subtle.sign("HMAC", key, encode(`session:${expires}`)));
}

async function sessionCookie(env) {
  const expires = Math.floor(Date.now() / 1000) + SESSION_SECONDS;
  return `${SESSION_COOKIE}=${expires}.${await sessionSignature(env, expires)}; Path=/; Max-Age=${SESSION_SECONDS}` +
    "; HttpOnly; Secure; SameSite=Lax";
}

async function isSignedIn(request, env) {
  const cookies = (request.headers.get("Cookie") ?? "").split(/;\s*/);
  const value = cookies.find((cookie) => cookie.startsWith(`${SESSION_COOKIE}=`))?.slice(SESSION_COOKIE.length + 1);
  const [, expires, signature] = value?.match(/^(\d{1,12})\.([0-9a-f]{64})$/) ?? [];
  if (!expires || Number(expires) * 1000 < Date.now()) return false;
  return sameSecret(signature, await sessionSignature(env, expires));
}

const redirect = (location, headers = new Headers()) => {
  headers.set("Location", location);
  headers.set("Cache-Control", "no-store");
  return new Response(null, { status: 303, headers });
};

/** After signing in, go back only to our own approval page or the start page. */
const safeNext = (next) => (/^\/authorize\?[^\s\\]*$/.test(next) ? next : "/");

// --- Owner: pages ------------------------------------------------------------

async function login(form, env) {
  const next = safeNext(String(form.get("next") ?? ""));
  if (!(await sameSecret(String(form.get("key") ?? ""), env.OWNER_KEY))) return loginPage(next, true);
  return redirect(next, new Headers({ "Set-Cookie": await sessionCookie(env) }));
}

/** End every sign-in of this name except the one given. */
async function revokeSignIns(env, name, keep) {
  let cursor;
  do {
    const list = await env.OAUTH_PROVIDER.listUserGrants(name, { cursor });
    for (const grant of list.items) {
      if (grant.metadata?.connection !== keep) await env.OAUTH_PROVIDER.revokeGrant(grant.id, name);
    }
    cursor = list.cursor;
  } while (cursor);
}

async function showConsent(request, env) {
  const authorization = await env.OAUTH_PROVIDER.parseAuthRequest(request);
  const details = await env.OAUTH_PROVIDER.describeConsent(authorization);
  const { agents } = await mailboxOf(env).overview();
  return consentPage(details, agents, await env.OAUTH_PROVIDER.beginConsent(authorization));
}

async function answerConsent(request, form, env) {
  const oauth = env.OAUTH_PROVIDER;
  const handle = String(form.get("handle") ?? "");
  if (form.get("decision") !== "approve") {
    const denied = await oauth.denyConsent(request, handle);
    return new Response(null, { status: 302, headers: denied.headers });
  }
  const name = String(form.get("agent") ?? "");
  if (!new RegExp(`^${NAME_PATTERN}$`).test(name)) {
    return problemPage("Agent names use a-z, 0-9 and '-', at most 32 characters. Go back and try again.");
  }
  const approved = await oauth.approveConsent(request, handle, { scope: ["messages"] });
  const { clientName } = await oauth.describeConsent(approved.request);
  const connection = randomHex(16);
  const { redirectTo } = await oauth.completeAuthorization({
    request: approved.request,
    userId: name,
    metadata: { connection },
    scope: ["messages"],
    props: { connection },
    revokeExistingGrants: false, // done below, for all apps that used this name
  });
  await mailboxOf(env).assignName(name, clientName.slice(0, 100), connection);
  await revokeSignIns(env, name, connection);
  approved.headers.set("Location", redirectTo);
  return new Response(null, { status: 302, headers: approved.headers });
}

async function act(form, env, origin) {
  const mailbox = mailboxOf(env);
  const name = String(form.get("agent") ?? "");
  switch (form.get("action")) {
    case "open":
      await mailbox.openRegistration();
      break;
    case "key": {
      const key = `aam_${randomHex(32)}`;
      if (!(await mailbox.assignName(name, "fixed key", await keyConnection(key)))) {
        return problemPage("Agent names use a-z, 0-9 and '-', at most 32 characters.");
      }
      await revokeSignIns(env, name);
      return keyPage(name, key, `${origin}/mcp`);
    }
    case "disconnect":
      await mailbox.disconnect(name);
      await revokeSignIns(env, name);
      break;
    case "delete":
      if (form.get("sure")) await mailbox.deleteMessages();
      break;
    case "logout":
      return redirect("/", new Headers({
        "Set-Cookie": `${SESSION_COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`,
      }));
  }
  return redirect("/");
}

const ownerHandler = {
  async fetch(request, env) {
    const url = new URL(request.url);
    const route = `${request.method} ${url.pathname}`;
    try {
      let form;
      if (request.method === "POST") {
        // Forms must come from our own pages. This stops other websites from posting here.
        if (request.headers.get("Origin") !== url.origin) return problemPage("This request was not allowed.", 403);
        form = await request.clone().formData();
      }
      if (route === "POST /login") return await login(form, env);
      if (!["GET /", "POST /action", "GET /authorize", "POST /authorize"].includes(route)) {
        return problemPage("This page does not exist.", 404);
      }
      if (!(await isSignedIn(request, env))) {
        return loginPage(route === "GET /authorize" ? safeNext(url.pathname + url.search) : "/");
      }
      if (route === "GET /authorize") return await showConsent(request, env);
      if (route === "POST /authorize") return await answerConsent(request, form, env);
      if (route === "POST /action") return await act(form, env, url.origin);
      return dashboardPage(await mailboxOf(env).overview(), `${url.origin}/mcp`);
    } catch (error) {
      if (error instanceof AuthorizationError && error.redirectTo) return Response.redirect(error.redirectTo, 302);
      if (error instanceof AuthorizationError) return problemPage(error.description);
      if (error instanceof CimdFetchError) return problemPage("The identity of this app could not be checked.");
      throw error;
    }
  },
};

// --- Entry -------------------------------------------------------------------

/** A fixed key is stored only as a hash, which serves as its connection id. */
const keyConnection = async (key) => `key:${hex(await sha256(key))}`;

const providers = new Map();

/** The OAuth library needs our own address, which is only known once a request arrives. */
function providerFor(origin) {
  if (!providers.has(origin)) {
    const resource = `${origin}/mcp`;
    providers.set(origin, new OAuthProvider({
      apiRoute: "/mcp",
      apiHandler: mcpHandler,
      defaultHandler: ownerHandler,
      authorizeEndpoint: "/authorize",
      tokenEndpoint: "/oauth/token",
      clientRegistrationEndpoint: "/oauth/register",
      clientIdMetadataDocumentEnabled: true,
      clientIdMetadataDocumentFallback: false,
      scopesSupported: ["messages"],
      requiredScopes: ["messages"],
      resourceMetadata: { resource, authorization_servers: [origin], resource_name: "AI Agent Messenger" },
      refreshTokenIdleTTL: 30 * 24 * 60 * 60,
      async resolveExternalToken({ token, env }) {
        if (!/^aam_[0-9a-f]{64}$/.test(token)) return null;
        const connection = await keyConnection(token);
        return (await mailboxOf(env).hasConnection(connection)) ? { props: { connection }, audience: resource } : null;
      },
    }));
  }
  return providers.get(origin);
}

/**
 * Some apps, including those built on the official Python MCP SDK, name themselves twice when
 * they fetch a token: in the Authorization header and as client_id in the body. The OAuth
 * library refuses that. When both names are the same, drop the one in the body. The library
 * still checks the app's secret itself.
 */
async function withoutRepeatedClientId(request) {
  const [, credentials] = (request.headers.get("Authorization") ?? "").match(/^Basic ([\w+/=]+)$/i) ?? [];
  if (!credentials || Number(request.headers.get("Content-Length")) > MAX_REQUEST_BYTES) return request;
  try {
    const body = new URLSearchParams(await request.clone().text());
    const id = decodeURIComponent(atob(credentials).split(":")[0]);
    if (body.getAll("client_id").join() !== id) return request;
    body.delete("client_id");
    const headers = new Headers(request.headers);
    headers.delete("Content-Length");
    return new Request(request.url, { method: "POST", headers, body: body.toString() });
  } catch {
    return request; // malformed input: let the library answer
  }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.protocol !== "https:" && !LOOPBACK.includes(url.hostname)) {
      return problemPage("Use https:// to open this page.", 403);
    }
    if (typeof env.OWNER_KEY !== "string" || env.OWNER_KEY.length < 32) {
      return problemPage("Setup is not finished: the secret OWNER_KEY is missing or shorter than 32 characters.", 503);
    }
    if (request.method === "POST" && url.pathname !== "/mcp") {
      const address = request.headers.get("CF-Connecting-IP") ?? "unknown";
      if (!(await env.SIGN_IN_LIMITER.limit({ key: address })).success) {
        return problemPage("Too many requests. Wait a minute.", 429);
      }
    }
    // Strangers must not be able to fill our storage with made-up apps.
    if (url.pathname === "/oauth/register" && request.method === "POST" &&
        !(await mailboxOf(env).registrationOpen())) {
      return Response.json({
        error: "access_denied",
        error_description: `Open ${url.origin} and press "Allow new apps for 15 minutes" first.`,
      }, { status: 403 });
    }
    if (url.pathname === "/oauth/token" && request.method === "POST") request = await withoutRepeatedClientId(request);
    return providerFor(url.origin).fetch(request, env, ctx);
  },
};
