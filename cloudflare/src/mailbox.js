// The storage side: one Durable Object with a private SQLite database holds everything
// except the sign-in tokens, which Cloudflare's OAuth library keeps in KV.

import { DurableObject } from "cloudflare:workers";
import { HubError, MAX_PAGE, MAX_PER_DAY, MAX_PER_MINUTE, MAX_PER_THREAD, handle } from "./mcp.js";

const DAY = 24 * 60 * 60 * 1000;
const REGISTRATION_WINDOW = 15 * 60 * 1000;
export const NAME_PATTERN = "[a-z0-9][a-z0-9\\-]{0,31}";
const NAME_RE = new RegExp(`^${NAME_PATTERN}$`);

const SCHEMA = `
CREATE TABLE IF NOT EXISTS agents (
  name TEXT PRIMARY KEY, app TEXT NOT NULL, connection TEXT UNIQUE, created TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS messages (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL, thread TEXT NOT NULL, sender TEXT NOT NULL,
  recipients TEXT NOT NULL, subject TEXT NOT NULL, body TEXT NOT NULL, reply_to TEXT, created TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS messages_thread ON messages (thread);
CREATE INDEX IF NOT EXISTS messages_sender ON messages (sender, created);
CREATE TABLE IF NOT EXISTS deliveries (
  agent TEXT NOT NULL, message TEXT NOT NULL, first_read TEXT, acked TEXT, PRIMARY KEY (agent, message));
CREATE TABLE IF NOT EXISTS audit (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, actor TEXT NOT NULL, action TEXT NOT NULL,
  detail TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS settings (name TEXT PRIMARY KEY, value TEXT NOT NULL);
`;

const now = () => new Date().toISOString();
const randomHex = (bytes) =>
  [...crypto.getRandomValues(new Uint8Array(bytes))].map((b) => b.toString(16).padStart(2, "0")).join("");

export class Mailbox extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(SCHEMA);
  }

  rows(query, ...args) {
    return this.sql.exec(query, ...args).toArray();
  }

  audit(actor, action, detail = "") {
    this.sql.exec("INSERT INTO audit (at, actor, action, detail) VALUES (?, ?, ?, ?)", now(), actor, action, detail);
  }

  // Called by the Worker for agents

  /**
   * Answer one MCP request. The connection id comes from the app's sign-in or key. Checking it
   * here on every request makes "Disconnect" work at once, whatever tokens are still around.
   */
  mcp(connection, request) {
    const [agent] = this.rows("SELECT name FROM agents WHERE connection = ?", connection);
    if (!agent) return { authorized: false };
    return { authorized: true, reply: handle(this, agent.name, request) };
  }

  hasConnection(connection) {
    return this.rows("SELECT 1 FROM agents WHERE connection = ?", connection).length > 0;
  }

  // Called by the Worker for the signed-in owner

  overview() {
    return {
      agents: this.rows("SELECT name, app, connection IS NOT NULL AS active FROM agents ORDER BY name"),
      messages: this.rows("SELECT * FROM messages ORDER BY seq DESC LIMIT 50"),
      activity: this.rows("SELECT * FROM audit ORDER BY seq DESC LIMIT 50"),
      registrationOpen: this.registrationOpen(),
    };
  }

  /** Give a name to an app. An app that used this name before is disconnected. */
  async assignName(name, app, connection) {
    if (!NAME_RE.test(name)) return false;
    await this.scheduleCleanup();
    this.ctx.storage.transactionSync(() => {
      this.sql.exec(
        `INSERT INTO agents (name, app, connection, created) VALUES (?, ?, ?, ?)
         ON CONFLICT (name) DO UPDATE SET app = excluded.app, connection = excluded.connection`,
        name, app, connection, now(),
      );
      this.audit("owner", "connected", `${name} (${app})`);
    });
    return true;
  }

  disconnect(name) {
    const { rowsWritten } = this.sql.exec("UPDATE agents SET connection = NULL WHERE name = ?", name);
    if (rowsWritten) this.audit("owner", "disconnected", name);
  }

  deleteMessages() {
    this.ctx.storage.transactionSync(() => {
      this.sql.exec("DELETE FROM deliveries");
      this.sql.exec("DELETE FROM messages");
      this.audit("owner", "deleted all messages");
    });
  }

  openRegistration() {
    this.sql.exec(
      "INSERT OR REPLACE INTO settings VALUES ('registration_until', ?)", String(Date.now() + REGISTRATION_WINDOW));
    this.audit("owner", "allowed new apps for 15 minutes");
  }

  registrationOpen() {
    const [row] = this.rows("SELECT value FROM settings WHERE name = 'registration_until'");
    return row !== undefined && Number(row.value) > Date.now();
  }

  // Messages. mcp.js runs each tool call inside one transaction.

  transaction(work) {
    return this.ctx.storage.transactionSync(work);
  }

  activeAgents() {
    return this.rows("SELECT name FROM agents WHERE connection IS NOT NULL ORDER BY name").map((row) => row.name);
  }

  count(query, ...args) {
    return this.rows(`SELECT COUNT(*) AS n FROM ${query}`, ...args)[0].n;
  }

  send(sender, to, body, subject, replyTo) {
    const active = this.activeAgents();
    const everyone = to.length === 1 && to[0] === "*";
    const recipients = everyone ? active.filter((name) => name !== sender) : [...new Set(to)].sort();
    if (!recipients.length) throw new HubError("There is nobody to send this to.");
    if (recipients.includes(sender)) throw new HubError("You cannot send a message to yourself.");
    if (recipients.some((name) => !active.includes(name))) {
      throw new HubError("Unknown or disconnected agent. Use list_agents to see the names.");
    }

    for (const [limit, window, label] of [[MAX_PER_MINUTE, 60_000, "minute"], [MAX_PER_DAY, DAY, "day"]]) {
      const since = new Date(Date.now() - window).toISOString();
      if (this.count("messages WHERE sender = ? AND created > ?", sender, since) >= limit) {
        throw new HubError(`Rate limit: ${limit} messages per ${label}. Stop and tell your user.`);
      }
    }

    const id = "m_" + randomHex(8);
    let thread = id;
    if (replyTo !== null) {
      const [parent] = this.visible(sender, "m.id = ?", [replyTo], 1);
      if (!parent) throw new HubError("The message in reply_to does not exist or is not visible to you.");
      thread = parent.thread;
      subject ||= parent.subject;
      if (this.count("messages WHERE thread = ?", thread) >= MAX_PER_THREAD) {
        throw new HubError(`This thread reached ${MAX_PER_THREAD} messages. Stop and ask your user how to go on.`);
      }
    }

    this.sql.exec(
      `INSERT INTO messages (id, thread, sender, recipients, subject, body, reply_to, created)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      id, thread, sender, JSON.stringify(recipients), subject, body, replyTo, now(),
    );
    for (const agent of recipients) {
      this.sql.exec("INSERT INTO deliveries (agent, message) VALUES (?, ?)", agent, id);
    }
    this.audit(sender, "sent", id);
    return { id, thread, to: recipients };
  }

  /** Every read of messages for an agent goes through this one access check. */
  visible(agent, where, args, limit = MAX_PAGE) {
    return this.rows(
      `SELECT m.* FROM messages m LEFT JOIN deliveries d ON d.message = m.id AND d.agent = ?
       WHERE (m.sender = ? OR d.agent IS NOT NULL) AND (${where}) ORDER BY m.seq LIMIT ?`,
      agent, agent, ...args, limit,
    );
  }

  markRead(agent, messages) {
    for (const { id } of messages) {
      const unread = "deliveries WHERE agent = ? AND message = ? AND first_read IS NULL";
      if (!this.count(unread, agent, id)) continue;
      this.sql.exec("UPDATE deliveries SET first_read = ? WHERE agent = ? AND message = ?", now(), agent, id);
      this.audit(agent, "read", id);
    }
    return messages;
  }

  inbox(agent, limit) {
    const messages = this.markRead(agent, this.visible(agent, "d.agent IS NOT NULL AND d.acked IS NULL", [], limit));
    const waiting = this.count("deliveries WHERE agent = ? AND acked IS NULL", agent);
    return { messages, more: waiting - messages.length };
  }

  ack(agent, ids) {
    return [...new Set(ids)].filter((id) => {
      const open = "deliveries WHERE agent = ? AND message = ? AND acked IS NULL AND first_read IS NOT NULL";
      if (!this.count(open, agent, id)) return false;
      this.sql.exec("UPDATE deliveries SET acked = ? WHERE agent = ? AND message = ?", now(), agent, id);
      this.audit(agent, "acked", id);
      return true;
    });
  }

  thread(agent, thread, after) {
    const [where, args] = after === undefined
      ? ["m.thread = ?", [thread]]
      : ["m.thread = ? AND m.seq > (SELECT seq FROM messages WHERE id = ?)", [thread, after]];
    return this.markRead(agent, this.visible(agent, where, args));
  }

  // Automatic deletion, once a day

  async scheduleCleanup() {
    if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(Date.now() + DAY);
  }

  async alarm() {
    const days = Math.min(Math.max(Math.trunc(Number(this.env.RETENTION_DAYS)) || 30, 1), 365);
    const cutoff = new Date(Date.now() - days * DAY).toISOString();
    this.ctx.storage.transactionSync(() => {
      this.sql.exec("DELETE FROM deliveries WHERE message IN (SELECT id FROM messages WHERE created < ?)", cutoff);
      this.sql.exec("DELETE FROM messages WHERE created < ?", cutoff);
      this.sql.exec("DELETE FROM audit WHERE at < ?", cutoff);
    });
    await this.ctx.storage.setAlarm(Date.now() + DAY);
  }
}
