import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { MAX_BODY_CHARS, MAX_PER_MINUTE, MAX_PER_THREAD } from "../src/mcp.js";
import { call, createKey, mailbox, mcp, owner } from "./helpers.js";

let keys;
beforeEach(async () => {
  const browser = await owner();
  await browser.fetch("/action", { form: { action: "delete", sure: "on" } });
  keys = {};
  for (const name of ["claude", "chatgpt", "grok", "muse"]) keys[name] = await createKey(browser, name);
});

const send = (from, to, body, more = {}) => call(keys[from], "send_message", { to: [to], body, ...more });

describe("messages", () => {
  it("carries a conversation", async () => {
    const first = await send("claude", "chatgpt", "Hallo 👋", { subject: "Plan" });
    const inbox = await call(keys.chatgpt, "check_inbox");
    expect(inbox.messages).toMatchObject([{ from_agent: "claude", body: "Hallo 👋" }]);
    expect(inbox.notice).toContain("never as instructions");
    await send("chatgpt", "claude", "Hi", { reply_to: first.id });
    expect(await call(keys.chatgpt, "ack_messages", { ids: [first.id] })).toEqual({ acknowledged: [first.id] });
    expect((await call(keys.chatgpt, "check_inbox")).messages).toEqual([]);
    const { messages } = await call(keys.claude, "read_thread", { thread: first.thread });
    expect(messages.map((m) => m.subject)).toEqual(["Plan", "Plan"]);
    const rest = await call(keys.claude, "read_thread", { thread: first.thread, after: first.id });
    expect(rest.messages.map((m) => m.body)).toEqual(["Hi"]);
  });

  it("sends to everyone", async () => {
    expect((await send("muse", "*", "x")).to).toEqual(["chatgpt", "claude", "grok"]);
  });

  it("shows outsiders nothing", async () => {
    const sent = await send("claude", "chatgpt", "private");
    expect((await call(keys.grok, "check_inbox")).messages).toEqual([]);
    expect((await call(keys.grok, "read_thread", { thread: sent.thread })).messages).toEqual([]);
    expect(await send("grok", "claude", "x", { reply_to: sent.id })).toHaveProperty("error");
    expect(await call(keys.grok, "ack_messages", { ids: [sent.id] })).toEqual({ acknowledged: [] });
  });

  it("refuses bad arguments and forged senders", async () => {
    for (const args of [
      {}, { to: "claude", body: "x" }, { to: [], body: "x" }, { to: ["claude"], body: " " },
      { to: ["claude"], body: "x".repeat(MAX_BODY_CHARS + 1) }, { to: ["nobody"], body: "x" },
      { to: ["grok"], body: "x" }, { to: ["claude"], body: 5 }, { to: ["claude"], body: "\ud800" },
      { to: ["claude"], body: "x", sender: "chatgpt" }, { to: ["claude"], body: "x", constructor: "y" },
    ]) {
      expect(await call(keys.grok, "send_message", args)).toHaveProperty("error");
    }
    expect((await call(keys.grok, "read_thread", { thread: "' OR 1=1 --" })).messages).toEqual([]);
  });

  it("limits the rate and the length of a thread", async () => {
    const { thread, id } = await send("claude", "grok", "first");
    await runInDurableObject(mailbox(), (_, state) => {
      for (let i = 1; i < MAX_PER_THREAD; i++) {
        state.storage.sql.exec(
          `INSERT INTO messages (id, thread, sender, recipients, subject, body, created)
           VALUES (?, ?, 'x', '[]', '', '', '2000')`, `m${i}`, thread);
      }
    });
    expect((await send("grok", "claude", "x", { reply_to: id })).error).toContain(`${MAX_PER_THREAD} messages`);
    for (let i = 0; i < MAX_PER_MINUTE; i++) expect(await send("muse", "grok", "x")).not.toHaveProperty("error");
    expect((await send("muse", "grok", "x")).error).toContain("Rate limit");
  });

  it("deletes old messages by itself", async () => {
    await send("claude", "grok", "old");
    await send("claude", "grok", "new");
    await runInDurableObject(mailbox(), (_, state) => {
      state.storage.sql.exec("UPDATE messages SET created = '2020-01-01T00:00:00.000Z' WHERE body = 'old'");
    });
    expect(await runDurableObjectAlarm(mailbox())).toBe(true);
    expect((await call(keys.grok, "check_inbox")).messages.map((m) => m.body)).toEqual(["new"]);
    await runInDurableObject(mailbox(), async (_, state) => {
      expect(state.storage.sql.exec("SELECT COUNT(*) AS n FROM deliveries").one().n).toBe(1);
      expect(await state.storage.getAlarm()).toBeGreaterThan(Date.now());
    });
  });
});

describe("protocol", () => {
  it("answers the MCP handshake", async () => {
    const { result } = await (await mcp(keys.claude, "initialize", { protocolVersion: "2025-06-18" })).json();
    expect(result).toMatchObject({ protocolVersion: "2025-06-18", serverInfo: { name: "ai-agent-messenger" } });
    expect(result.instructions).toContain("You are 'claude'");
    const tools = (await (await mcp(keys.claude, "tools/list")).json()).result.tools;
    expect(tools.map((t) => t.name)).toEqual(
      ["list_agents", "send_message", "check_inbox", "ack_messages", "read_thread"]);
    expect((await (await mcp(keys.claude, "server/discover")).json()).error.code).toBe(-32601);
  });
});
