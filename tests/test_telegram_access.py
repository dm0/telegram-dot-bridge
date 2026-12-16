"""Verify the owner-scoped Telegram setup without contacting the real bot."""

import importlib.util
import io
import json
from pathlib import Path
import unittest
from unittest.mock import patch


path = Path(__file__).resolve().parents[1] / "ci" / "configure-telegram-access.py"
spec = importlib.util.spec_from_file_location("telegram_access", path)
setup = importlib.util.module_from_spec(spec)
spec.loader.exec_module(setup)


class TelegramAccessCommandsTest(unittest.TestCase):
    def setUp(self):
        self.scope = {"type": "chat", "chat_id": 123}
        self.calls = []
        self.scoped = [{"command": "ping", "description": "Проверка"}]
        self.inherited = [{"command": "help", "description": "Помощь"}]
        self.private_menu = {"type": "default"}
        self.default_menu = {"type": "commands"}
        self.chat = {"id": 123, "type": "private"}
        self.open = patch.object(setup.urllib.request, "urlopen", self.fake_open)
        self.open.start()
        self.addCleanup(self.open.stop)
        self.call = setup.telegram_api("42:fake-token")

    def fake_open(self, request, timeout):
        self.assertEqual(request.get_method(), "POST")
        self.assertTrue(request.full_url.startswith("https://api.telegram.org/bot42:fake-token/"))
        method = request.full_url.rsplit("/", 1)[-1]
        params = json.loads(request.data)
        self.calls.append((method, params))
        if method == "getChat":
            result = self.chat
        elif method == "getMyCommands":
            result = self.scoped if params["scope"] == self.scope else self.inherited
        elif method == "getChatMenuButton":
            result = self.private_menu if "chat_id" in params else self.default_menu
        elif method == "setMyCommands":
            self.assertEqual(params["scope"], self.scope)
            self.scoped = params["commands"]
            result = True
        elif method == "setChatMenuButton":
            self.assertEqual(params["chat_id"], 123)
            self.private_menu = params["menu_button"]
            result = True
        else:
            self.fail(f"Unexpected method {method}")
        return io.BytesIO(json.dumps({"ok": True, "result": result}).encode())

    def mutations(self):
        return [(method, params) for method, params in self.calls if method.startswith("set")]

    def test_exact_owner_scope_preserves_commands_and_is_idempotent(self):
        setup.install(self.call, 123, "ru")
        self.assertEqual(self.mutations(), [
            ("setMyCommands", {"scope": self.scope, "language_code": "ru", "commands": [
                {"command": "ping", "description": "Проверка"}, setup.ACCESS,
            ]}),
            ("setChatMenuButton", {"chat_id": 123, "menu_button": {"type": "commands"}}),
        ])
        self.calls.clear()
        setup.install(self.call, 123, "ru")
        self.assertEqual(self.mutations(), [])

    def test_cli_uses_the_admin_user_id_as_the_menu_scope(self):
        argv = ["configure-telegram-access.py", "--admin-user-id", "123"]
        with patch.object(setup.sys, "argv", argv), patch.object(setup.getpass, "getpass", return_value="42:fake-token"), patch("builtins.print"):
            self.assertEqual(setup.main(), 0)
        self.assertEqual(self.calls[0], ("getChat", {"chat_id": 123}))
        self.assertEqual(self.mutations()[0][1]["scope"], self.scope)
        self.assertEqual(self.mutations()[-1][1]["chat_id"], 123)

    def test_copies_inherited_commands_with_no_owner_commands(self):
        self.scoped = []
        setup.install(self.call, 123)
        method, params = self.mutations()[0]
        self.assertEqual(method, "setMyCommands")
        self.assertEqual(params, {"scope": self.scope, "commands": self.inherited + [setup.ACCESS]})

    def test_preserves_an_inherited_web_app_and_rejects_non_private_chat(self):
        self.default_menu = {"type": "web_app", "text": "App", "web_app": {"url": "https://example.test/"}}
        with self.assertRaises(setup.TelegramError):
            setup.install(self.call, 123)
        self.assertEqual(self.mutations(), [])
        setup.install(self.call, 123, replace_web_app=True)
        self.assertEqual(self.mutations()[-1], (
            "setChatMenuButton", {"chat_id": 123, "menu_button": {"type": "commands"}},
        ))
        self.calls.clear()
        self.chat = {"id": 123, "type": "supergroup"}
        with self.assertRaises(setup.TelegramError):
            setup.install(self.call, 123)
        self.assertEqual(self.calls, [("getChat", {"chat_id": 123})])
