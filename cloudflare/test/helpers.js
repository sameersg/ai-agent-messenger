import { env, exports } from "cloudflare:workers";

export const ORIGIN = "https://hub.example";
export const mailbox = () => env.MAILBOX.get(env.MAILBOX.idFromName("main"));

let address = 0;

/** A browser or app with its own cookies and IP address. It never follows redirects. */
export class Client {
  cookies = new Map();
  ip = `192.0.2.${++address}`;

  async fetch(path, { form, headers = {}, ...init } = {}) {
    const request = new Request(new URL(path, ORIGIN), {
      redirect: "manual",
      ...init,
      ...(form && { method: "POST", body: new URLSearchParams(form) }),
      headers: {
        "CF-Connecting-IP": this.ip,
        Cookie: [...this.cookies].map(([name, value]) => `${name}=${value}`).join("; "),
        ...(form && { Origin: ORIGIN }),
        ...headers,
      },
    });
    const response = await exports.default.fetch(request);
    for (const cookie of response.headers.getSetCookie()) {
      const [name, value] = cookie.split(";")[0].split(/=(.*)/);
      this.cookies.set(name, value);
    }
    return response;
  }

  signIn(key = env.OWNER_KEY, next = "/") {
    return this.fetch("/login", { form: { key, next } });
  }
}

export async function owner() {
  const client = new Client();
  await client.signIn();
  return client;
}

export function mcp(token, method, params, extra = {}) {
  return new Client().fetch("/mcp", {
    method: "POST",
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    headers: { "Content-Type": "application/json", ...(token && { Authorization: `Bearer ${token}` }), ...extra },
  });
}

export async function call(token, name, args = {}) {
  const { result } = await (await mcp(token, "tools/call", { name, arguments: args })).json();
  return JSON.parse(result.content[0].text);
}

export async function createKey(browser, agent) {
  const text = await (await browser.fetch("/action", { form: { action: "key", agent } })).text();
  return text.match(/aam_[0-9a-f]{64}/)[0];
}

export const REDIRECT = "https://app.example/callback";

export function register(name = "Test App") {
  return new Client().fetch("/oauth/register", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ client_name: name, redirect_uris: [REDIRECT], token_endpoint_auth_method: "none" }),
  });
}

const base64url = (bytes) =>
  btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=/g, "");

export async function authorizeUrl(clientId, changes = {}) {
  const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = base64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  const query = new URLSearchParams({
    response_type: "code", client_id: clientId, redirect_uri: REDIRECT, state: "s1", scope: "messages",
    code_challenge: challenge, code_challenge_method: "S256", resource: `${ORIGIN}/mcp`, ...changes,
  });
  return { path: `/authorize?${query}`, verifier };
}

export const handleIn = (text) => text.match(/name="handle" value="([^"]+)"/)[1];

export const exchange = (fields) => new Client().fetch("/oauth/token", {
  method: "POST", body: new URLSearchParams(fields),
});

/** The whole sign-in as a real app does it. */
export async function connectApp(browser, agent, appName) {
  await browser.fetch("/action", { form: { action: "open" } });
  const { client_id } = await (await register(appName)).json();
  const { path, verifier } = await authorizeUrl(client_id);
  const handle = handleIn(await (await browser.fetch(path)).text());
  const approved = await browser.fetch(path, { form: { handle, agent, decision: "approve" } });
  const code = new URL(approved.headers.get("Location")).searchParams.get("code");
  const fields = { grant_type: "authorization_code", code, client_id, redirect_uri: REDIRECT, code_verifier: verifier };
  return { client_id, fields, ...(await (await exchange(fields)).json()) };
}
