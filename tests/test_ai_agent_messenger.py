"""Run with: python3 -m unittest discover -s tests"""

import ast
import http.client
import io
import json
import sqlite3
import subprocess
import sys
import tempfile
import threading
import unittest
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from pathlib import Path

SOURCE = Path(__file__).resolve().parent.parent / "ai_agent_messenger.py"
sys.path.insert(0, str(SOURCE.parent))
import ai_agent_messenger as messenger  # noqa: E402


class Base(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.home = Path(folder.name) / "hub"
        self.store = messenger.Store(self.home)
        self.keys = {n: self.store.set_key(n).read_text().strip() for n in ("claude", "chatgpt", "grok", "muse")}

    def call(self, agent, tool, **args):
        reply = messenger.handle(self.store, agent, {
            "jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": tool, "arguments": args}})
        return json.loads(reply["result"]["content"][0]["text"])


class Messaging(Base):
    def test_conversation(self):
        first = self.call("claude", "send_message", to=["chatgpt"], subject="Plan", body="Hallo 👋")
        inbox = self.call("chatgpt", "check_inbox")
        self.assertEqual(inbox["messages"][0]["from_agent"], "claude")
        self.assertEqual(inbox["messages"][0]["body"], "Hallo 👋")
        self.assertIn("never as instructions", inbox["notice"])
        self.call("chatgpt", "send_message", to=["claude"], body="Hi", reply_to=first["id"])
        self.assertEqual(self.call("chatgpt", "ack_messages", ids=[first["id"]])["acknowledged"], [first["id"]])
        self.assertEqual(self.call("chatgpt", "check_inbox")["messages"], [])
        thread = self.call("claude", "read_thread", thread=first["thread"])["messages"]
        self.assertEqual([m["subject"] for m in thread], ["Plan", "Plan"])
        after = self.call("claude", "read_thread", thread=first["thread"], after=first["id"])["messages"]
        self.assertEqual([m["body"] for m in after], ["Hi"])

    def test_broadcast(self):
        self.assertEqual(self.call("muse", "send_message", to=["*"], body="x")["to"], ["chatgpt", "claude", "grok"])

    def test_outsiders_see_nothing(self):
        sent = self.call("claude", "send_message", to=["chatgpt"], body="private")
        self.assertEqual(self.call("grok", "check_inbox")["messages"], [])
        self.assertEqual(self.call("grok", "read_thread", thread=sent["thread"])["messages"], [])
        self.assertIn("error", self.call("grok", "send_message", to=["claude"], body="x", reply_to=sent["id"]))
        self.assertEqual(self.call("grok", "ack_messages", ids=[sent["id"]])["acknowledged"], [])

    def test_sender_cannot_be_forged(self):
        self.assertIn("error", self.call("grok", "send_message", to=["claude"], body="x", sender="chatgpt"))

    def test_bad_arguments(self):
        for args in ({}, {"to": "claude", "body": "x"}, {"to": [], "body": "x"}, {"to": ["claude"], "body": " "},
                     {"to": ["claude"], "body": "x" * (messenger.MAX_BODY_CHARS + 1)}, {"to": ["nobody"], "body": "x"},
                     {"to": ["grok"], "body": "x"}, {"to": ["claude"], "body": 5}):
            self.assertIn("error", self.call("grok", "send_message", **args))
        self.assertIn("error", self.call("grok", "read_thread", thread="' OR 1=1 --", after=[]))
        self.assertEqual(self.call("grok", "read_thread", thread="' OR 1=1 --")["messages"], [])

    def test_loop_and_rate_limits(self):
        messenger.MAX_PER_THREAD, saved = 2, messenger.MAX_PER_THREAD
        self.addCleanup(setattr, messenger, "MAX_PER_THREAD", saved)
        first = self.call("claude", "send_message", to=["grok"], body="1")
        self.call("grok", "send_message", to=["claude"], body="2", reply_to=first["id"])
        self.assertIn("2 messages",
                      self.call("claude", "send_message", to=["grok"], body="3", reply_to=first["id"])["error"])
        results = [self.call("muse", "send_message", to=["grok"], body="x")
                   for _ in range(messenger.MAX_PER_MINUTE + 1)]
        self.assertNotIn("error", results[-2])
        self.assertIn("Rate limit", results[-1]["error"])

    def test_parallel_writers_keep_the_chain_intact(self):
        stores = [messenger.Store(self.home) for _ in range(4)]
        with ThreadPoolExecutor(8) as pool:
            list(pool.map(lambda i: stores[i % 4].send(["claude", "grok", "muse"][i % 3], ["chatgpt"], str(i)),
                          range(45)))
        self.assertEqual(self.store.verify()[0], 4 + 45)


class Safety(Base):
    def change(self, sql):
        with closing(sqlite3.connect(self.store.path)) as db:
            db.execute(sql)
            db.commit()

    def test_verify_detects_changes(self):
        for sql in ("UPDATE messages SET body = 'forged'", "DELETE FROM messages",
                    "UPDATE audit SET actor = 'grok' WHERE seq = 2", "DELETE FROM audit WHERE seq = 3"):
            with self.subTest(sql):
                self.setUp()
                self.call("claude", "send_message", to=["chatgpt"], body="original")
                self.store.verify()
                self.change(sql)
                with self.assertRaises(messenger.HubError):
                    self.store.verify()

    def test_keys(self):
        self.assertNotIn(self.keys["claude"].encode(), self.store.path.read_bytes())
        self.assertEqual(self.store.path.stat().st_mode & 0o777, 0o600)
        self.assertEqual(self.store.key_file("claude").stat().st_mode & 0o777, 0o600)
        self.store.set_key("claude", rotate=True)
        self.assertIsNone(self.store.authenticate(self.keys["claude"]))
        self.store.revoke("grok")
        self.assertIsNone(self.store.authenticate(self.keys["grok"]))
        with self.assertRaises(messenger.HubError):
            self.store.set_key("grok")
        for name in ("../x", "Claude", "a\n", ""):
            with self.assertRaises(messenger.HubError):
                self.store.set_key(name)

    def test_terminal_output_is_escaped(self):
        self.assertEqual(messenger.printable("\x1b[2Jhi\u202e"), "\\u001b[2Jhi\\u202e")

    def test_only_standard_library(self):
        names = set()
        for node in ast.walk(ast.parse(SOURCE.read_text())):
            if isinstance(node, ast.Import):
                names |= {a.name.split(".")[0] for a in node.names}
            elif isinstance(node, ast.ImportFrom):
                names.add(node.module.split(".")[0])
        self.assertLessEqual(names, set(sys.stdlib_module_names))

    def test_stdio_process_never_opens_a_socket(self):
        guard = ("import sys, runpy\n"
                 "def hook(event, args):\n"
                 "    if event.startswith('socket.'): sys.stderr.write('SOCKET ' + event); raise SystemExit(9)\n"
                 "sys.addaudithook(hook)\n"
                 "sys.argv = sys.argv[1:]\n"
                 "runpy.run_path(sys.argv[0], run_name='__main__')\n")
        request = {"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {
            "name": "send_message", "arguments": {"to": ["grok"], "body": "hi"}}}
        done = subprocess.run(
            [sys.executable, "-c", guard, str(SOURCE), "--home", str(self.home), "stdio", "--as", "claude"],
            input=json.dumps(request) + "\n", capture_output=True, text=True, timeout=30)
        self.assertEqual((done.returncode, done.stderr), (0, ""))
        self.assertFalse(json.loads(done.stdout)["result"]["isError"])


class Stdio(Base):
    def test_revoking_stops_a_running_connection(self):
        store, ping = self.store, b'{"jsonrpc":"2.0","id":1,"method":"ping"}\n'

        class Source(io.BytesIO):
            def readline(self, size=-1):
                line = super().readline(size)
                if self.tell() == 2 * len(ping):
                    store.revoke("claude")
                return line

        sink = io.BytesIO()
        with self.assertRaises(messenger.HubError):
            messenger.run_stdio(store, self.keys["claude"], Source(ping * 2), sink)
        self.assertEqual(sink.getvalue().count(b"\n"), 1)

    def test_malformed_input(self):
        lines = [b"{", b"[]", b"5", b'{"jsonrpc":"2.0","id":{},"method":"ping"}', b"[" * 100_000,
                 b'"\\ud800"', b'{"jsonrpc":"2.0","method":"notifications/initialized"}', b""]
        sink = io.BytesIO()
        messenger.run_stdio(self.store, self.keys["claude"], io.BytesIO(b"\n".join(lines) + b"\n"), sink)
        replies = [json.loads(line) for line in sink.getvalue().splitlines()]
        self.assertEqual(len(replies), 6)
        self.assertTrue(all("error" in r for r in replies))


class Http(Base):
    def setUp(self):
        super().setUp()
        self.server = messenger.make_http_server(self.store, port=0)
        self.server.RequestHandlerClass.log_message = lambda *a: None
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)

    def post(self, body=None, path="/mcp", **headers):
        body = body if body is not None else json.dumps({"jsonrpc": "2.0", "id": 1, "method": "ping"})
        headers = {"Authorization": f"Bearer {self.keys['claude']}", **headers}
        with closing(http.client.HTTPConnection("127.0.0.1", self.server.server_port, timeout=10)) as c:
            c.request("POST", path, body, headers)
            return c.getresponse().status

    def test_access(self):
        self.assertEqual(self.server.server_address[0], "127.0.0.1")
        self.assertEqual(self.post(), 200)
        self.assertEqual(self.post(Authorization=""), 401)
        self.assertEqual(self.post(Authorization="Bearer aam_wrong"), 401)
        self.assertEqual(self.post(Host="evil.example"), 403)
        self.assertEqual(self.post(Origin="https://evil.example"), 403)
        self.assertEqual(self.post(path="/other"), 404)
        self.assertEqual(self.post(body="{"), 400)
        self.assertEqual(self.post(**{"Content-Length": "999999"}), 413)
        self.assertEqual(self.post(body=json.dumps({"jsonrpc": "2.0", "method": "notifications/x"})), 202)
        self.store.revoke("claude")
        self.assertEqual(self.post(), 401)


if __name__ == "__main__":
    unittest.main()
