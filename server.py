"""Локальный сервер: принимает песни, делит их и отдаёт страницу-микшер."""
import argparse
import io
import json
import math
import os
import queue
import re
import shutil
import subprocess
import threading
import time
import traceback
import urllib.request
import uuid
import webbrowser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, quote, unquote, urlsplit

import soundfile as sf

from separate import RATE, STEMS, Cancelled, SongError, mixdown, separate

HERE = Path(__file__).resolve().parent
WEB = HERE / "docs"       # та же страница, что и на сайте
SONGS = HERE / "songs"
MAX_UPLOAD = 1024 ** 3
MAX_GAIN = 1.5
HIGH_MARK = " (высокое качество)"      # по этой приписке их отличает и backend-local.js
TITLES = {"vocals": "вокал", "drums": "ударные", "bass": "бас",
          "guitar": "гитара", "rhythm": "ритм-гитара", "lead": "главная гитара",
          "piano": "пианино", "other": "синтезатор и остальное"}
STATIC = {"/": ("index.html", "text/html"), "/app.js": ("app.js", "text/javascript"),
          "/chordpanel.js": ("chordpanel.js", "text/javascript"),
          "/chords.js": ("chords.js", "text/javascript"), "/dsp.js": ("dsp.js", "text/javascript"),
          "/backend.js": ("backend-local.js", "text/javascript"),
          "/style.css": ("style.css", "text/css")}


class Song:
    def __init__(self, sid, name, created, high=False):
        self.id, self.name, self.created = sid, name, created
        self.high = high            # делить медленной моделью
        self.status = "queued"      # queued | working | ready | error
        self.progress = 0.0
        self.started = None
        self.error = None
        self.duration = None
        self.note = None            # чем занята программа, кроме самого деления
        self.warning = None
        self.cancel = threading.Event()

    @property
    def folder(self):
        return SONGS / self.id

    def save(self, **extra):
        data = {"name": self.name, "created": self.created, "status": self.status,
                "error": self.error, "duration": self.duration, "high": self.high, **extra}
        tmp = self.folder / "song.tmp"
        tmp.write_text(json.dumps(data, ensure_ascii=False), "utf-8")
        tmp.replace(self.folder / "song.json")

    def view(self):
        eta = None
        if self.status == "working" and self.started and self.progress > 0.03:
            eta = (time.time() - self.started) * (1 - self.progress) / self.progress
        return {"id": self.id, "name": self.name, "status": self.status, "eta": eta,
                "progress": self.progress, "error": self.error, "duration": self.duration,
                "note": self.note, "warning": self.warning}


songs: dict[str, Song] = {}
lock = threading.Lock()
jobs: "queue.Queue[Song]" = queue.Queue()


def load_library():
    SONGS.mkdir(exist_ok=True)
    found = []
    for folder in SONGS.iterdir():
        try:
            data = json.loads((folder / "song.json").read_text("utf-8"))
        except (OSError, ValueError):
            continue
        song = Song(folder.name, data["name"], data["created"], data.get("high", False))
        song.status, song.error, song.duration = data["status"], data["error"], data["duration"]
        found.append(song)
    for song in sorted(found, key=lambda s: s.created):
        songs[song.id] = song
        if song.status not in ("ready", "error"):   # приложение закрыли на середине
            song.status = "queued"
            jobs.put(song)


def worker():
    while True:
        song = jobs.get()
        try:
            if song.cancel.is_set():
                raise Cancelled
            song.status, song.started = "working", None
            print(f"Делю: {song.name}", flush=True)

            def progress(value):
                song.started = song.started or time.time()
                song.progress = value

            def note(text):
                song.note = text

            result = separate(song.folder / "source", song.folder, progress, note,
                              song.cancel, song.high)
            if song.cancel.is_set():
                raise Cancelled
            song.duration = result["duration"]
            song.warning = result["warning"]
            song.save(status="ready", peaks=result["peaks"])
            song.status = "ready"
            (song.folder / "source").unlink(missing_ok=True)
            print(f"Готово: {song.name}", flush=True)
        except Cancelled:
            shutil.rmtree(song.folder, ignore_errors=True)
        except Exception as exc:
            if song.cancel.is_set():
                shutil.rmtree(song.folder, ignore_errors=True)
                continue
            if not isinstance(exc, SongError):
                traceback.print_exc()
            song.error = str(exc) if isinstance(exc, SongError) else \
                f"Не удалось разделить песню: {exc}"
            song.status = "error"
            (song.folder / "source").unlink(missing_ok=True)
            song.save()


def safe_name(name):
    return re.sub(r'[\\/:*?"<>|\x00-\x1f]', "_", name).strip(" .") or "песня"


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *_):
        pass

    # --- ответы ---
    def send(self, body, ctype, status=200, download=None):
        self.send_response(status)
        if ctype.startswith("text/"):
            ctype += "; charset=utf-8"
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        if download:
            self.send_header("Content-Disposition", f"attachment; filename*=UTF-8''{quote(download)}")
        if status >= 400:
            self.close_connection = True
            self.send_header("Connection", "close")
        self.end_headers()
        self.wfile.write(body)

    def json(self, data, status=200):
        self.send(json.dumps(data, ensure_ascii=False).encode(), "application/json", status)

    def fail(self, status, text):
        self.json({"error": text}, status)

    def allowed(self, changes=False):
        """Пускаем только свою страницу, а не чужие сайты из браузера."""
        port = self.server.server_address[1]
        ok = self.headers.get("Host") in (f"127.0.0.1:{port}", f"localhost:{port}")
        if changes:
            ok = ok and self.headers.get("X-Stem-Mixer") == "1"
        if not ok:
            self.fail(403, "Доступ запрещён")
        return ok

    def song(self, sid):
        song = songs.get(sid)
        if song is None:
            self.fail(404, "Песня не найдена")
        return song

    # --- маршруты ---
    def do_GET(self):
        if not self.allowed():
            return
        url = urlsplit(self.path)
        if url.path in STATIC:
            name, ctype = STATIC[url.path]
            return self.send((WEB / name).read_bytes(), ctype)
        if url.path == "/api/songs":
            with lock:
                items = [s.view() for s in songs.values()]
            return self.json({"app": "stem-mixer", "songs": items[::-1]})
        match = re.fullmatch(r"/api/songs/([0-9a-f]{12})(?:/(stem|mix)/(\w+)\.(flac|wav|mp3))?", url.path)
        if not match:
            return self.fail(404, "Нет такой страницы")
        song = self.song(match[1])
        if song is None:
            return
        if song.status != "ready":
            return self.fail(409, "Песня ещё не готова")
        try:
            self.serve_song(song, match[2], match[3], match[4], parse_qs(url.query))
        except FileNotFoundError:
            self.fail(410, "Файлы песни удалены. Добавьте её заново.")

    def serve_song(self, song, kind, name, ext, query):
        if kind is None:
            data = json.loads((song.folder / "song.json").read_text("utf-8"))
            return self.json({**song.view(), "peaks": data["peaks"]})
        title = safe_name(song.name)
        if kind == "stem":
            if name not in STEMS or ext == "mp3":
                return self.fail(404, "Нет такой дорожки")
            path = song.folder / f"{name}.flac"
            if ext == "flac":
                return self.send(path.read_bytes(), "audio/flac")
            data, _ = sf.read(path, dtype="int16")
            return self.send(self.wav(data), "audio/wav", download=f"{title} - {TITLES[name]}.wav")
        if ext == "flac":
            return self.fail(404, "Микс доступен в MP3 и WAV")
        try:
            names = json.loads((song.folder / "song.json").read_text("utf-8"))["peaks"]
            gains = {s: float(query.get(s, ["1"])[0]) for s in names}
        except ValueError:
            return self.fail(400, "Неверная громкость")
        if not all(math.isfinite(g) and 0 <= g <= MAX_GAIN for g in gains.values()):
            return self.fail(400, "Неверная громкость")
        body, ctype = self.wav(mixdown(song.folder, gains)), "audio/wav"
        if ext == "mp3":
            body = subprocess.run(["ffmpeg", "-v", "error", "-i", "-", "-b:a", "320k", "-f", "mp3", "-"],
                                  input=body, capture_output=True, check=True).stdout
            ctype = "audio/mpeg"
        self.send(body, ctype, download=f"{title} - микс.{ext}")

    @staticmethod
    def wav(data):
        buf = io.BytesIO()
        sf.write(buf, data, RATE, format="WAV", subtype="PCM_16")
        return buf.getvalue()

    def do_POST(self):
        if not self.allowed(changes=True):
            return
        url = urlsplit(self.path)
        if url.path != "/api/songs":
            return self.fail(404, "Нет такой страницы")
        size = int(self.headers.get("Content-Length") or 0)
        if not 0 < size <= MAX_UPLOAD:
            return self.fail(413, "Файл пустой или больше 1 ГБ")
        name = Path(unquote(self.headers.get("X-File-Name", ""))).stem or "Без названия"
        high = self.headers.get("X-Quality") == "high"
        song = Song(uuid.uuid4().hex[:12], name[:150] + (HIGH_MARK if high else ""), time.time(), high)
        song.folder.mkdir(parents=True)
        left = size
        with open(song.folder / "source", "wb") as f:
            while left:
                chunk = self.rfile.read(min(left, 1 << 20))
                if not chunk:
                    break
                f.write(chunk)
                left -= len(chunk)
        if left:
            shutil.rmtree(song.folder, ignore_errors=True)
            return self.fail(400, "Файл загрузился не полностью")
        song.save()
        with lock:
            songs[song.id] = song
        jobs.put(song)
        self.json(song.view(), 201)

    def do_DELETE(self):
        if not self.allowed(changes=True):
            return
        match = re.fullmatch(r"/api/songs/([0-9a-f]{12})", self.path)
        song = self.song(match[1]) if match else self.fail(404, "Песня не найдена")
        if song is None:
            return
        song.cancel.set()
        with lock:
            songs.pop(song.id, None)
        # Если песня сейчас делится, папку уберёт рабочий поток.
        if song.status in ("ready", "error"):
            shutil.rmtree(song.folder, ignore_errors=True)
        self.json({"ok": True})


class Server(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = False     # иначе Windows пустит две копии на один порт

    def handle_error(self, request, client_address):
        pass                        # браузер закрыл соединение раньше времени


def open_window(url):
    for root in ("ProgramFiles(x86)", "ProgramFiles"):
        edge = Path(os.environ.get(root, "")) / "Microsoft/Edge/Application/msedge.exe"
        if edge.is_file():
            subprocess.Popen([str(edge), f"--app={url}", "--window-size=1240,820"])
            return
    webbrowser.open(url)


def already_running(url):
    try:
        with urllib.request.urlopen(url + "api/songs", timeout=2) as r:
            return json.load(r).get("app") == "stem-mixer"
    except (OSError, ValueError):
        return False


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, default=8765)
    parser.add_argument("--no-window", action="store_true")
    args = parser.parse_args()
    url = f"http://127.0.0.1:{args.port}/"
    try:
        server = Server(("127.0.0.1", args.port), Handler)
    except OSError:
        if already_running(url):
            open_window(url)
            return
        raise SystemExit(f"Порт {args.port} занят другой программой. Запустите: start.bat --port 8800")
    load_library()
    threading.Thread(target=worker, daemon=True).start()
    print(f"Микшер открыт: {url}\nНе закрывайте это окно, пока пользуетесь программой.", flush=True)
    if not args.no_window:
        open_window(url)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
