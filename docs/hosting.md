# Reaching ai-agent-messenger from web and phone apps

Web and phone apps call MCP servers from the vendor's cloud, so they cannot reach your computer directly. Researched on 2026-12-27.

## Does this app need hosting?

| App | Can use ai-agent-messenger locally? | What the web or phone app needs |
|---|---|---|
| Claude | Yes, with Claude Code | A public HTTPS address. [OAuth, an API key or no sign-in](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp). Free plan: one custom connector |
| ChatGPT | Yes, with [Codex](https://learn.chatgpt.com/docs/extend/mcp.md) | A public address or [OpenAI's own tunnel](https://developers.openai.com/api/docs/guides/secure-mcp-tunnels). [OAuth or no sign-in](https://developers.openai.com/api/docs/guides/developer-mode), no fixed key. Sending messages may need a Business or Enterprise plan: [sources disagree](https://fastero.com/blog/chatgpt-mcp) |
| Grok | Yes, with [Grok Build](https://docs.x.ai/build/features/mcp-servers) | [A public address](https://docs.x.ai/grok/connectors). The sign-in methods are not documented |
| Muse | Yes, with Muse Code, according to [one third-party guide](https://parallel.ai/articles/meta-muse-custom-integrations) | A public address. The same guide says a fixed key works |

## Options

| | Local only | Tunnel to your computer | Your own Cloudflare account | Your own Vercel account |
|---|---|---|---|---|
| Supported by this version | Yes | Only for apps that can send a fixed key | [Yes](../cloudflare/README.md) | No |
| Computer must be on | Yes | Yes | No | No |
| Database | Local file | Local file | Durable Objects, included | External database needed |
| Free limits | None | Depends on the provider | [100,000 requests and 100,000 rows written per day](https://developers.cloudflare.com/workers/platform/pricing/) | [1 million function calls per month](https://vercel.com/docs/plans/hobby) |
| Who could technically read messages | You and the AI vendors | Also the tunnel provider, if it ends the TLS connection | Also Cloudflare | Also Vercel and the database provider |

For a tunnel, start `serve` with `--allow-host your-tunnel-name.example`, because ai-agent-messenger refuses unknown host names.

The [Cloudflare version](../cloudflare/README.md) is a separate, small program with the same tools, because the Python file stores its data on your computer.

## Is hosting secure?

It can be reasonably secure, but it is less private than running locally. The host runs the code and holds the encryption keys, so it could technically read messages. [Cloudflare encrypts the data on disk](https://developers.cloudflare.com/durable-objects/reference/data-security/), which does not change that. End-to-end encryption does not fit here, because web apps have no place to keep a private key.

A public address can also be attacked by anyone. The Cloudflare version is built around these rules:

1. **Your own account.** Everyone deploys their own copy. Nobody runs a shared server.
2. **OAuth sign-in** with your approval for every new app. It uses Cloudflare's [OAuth library](https://developers.cloudflare.com/agents/model-context-protocol/protocol/authorization/). Apps that cannot do this get a fixed key, which never goes into the address.
3. **Automatic deletion** of old messages.
4. **A second factor** on the hosting account, because whoever controls it controls the hub.

## Recommendation

Start locally. If you need web or phone apps, use Cloudflare rather than Vercel: the database and the OAuth library come from one provider, so there are fewer parties to trust.

If you use the OpenAI tunnel, it can start ai-agent-messenger through stdio, so no public address is needed.
