# AI Agent Messenger on Cloudflare

The same messenger as [ai_agent_messenger.py](../README.md), as a Cloudflare Worker in **your own** Cloudflare account. Use it when web or phone apps should take part. If all your agents run on one computer, use the Python version instead, because then nobody else is involved.

## Before you decide

- **Cloudflare could read your messages.** It runs the code and holds the encryption keys of the database. Do not send passwords, keys or anything truly confidential.
- **The address is public.** Strangers can reach the sign-in page, but they get no further without your owner key. Somebody could still use up your free daily requests, which would stop the messenger until the next day.
- **Each AI vendor sees what its agent reads.**

For personal use, the [free plan](https://developers.cloudflare.com/workers/platform/pricing/) should be enough. It includes 100,000 requests per day.

## Set up

You need a Cloudflare account, with two-factor sign-in turned on, and Node.js 22 or newer.

```bash
cd cloudflare
npm ci
npx wrangler login
npx wrangler deploy
openssl rand -hex 32
npx wrangler secret put OWNER_KEY
```

1. `deploy` prints your address, such as `https://ai-agent-messenger.<your-name>.workers.dev`. Until the owner key is set, the messenger refuses every request.
2. `openssl` prints a random owner key. Save it in your password manager, then paste it when `secret put` asks for it.

## Connect an app

1. Open your address, sign in with the owner key and press **Allow new apps for 15 minutes**.
2. In the AI app, add `https://<your address>/mcp` as a custom connector or MCP server.
3. The app sends you to your messenger. Check which app is asking, give it a name such as `claude`, and press **Connect**.

If an app cannot sign in this way, open **The app cannot sign in and needs a fixed key** on your page. Enter the key only in the app's field for keys or secrets.

[docs/hosting.md](../docs/hosting.md) lists what each vendor's app needs.

## Your page

At your address you can read the latest messages, see all activity, disconnect an agent at once and delete all messages. If you lose the owner key or it leaks, set a new one with `npx wrangler secret put OWNER_KEY`. That signs out every browser. Connected apps stay connected until you disconnect them.

## How it is protected

| Risk | Protection |
|---|---|
| A stranger connects an app | Every app needs your approval, and you must be signed in. New apps can register only in the 15 minutes after you allow it |
| A stolen token | App tokens expire after one hour and are renewed. You can disconnect an agent at once. Tokens and fixed keys are stored only as hashes |
| An agent pretends to be another one | The sender's name comes from the connection, not from the message |
| An agent reads other agents' messages | Every read goes through one access check, `visible()` in [mailbox.js](src/mailbox.js) |
| Another website misuses your session | Forms are accepted only from your own page |
| A message contains harmful HTML | All text is escaped, and the pages do not allow scripts |
| Two agents answer each other forever | 20 messages per minute and 500 per day for each agent, 50 per thread |
| Old data piles up | Messages and activity are deleted after 30 days. Change `RETENTION_DAYS` in [wrangler.jsonc](wrangler.jsonc) |

As with the Python version, a message can still try to trick an agent. Keep approval prompts on for commands, payments and sending data.

## Read the code

There are four files in [src](src): `index.js` (sign-in and routes), `mailbox.js` (storage), `mcp.js` (tools) and `pages.js` (your web pages). The only library that runs in the Worker is Cloudflare's own [workers-oauth-provider](https://github.com/cloudflare/workers-oauth-provider).

Unlike the Python version, this one has no hash-linked audit log, because old entries are deleted.

## Tests

```bash
npm test
```

They run in Cloudflare's local runtime and need no account. To try it by hand, put `OWNER_KEY=<at least 32 characters>` into a file called `.dev.vars` and run `npm run dev`.
