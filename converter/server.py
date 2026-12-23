"""
Converter sidecar for the library app (#15): a tiny HTTP wrapper around Calibre's ebook-convert.

    POST /convert?from=docx   body: the file's bytes    ->  200 application/epub+zip (the EPUB)
    GET  /health                                         ->  200 {"ok": true}

It never sees the library's storage: each request's bytes go into a fresh temporary folder that is
removed afterwards. One conversion runs at a time (a second request gets 503 and the app waits its turn),
with a time limit and size caps on what comes in and what goes out. Errors are JSON: {"error": "..."}.
Standard library only, so the image needs nothing besides Calibre and Python.
"""

import json
import os
import re
import shutil
import signal
import subprocess
import tempfile
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

MB = 1024 * 1024
PORT = int(os.environ.get("PORT", "8080"))
TIMEOUT = int(os.environ.get("CONVERT_TIMEOUT_SECONDS", "300"))
MAX_INPUT = int(os.environ.get("CONVERT_MAX_INPUT_MB", "200")) * MB
MAX_OUTPUT = int(os.environ.get("CONVERT_MAX_OUTPUT_MB", "200")) * MB
EBOOK_CONVERT = os.environ.get("EBOOK_CONVERT", "ebook-convert")
# Input formats accepted (Calibre's input plugins for these).
FORMATS = {"docx", "odt", "rtf", "djvu", "lit", "pdb", "chm", "mobi", "azw3", "azw", "prc", "fb2"}

busy = threading.Lock()


def last_lines(text, n=3):
    """The reason Calibre gives: the message of the exception that stopped it, else its last lines."""
    lines = [l.strip() for l in text.splitlines() if l.strip()]
    for line in reversed(lines):
        m = re.match(r"^[\w.]*(Error|Exception): (.+)$", line)
        if m:
            return m.group(2)[:500]
    return " ".join(lines[-n:])[:500]


class Handler(BaseHTTPRequestHandler):
    server_version = "library-converter"

    def log_message(self, fmt, *args):
        print("%s %s" % (self.address_string(), fmt % args), flush=True)

    def reply(self, status, body, content_type="application/json"):
        if isinstance(body, dict):
            body = json.dumps(body).encode()
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if urlparse(self.path).path == "/health":
            return self.reply(200, {"ok": True, "busy": busy.locked()})
        self.reply(404, {"error": "Not found"})

    def do_POST(self):
        url = urlparse(self.path)
        if url.path != "/convert":
            return self.reply(404, {"error": "Not found"})
        fmt = (parse_qs(url.query).get("from") or [""])[0].lower()
        if fmt not in FORMATS:
            return self.reply(400, {"error": "Can't convert from %r" % fmt})
        try:
            length = int(self.headers.get("Content-Length", ""))
        except ValueError:
            return self.reply(411, {"error": "Content-Length is required"})
        if length <= 0:
            return self.reply(400, {"error": "Empty file"})
        if length > MAX_INPUT:
            return self.reply(413, {"error": "The file is bigger than the converter takes (%d MB)." % (MAX_INPUT // MB)})
        if not busy.acquire(blocking=False):
            self.close_connection = True
            return self.reply(503, {"error": "Busy with another conversion"})
        work = tempfile.mkdtemp(prefix="convert-")
        try:
            src = os.path.join(work, "book." + fmt)
            out = os.path.join(work, "book.epub")
            with open(src, "wb") as f:
                left = length
                while left > 0:
                    chunk = self.rfile.read(min(left, MB))
                    if not chunk:
                        return self.reply(400, {"error": "The upload was cut short"})
                    f.write(chunk)
                    left -= len(chunk)
            status, result = convert(src, out, work)
            if status != 200:
                return self.reply(status, {"error": result})
            self.reply(200, result, "application/epub+zip")
        finally:
            busy.release()
            shutil.rmtree(work, ignore_errors=True)


def convert(src, out, work):
    # Its own session, so a timeout kills Calibre's helper processes too.
    proc = subprocess.Popen(
        [EBOOK_CONVERT, src, out, "--no-default-epub-cover"],
        cwd=work,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        start_new_session=True,
        env={**os.environ, "HOME": work, "QT_QPA_PLATFORM": "offscreen"},
    )
    try:
        log, _ = proc.communicate(timeout=TIMEOUT)
    except subprocess.TimeoutExpired:
        os.killpg(proc.pid, signal.SIGKILL)
        proc.communicate()
        return 504, "The conversion took longer than %d s." % TIMEOUT
    text = log.decode("utf-8", "replace")
    if proc.returncode != 0 or not os.path.exists(out):
        return 422, last_lines(text) or "ebook-convert failed (%s)." % proc.returncode
    if os.path.getsize(out) > MAX_OUTPUT:
        return 413, "The converted book came out bigger than allowed (%d MB)." % (MAX_OUTPUT // MB)
    with open(out, "rb") as f:
        return 200, f.read()


if __name__ == "__main__":
    print("converter listening on %d" % PORT, flush=True)
    ThreadingHTTPServer(("0.0.0.0", PORT), Handler).serve_forever()
