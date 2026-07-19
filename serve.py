"""
Локальный сервер для демо.

Делает две вещи:
  1. Раздаёт сайт из web/ — как python -m http.server, только удобнее.
  2. Проксирует запросы фронтенда к Anthropic API, чтобы ключ оставался
     на твоей машине и не попадал ни в код страницы, ни в репозиторий.

Ключ берётся из переменной окружения ANTHROPIC_API_KEY или из файла .env
в корне проекта (строка вида ANTHROPIC_API_KEY=sk-ant-...).

Запуск:  python serve.py
Затем открыть http://localhost:8000

Без ключа сайт работает точно так же, только тексты ассистента —
шаблонные. На GitHub Pages этого сервера нет, и это нормально:
фронтенд сам определяет, доступен ли ассистент.
"""

from __future__ import annotations

import json
import os
import urllib.error
import urllib.request
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parent
WEB = ROOT / "web"
PORT = int(os.environ.get("PORT", 8000))
API_URL = "https://api.anthropic.com/v1/messages"
MODEL = os.environ.get("ANTHROPIC_MODEL", "claude-sonnet-5")
MAX_TOKENS = 700
TIMEOUT = 60


def load_key() -> str | None:
    key = os.environ.get("ANTHROPIC_API_KEY")
    if key:
        return key.strip()
    env = ROOT / ".env"
    if env.exists():
        for line in env.read_text(encoding="utf-8").splitlines():
            line = line.strip()
            if line.startswith("ANTHROPIC_API_KEY"):
                _, _, value = line.partition("=")
                return value.strip().strip('"').strip("'") or None
    return None


API_KEY = load_key()


class Handler(SimpleHTTPRequestHandler):
    def _json(self, code: int, payload: dict) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):  # noqa: N802
        if self.path == "/api/status":
            return self._json(200, {"assistant": bool(API_KEY), "model": MODEL})
        return super().do_GET()

    def do_POST(self):  # noqa: N802
        if self.path != "/api/chat":
            return self._json(404, {"error": "Неизвестный адрес"})
        if not API_KEY:
            return self._json(
                503,
                {"error": "Ключ не найден. Добавьте ANTHROPIC_API_KEY в файл .env и перезапустите сервер."},
            )

        try:
            length = int(self.headers.get("Content-Length") or 0)
            payload = json.loads(self.rfile.read(length) or b"{}")
        except (ValueError, json.JSONDecodeError):
            return self._json(400, {"error": "Не удалось разобрать запрос"})

        messages = payload.get("messages") or []
        if not messages:
            return self._json(400, {"error": "Пустой запрос"})

        request_body = {
            "model": MODEL,
            "max_tokens": min(int(payload.get("max_tokens", MAX_TOKENS)), MAX_TOKENS),
            "messages": messages,
        }
        if payload.get("system"):
            request_body["system"] = payload["system"]

        req = urllib.request.Request(
            API_URL,
            data=json.dumps(request_body).encode("utf-8"),
            headers={
                "content-type": "application/json",
                "x-api-key": API_KEY,
                "anthropic-version": "2023-06-01",
            },
            method="POST",
        )

        try:
            with urllib.request.urlopen(req, timeout=TIMEOUT) as resp:
                data = json.loads(resp.read())
            text = "".join(b.get("text", "") for b in data.get("content", []) if b.get("type") == "text")
            return self._json(200, {"text": text.strip()})
        except urllib.error.HTTPError as e:
            detail = e.read().decode("utf-8", "replace")[:300]
            print(f"[api] {e.code}: {detail}")
            hint = {
                401: "Ключ не принят. Проверьте значение в .env.",
                400: "Запрос отклонён. Возможно, неверное имя модели — задайте ANTHROPIC_MODEL.",
                429: "Слишком много запросов, попробуйте через минуту.",
            }.get(e.code, f"Ошибка API ({e.code}).")
            return self._json(502, {"error": hint})
        except urllib.error.URLError as e:
            print(f"[api] сеть: {e.reason}")
            return self._json(502, {"error": "Нет связи с API. Проверьте интернет."})

    def log_message(self, fmt, *args):
        if self.path.startswith("/api/"):
            super().log_message(fmt, *args)


def main() -> None:
    print(f"Сайт:      http://localhost:{PORT}")
    print(f"Ассистент: {'включён, модель ' + MODEL if API_KEY else 'выключен (нет ключа) — тексты шаблонные'}")
    print("Остановить: Ctrl+C\n")
    server = ThreadingHTTPServer(("", PORT), partial(Handler, directory=str(WEB)))
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nСервер остановлен")


if __name__ == "__main__":
    main()
