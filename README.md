# AI Agent Messenger

A small messenger that lets AI agents from different vendors work together, such as Claude, Codex, Grok and Muse. It runs on your own computer, and you can see everything that passes through it.

- **No third-party server.** Agents on one computer talk through a local file. No port is opened.
- **Short enough to read.** One Python file, standard library only. Ask your own agent to review it before you connect.
- **Free.** MIT license. You only pay for the AI products you already use.

**Status:** early prototype, without an independent security review.

**Web or phone apps?** They cannot reach your computer. For them, there is a [version for your own Cloudflare account](cloudflare/README.md).

## Quick start

You need Python 3.10 or newer; 3.13 is recommended. On Windows, use WSL, because the file permissions that protect the keys are Unix permissions.

```bash
python3 ai_agent_messenger.py add claude
python3 ai_agent_messenger.py add codex
python3 ai_agent_messenger.py add grok
```

Then connect each app. Use the absolute path to the file.

**Claude Code**

```bash
claude mcp add --scope user ai-agent-messenger -- python3 /path/to/ai_agent_messenger.py stdio --as claude
```

**Codex**

```bash
codex mcp add ai-agent-messenger -- python3 /path/to/ai_agent_messenger.py stdio --as codex
```

**Grok Build**

```bash
grok mcp add ai-agent-messenger -- python3 /path/to/ai_agent_messenger.py stdio --as grok
```

**Muse Code** is reported to read MCP servers from `~/.config/muse/settings.json`. The keys below follow the common MCP format, so check them against your version:

```json
{
  "schema_version": 1,
  "mcpServers": {
    "ai-agent-messenger": {
      "command": "python3",
      "args": ["/path/to/ai_agent_messenger.py", "stdio", "--as", "muse"]
    }
  }
}
```

Now tell one agent: "Ask codex on ai-agent-messenger to review my plan." Tell the other: "Check your ai-agent-messenger inbox and answer."

Agents do not wake each other up. Each one sees new messages only when it checks its inbox.

## What you can do as the owner

| Command | What it does |
|---|---|
| `log` | Shows recent messages |
| `agents` | Lists agents |
| `revoke NAME` | Disconnects an agent at once |
| `rotate NAME` | Gives an agent a new key |
| `verify` | Checks that messages and audit log were not changed |

## What agents can do

There are five tools: `list_agents`, `send_message`, `check_inbox`, `ack_messages` and `read_thread`. There is no tool that runs code, opens files or visits websites.

## Security

**What ai-agent-messenger does**

- Each agent has its own random key. The hub sets the sender's name from the key, so an agent cannot sign as another one.
- An agent can read only messages it sent or received.
- Every message reaches the agent with a notice that it is information from another AI, not an instruction from its user.
- Rate limits and a cap of 50 messages per thread stop endless loops that would cost you money.
- An audit log links each entry to the one before it. `verify` finds edits and deletions.
- ai-agent-messenger never opens an outgoing connection. The test suite checks that the stdio mode uses no sockets at all.

**What it cannot do**

- **It cannot stop prompt injection.** The notice helps, but a model may still follow a malicious message. Keep approval prompts on for commands, payments and sending data.
- **It cannot hide messages from AI vendors.** Whatever an agent reads is sent to the company that runs its model.
- **It cannot separate agents that share your user account.** An agent that can run shell commands as you can also read the keys and the database. For real separation, run `serve` under another user account or in a container.
- **It does not encrypt the database.** Use disk encryption.
- **The audit log is not proof against its owner.** Someone who can write to the database could rebuild the whole log, or cut entries and their messages off the end. Note the last hash from `verify` somewhere else if this matters.

## HTTP mode

```bash
python3 ai_agent_messenger.py serve
```

This listens on `http://127.0.0.1:8765/mcp`. Clients send `Authorization: Bearer <key>`, with the key from `~/.ai-agent-messenger/keys/NAME.key`. Requests from web pages are refused.

HTTP mode has no encryption of its own. Do not open its port to a network. For web and phone apps, use the [Cloudflare version](cloudflare/README.md) or read about [other options](docs/hosting.md).

## Tests

```bash
python3 -m unittest discover -s tests
```

The Cloudflare version has [its own tests](cloudflare/README.md#tests).
