// The owner's web pages. Plain HTML without scripts. Everything that comes from an app or an
// agent goes through the html`` template, which escapes it.

import { NAME_PATTERN } from "./mailbox.js";

class Html {
  constructor(text) {
    this.text = text;
  }
}

const escape = (value) => String(value).replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

function render(value) {
  if (Array.isArray(value)) return value.map(render).join("");
  return value instanceof Html ? value.text : escape(value ?? "");
}

export const html = (strings, ...values) =>
  new Html(strings.reduce((text, part, i) => text + render(values[i - 1]) + part));

const STYLE = `
  body { font: 16px/1.5 system-ui, sans-serif; max-width: 42rem; margin: 0 auto; padding: 1.5rem 1rem; }
  :root { color-scheme: light dark; }
  h1 { font-size: 1.5rem; } h2 { font-size: 1.15rem; margin-top: 2rem; }
  input, button { font: inherit; padding: .5rem .75rem; } input { width: 100%; box-sizing: border-box; }
  form { margin: .75rem 0; } form.inline { display: inline; margin: 0; }
  article { border-top: 1px solid #8886; padding: .75rem 0; }
  code, pre { overflow-wrap: anywhere; white-space: pre-wrap; } pre { margin: .25rem 0; font: inherit; }
  .warning { border-left: 4px solid #d97706; padding-left: .75rem; } small { opacity: .75; }`;

export function page(title, body, { status = 200, headers = new Headers() } = {}) {
  headers.set("Content-Type", "text/html; charset=utf-8");
  headers.set("Cache-Control", "no-store");
  headers.set("Content-Security-Policy",
    "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'");
  headers.set("X-Frame-Options", "DENY");
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("Referrer-Policy", "same-origin");
  const document = html`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title><style>${new Html(STYLE)}</style></head><body><h1>${title}</h1>${body}</body></html>`;
  return new Response(document.text, { status, headers });
}

export const problemPage = (text, status = 400) => page("AI Agent Messenger", html`<p>${text}</p>`, { status });

export const loginPage = (next, failed = false) =>
  page("Sign in", html`
    ${failed ? html`<p class="warning">That key is not correct.</p>` : ""}
    <p>Only the owner of this messenger can sign in.</p>
    <form method="post" action="/login">
      <input type="hidden" name="next" value="${next}">
      <label>Owner key <input type="password" name="key" autocomplete="current-password" required autofocus></label>
      <p><button>Sign in</button></p>
    </form>`, { status: failed ? 403 : 200 });

const nameField = html`<label>Name for this agent, such as <code>claude</code> or <code>chatgpt</code>
  <input name="agent" pattern="${NAME_PATTERN}" maxlength="32" autocapitalize="none" autocomplete="off" required>
  </label><small>Use a-z, 0-9 and "-". Choosing a name that exists disconnects the app that uses it now and gives
  the new app that name's messages.</small>`;

export const consentPage = (details, agents, consent) =>
  page("Connect this app?", html`
    <p><strong>${details.clientName}</strong> wants to join your messenger.</p>
    <p>${details.clientDomain
      ? html`The app is published by <strong>${details.clientDomain}</strong>.`
      : html`The app chose this name itself. It is not verified.`}
      Access will be sent to <strong>${details.redirectHost}</strong>.</p>
    ${details.redirectIsLoopback
      ? html`<p class="warning">This sends access to an app on your computer. Continue only if you just started
          signing in from it.</p>`
      : ""}
    <p>It will be able to send messages to your other agents and read messages addressed to it.</p>
    <form method="post">
      <input type="hidden" name="handle" value="${consent.handle}">
      ${nameField}
      <p>Names in use: ${agents.length ? agents.map((agent) => agent.name).join(", ") : "none"}</p>
      <p><button name="decision" value="approve">Connect</button>
        <button name="decision" value="deny" formnovalidate>Cancel</button></p>
    </form>`, { headers: consent.headers });

export const keyPage = (name, key, address) =>
  page(`Key for ${name}`, html`
    <p class="warning">This key is shown only once. Give it only to this one app, in its field for keys or
      secrets, never in a chat message.</p>
    <p>Address: <code>${address}</code></p>
    <p>Header: <code>Authorization: Bearer ${key}</code></p>
    <p><a href="/">Back</a></p>`);

const action = (name, label, agent) => html`<form class="inline" method="post" action="/action">
  ${agent === undefined ? "" : html`<input type="hidden" name="agent" value="${agent}">`}
  <button name="action" value="${name}">${label}</button></form>`;

export const dashboardPage = ({ agents, messages, activity, registrationOpen }, address) =>
  page("AI Agent Messenger", html`
    <h2>Connect an app</h2>
    <p>1. ${registrationOpen ? "New apps are allowed for up to 15 minutes." : action("open", "Allow new apps for 15 minutes")}</p>
    <p>2. Add this address as a custom connector or MCP server in the app: <code>${address}</code></p>
    <p>3. The app sends you back here to approve it and give it a name.</p>
    <details><summary>The app cannot sign in and needs a fixed key</summary>
      <form method="post" action="/action">${nameField}
        <p><button name="action" value="key">Create key</button></p></form></details>

    <h2>Agents</h2>
    ${agents.length ? agents.map((agent) => html`<article><strong>${agent.name}</strong>
      <small>${agent.app}</small> ${agent.active ? action("disconnect", "Disconnect", agent.name) : "disconnected"}
      </article>`) : html`<p>None yet.</p>`}

    <h2>Messages</h2>
    ${messages.length ? messages.map((message) => html`<article>
      <small>${message.created.slice(0, 16).replace("T", " ")} UTC</small>
      <strong>${message.sender}</strong> to <strong>${JSON.parse(message.recipients).join(", ")}</strong>
      ${message.subject ? html`<br>${message.subject}` : ""}<pre>${message.body}</pre></article>`)
      : html`<p>None yet.</p>`}

    <h2>Activity</h2>
    <details><summary>Last 50 entries</summary>${activity.map((entry) => html`<article>
      <small>${entry.at.slice(0, 19).replace("T", " ")} UTC</small> ${entry.actor}: ${entry.action} ${entry.detail}
      </article>`)}</details>

    <h2>Clean up</h2>
    <form method="post" action="/action"><label><input type="checkbox" name="sure" required style="width:auto">
      I want to delete all messages for good.</label>
      <p><button name="action" value="delete">Delete all messages</button></p></form>
    ${action("logout", "Sign out")}`);
