#!/usr/bin/env python3
"""Install the access command in one Telegram private chat."""

import argparse
import getpass
import json
import re
import sys
import urllib.error
import urllib.request
import warnings


ACCESS = {"command": "access", "description": "Управление доступом"}
COMMANDS_BUTTON = {"type": "commands"}


class TelegramError(Exception):
    pass


def telegram_api(token):
    def call(method, **params):
        request = urllib.request.Request(
            f"https://api.telegram.org/bot{token}/{method}",
            data=json.dumps(params).encode(),
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        try:
            with urllib.request.urlopen(request, timeout=15) as response:
                result = json.load(response)
        except urllib.error.HTTPError as error:
            raise TelegramError(f"{method}: Telegram вернул HTTP {error.code}.") from None
        except (OSError, ValueError):
            raise TelegramError(f"{method}: не удалось получить ответ от Telegram.") from None
        if result.get("ok") is not True:
            raise TelegramError(f"{method}: Telegram отклонил запрос.")
        return result["result"]
    return call


def install(call, chat_id, language_code=None, replace_web_app=False):
    chat = call("getChat", chat_id=chat_id)
    if chat.get("type") != "private" or chat.get("id") != chat_id:
        raise TelegramError("ID должен совпадать с личным чатом владельца.")
    owner_scope = {"type": "chat", "chat_id": chat_id}
    target = {"scope": owner_scope}
    if language_code:
        target["language_code"] = language_code
    commands = call("getMyCommands", **target)

    menu = call("getChatMenuButton", chat_id=chat_id)
    inherited_menu = call("getChatMenuButton") if menu.get("type") == "default" else menu
    if inherited_menu.get("type") == "web_app" and not replace_web_app:
        raise TelegramError("В этой личке используется меню веб-приложения. Пункт доступа не установлен.")

    existing = commands
    if not existing:
        if language_code:
            existing = call("getMyCommands", scope=owner_scope)
        # Match Telegram's fallback order before installing a more specific list.
        for scope in ({"type": "all_private_chats"}, {"type": "default"}):
            if existing:
                break
            if language_code:
                existing = call("getMyCommands", scope=scope, language_code=language_code)
            if not existing:
                existing = call("getMyCommands", scope=scope)

    updated = [
        ACCESS if item["command"] == ACCESS["command"] else item
        for item in existing
    ]
    if all(item["command"] != ACCESS["command"] for item in updated):
        updated.append(ACCESS)
    if len(updated) > 100:
        raise TelegramError("Telegram допускает до 100 команд. Пункт доступа не установлен.")
    if commands != updated:
        call("setMyCommands", **target, commands=updated)
    if menu != COMMANDS_BUTTON:
        call("setChatMenuButton", chat_id=chat_id, menu_button=COMMANDS_BUTTON)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--admin-user-id", required=True, type=int, help="TELEGRAM_ADMIN_USER_ID")
    parser.add_argument("--language-code", help="Необязательный двухбуквенный код языка Telegram")
    parser.add_argument("--replace-web-app-menu", action="store_true", help="Заменить кнопку веб-приложения только в этой личке")
    args = parser.parse_args()
    if not 0 < args.admin_user_id < 2 ** 52:
        parser.error("--admin-user-id должен быть положительным ID пользователя")
    if args.language_code is not None and not re.fullmatch(r"[a-z]{2}", args.language_code):
        parser.error("--language-code должен состоять из двух строчных латинских букв")
    try:
        with warnings.catch_warnings():
            warnings.simplefilter("error", getpass.GetPassWarning)
            token = getpass.getpass("Токен Telegram-бота: ").strip()
        if not re.fullmatch(r"[1-9][0-9]*:[A-Za-z0-9_-]+", token):
            raise TelegramError("Некорректный формат токена.")
        install(telegram_api(token), args.admin_user_id, args.language_code, args.replace_web_app_menu)
    except getpass.GetPassWarning:
        print("Запустите скрипт из терминала с поддержкой скрытого ввода.", file=sys.stderr)
        return 1
    except (TelegramError, EOFError, KeyboardInterrupt) as error:
        print(f"Настройка не завершена. {error}", file=sys.stderr)
        return 1
    print("Команда access настроена только в указанной личке.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
