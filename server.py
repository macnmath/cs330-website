"""Serve the wiki and persist its pages in a local SQLite database."""

import argparse
import hashlib
import hmac
import json
import re
import secrets
import sqlite3
import time
from contextlib import closing
from http import HTTPStatus
from http.cookies import CookieError, SimpleCookie
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit

ROOT = Path(__file__).resolve().parent
ASSETS = {
    "/": ("index.html", "text/html; charset=utf-8"),
    "/index.html": ("index.html", "text/html; charset=utf-8"),
    "/wiki.css": ("wiki.css", "text/css; charset=utf-8"),
    "/wiki.js": ("wiki.js", "text/javascript; charset=utf-8"),
}
MAX_REQUEST_BYTES = 1_000_000
MAX_SOURCE_LENGTH = 100_000
SESSION_COOKIE = "middle_earth_session"
SESSION_AGE = 30 * 24 * 60 * 60
CHAPTER_LIMITS = (19, 22, 21, 19)
MILESTONE_LIMITS = dict(zip(("hobbit", "fellowship", "two-towers", "return-of-the-king"), CHAPTER_LIMITS))
VISIBILITY_LINE = re.compile(r"\s*<!--\s*visibility:\s*(\S+)\s*/\s*(\S+)\s*-->\s*")
ACCOUNT_ACTIONS = {"/api/register", "/api/login", "/api/logout", "/api/progress", "/api/editor", "/api/delete-account"}


def password_hash(password, salt):
    return hashlib.pbkdf2_hmac("sha256", password.encode(), salt, 600_000)


def public_account(account):
    if account is None:
        return None
    return {
        "username": account["username"],
        "editor": bool(account["editor"]),
        "answers": json.loads(account["progress"]),
        "revision": account["progress_revision"],
    }


def quiz_answers(value):
    if not isinstance(value, list) or len(value) > len(CHAPTER_LIMITS):
        raise ValueError
    answers = []
    for index, answer in enumerate(value):
        if not isinstance(answer, dict) or answer.get("status") not in ("None", "Started", "Finished"):
            raise ValueError
        if index and answers[-1].get("more") != "Yes":
            raise ValueError
        chapter = answer.get("chapter", 0)
        more = answer.get("more")
        if type(chapter) is not int or not 0 <= chapter <= CHAPTER_LIMITS[index]:
            raise ValueError
        if more not in (None, "Yes", "No") or (more and index == len(CHAPTER_LIMITS) - 1):
            raise ValueError
        item = {"status": answer["status"], "chapter": chapter}
        if more:
            item["more"] = more
        answers.append(item)
    return answers


def validate_visibility(start, stop):
    def milestone(value):
        match = re.fullmatch(r"([a-z-]+):([1-9][0-9]?)", value) if isinstance(value, str) else None
        if not match or int(match[2]) > MILESTONE_LIMITS.get(match[1], 0):
            raise ValueError
        return match[1], int(match[2])

    first = None if start == "always" else milestone(start)
    last = None if stop is None else milestone(stop)
    if first and last and first[0] == last[0] and first[1] >= last[1]:
        raise ValueError


def page_identity(payload):
    title = payload.get("title")
    revision = payload.get("revision")
    if not isinstance(title, str) or type(revision) is not int or not 0 <= revision < 2**63 - 1:
        raise ValueError
    title = re.sub(r"[_\s]+", " ", title).strip()
    if not 0 < len(title) <= 120:
        raise ValueError
    title.encode()
    return title, revision


class WikiServer(ThreadingHTTPServer):
    def __init__(self, address, database):
        self.database = database
        with closing(self.connect()) as db, db:
            db.execute("""
                CREATE TABLE IF NOT EXISTS pages (
                    title_key TEXT PRIMARY KEY,
                    title TEXT NOT NULL,
                    source TEXT NOT NULL,
                    revision INTEGER NOT NULL,
                    start_at TEXT NOT NULL DEFAULT 'always',
                    stop_at TEXT
                )
            """)
            db.execute("BEGIN IMMEDIATE")
            columns = {row["name"] for row in db.execute("PRAGMA table_info(pages)")}
            if "start_at" not in columns:
                db.execute("ALTER TABLE pages ADD COLUMN start_at TEXT NOT NULL DEFAULT 'always'")
            if "stop_at" not in columns:
                db.execute("ALTER TABLE pages ADD COLUMN stop_at TEXT")
            db.execute("""
                CREATE TABLE IF NOT EXISTS page_deletions (
                    title_hash BLOB PRIMARY KEY,
                    revision INTEGER NOT NULL
                )
            """)
            db.execute("""
                CREATE TABLE IF NOT EXISTS accounts (
                    username_key TEXT PRIMARY KEY,
                    username TEXT NOT NULL,
                    salt BLOB NOT NULL,
                    password_hash BLOB NOT NULL,
                    editor INTEGER NOT NULL DEFAULT 0,
                    progress TEXT NOT NULL DEFAULT '[]',
                    progress_revision INTEGER NOT NULL DEFAULT 0
                )
            """)
            account_columns = {row["name"] for row in db.execute("PRAGMA table_info(accounts)")}
            if "editor" not in account_columns:
                db.execute("ALTER TABLE accounts ADD COLUMN editor INTEGER NOT NULL DEFAULT 0")
            db.execute("""
                CREATE TABLE IF NOT EXISTS sessions (
                    token_hash BLOB PRIMARY KEY,
                    username_key TEXT NOT NULL REFERENCES accounts(username_key),
                    expires INTEGER NOT NULL
                )
            """)
        super().__init__(address, WikiHandler)

    def connect(self):
        db = sqlite3.connect(self.database)
        db.row_factory = sqlite3.Row
        return db


class WikiHandler(BaseHTTPRequestHandler):
    def respond(self, status, body, content_type, cookie=None):
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        if cookie is not None:
            value, max_age = cookie
            self.send_header("Set-Cookie", f"{SESSION_COOKIE}={value}; Path=/; Max-Age={max_age}; HttpOnly; SameSite=Strict")
        self.end_headers()
        self.wfile.write(body)

    def json_response(self, status, data, cookie=None):
        self.respond(status, json.dumps(data).encode(), "application/json; charset=utf-8", cookie)

    def error_response(self, status, message):
        self.json_response(status, {"error": message})

    def session_hash(self):
        try:
            cookie = SimpleCookie(self.headers.get("Cookie", ""))
            token = cookie[SESSION_COOKIE].value
            if re.fullmatch(r"[A-Za-z0-9_-]{43}", token):
                return hashlib.sha256(token.encode()).digest()
        except (CookieError, KeyError):
            pass
        return None

    def current_account(self, db):
        return db.execute("""
            SELECT accounts.* FROM accounts JOIN sessions USING (username_key)
            WHERE sessions.token_hash = ? AND sessions.expires > ?
        """, (self.session_hash(), int(time.time()))).fetchone()

    def require_editor(self, db):
        account = self.current_account(db)
        if account and account["editor"]:
            return True
        self.error_response(HTTPStatus.FORBIDDEN, "Turn on Editor in your account to change pages.")
        return False

    def read_json(self):
        size = int(self.headers.get("Content-Length", "0"))
        if not 0 < size <= MAX_REQUEST_BYTES:
            raise ValueError
        payload = json.loads(self.rfile.read(size))
        if not isinstance(payload, dict):
            raise ValueError
        return payload

    def check_host(self):
        port = self.server.server_port
        allowed = {f"{host}:{port}" for host in ("127.0.0.1", "localhost")}
        if port == 80:
            allowed.update(("localhost", "127.0.0.1"))
        if self.headers.get("Host", "").lower() in allowed:
            return True
        self.json_response(HTTPStatus.FORBIDDEN, {"error": "Open the wiki on its local address."})
        return False

    def do_GET(self):
        if not self.check_host():
            return
        path = urlsplit(self.path).path
        if path == "/api/pages":
            try:
                with closing(self.server.connect()) as db:
                    pages = [dict(row) for row in db.execute("SELECT title, source, revision, start_at, stop_at FROM pages")]
                self.json_response(HTTPStatus.OK, pages)
            except sqlite3.Error:
                self.json_response(HTTPStatus.SERVICE_UNAVAILABLE, {"error": "The wiki database is unavailable."})
        elif path == "/api/account":
            try:
                with closing(self.server.connect()) as db:
                    account = public_account(self.current_account(db))
                self.json_response(HTTPStatus.OK, account)
            except sqlite3.Error:
                self.error_response(HTTPStatus.SERVICE_UNAVAILABLE, "Accounts are temporarily unavailable.")
        elif path in ASSETS:
            name, content_type = ASSETS[path]
            self.respond(HTTPStatus.OK, (ROOT / name).read_bytes(), content_type)
        else:
            self.send_error(HTTPStatus.NOT_FOUND)

    def do_POST(self):
        if not self.check_host():
            return
        path = urlsplit(self.path).path
        if path not in ("/api/pages", "/api/delete-page") and path not in ACCOUNT_ACTIONS:
            self.send_error(HTTPStatus.NOT_FOUND)
            return
        if self.headers.get_content_type() != "application/json":
            self.error_response(HTTPStatus.UNSUPPORTED_MEDIA_TYPE, "Send requests as JSON.")
            return
        origin = self.headers.get("Origin")
        if origin is not None and origin != f"http://{self.headers['Host'].lower()}":
            self.error_response(HTTPStatus.FORBIDDEN, "Use the wiki’s own address to send requests.")
            return
        if path in ACCOUNT_ACTIONS:
            self.handle_account_action(path)
            return
        if path == "/api/delete-page":
            self.delete_page()
            return
        try:
            payload = self.read_json()
            title, revision = page_identity(payload)
            source = payload.get("source")
            if not isinstance(source, str) or len(source) > MAX_SOURCE_LENGTH:
                raise ValueError
            source.encode()
        except ValueError:
            self.json_response(HTTPStatus.BAD_REQUEST, {"error": "Enter a valid title and up to 100,000 characters of wikitext."})
            return

        updates_visibility = "start_at" in payload or "stop_at" in payload
        start = payload.get("start_at", "always")
        stop = payload.get("stop_at")
        try:
            validate_visibility(start, stop)
            for line in source.splitlines():
                if re.match(r"\s*<!--\s*visibility:", line):
                    rule = VISIBILITY_LINE.fullmatch(line)
                    if not rule:
                        raise ValueError
                    validate_visibility(rule[1], None if rule[2] == "never" else rule[2])
        except ValueError:
            self.error_response(HTTPStatus.BAD_REQUEST, "Set a valid start point and an optional later stop point for each visibility rule.")
            return

        title_key = title.lower()
        try:
            with closing(self.server.connect()) as db, db:
                db.execute("BEGIN IMMEDIATE")
                if not self.require_editor(db):
                    return
                if revision == 0:
                    title_hash = hashlib.sha256(title_key.encode()).digest()
                    deleted = db.execute("SELECT revision FROM page_deletions WHERE title_hash = ?", (title_hash,)).fetchone()
                    next_revision = deleted["revision"] + 1 if deleted else 1
                    result = db.execute(
                        "INSERT OR IGNORE INTO pages (title_key, title, source, revision, start_at, stop_at) VALUES (?, ?, ?, ?, ?, ?)",
                        (title_key, title, source, next_revision, start, stop),
                    )
                    if result.rowcount and deleted:
                        db.execute("DELETE FROM page_deletions WHERE title_hash = ?", (title_hash,))
                else:
                    result = db.execute(
                        """UPDATE pages SET source = ?, revision = revision + 1,
                        start_at = CASE WHEN ? THEN ? ELSE start_at END,
                        stop_at = CASE WHEN ? THEN ? ELSE stop_at END
                        WHERE title_key = ? AND revision = ?""",
                        (source, updates_visibility, start, updates_visibility, stop, title_key, revision),
                    )
                if not result.rowcount:
                    self.json_response(HTTPStatus.CONFLICT, {"error": "This page already exists or a newer edit was saved."})
                    return
                page = db.execute("SELECT title, source, revision, start_at, stop_at FROM pages WHERE title_key = ?", (title_key,)).fetchone()
        except sqlite3.Error:
            self.json_response(HTTPStatus.SERVICE_UNAVAILABLE, {"error": "The wiki database is unavailable."})
            return

        self.json_response(HTTPStatus.CREATED if revision == 0 else HTTPStatus.OK, dict(page))

    def delete_page(self):
        try:
            title, revision = page_identity(self.read_json())
            if not revision:
                raise ValueError
        except ValueError:
            self.error_response(HTTPStatus.BAD_REQUEST, "Choose a saved article to delete.")
            return

        title_key = title.lower()
        try:
            with closing(self.server.connect()) as db, db:
                db.execute("BEGIN IMMEDIATE")
                if not self.require_editor(db):
                    return
                if title_key == "main page":
                    self.error_response(HTTPStatus.FORBIDDEN, "The Main page is permanent and can be edited.")
                    return
                deleted = db.execute("DELETE FROM pages WHERE title_key = ? AND revision = ?", (title_key, revision))
                if not deleted.rowcount:
                    self.error_response(HTTPStatus.CONFLICT, "This article changed or was already deleted. Reload it before trying again.")
                    return
                # Keep stale editors from changing a future article with the same title.
                title_hash = hashlib.sha256(title_key.encode()).digest()
                db.execute("INSERT INTO page_deletions (title_hash, revision) VALUES (?, ?)", (title_hash, revision))
        except sqlite3.Error:
            self.error_response(HTTPStatus.SERVICE_UNAVAILABLE, "The wiki database is unavailable.")
            return
        self.json_response(HTTPStatus.OK, None)

    def handle_account_action(self, path):
        try:
            payload = self.read_json()
            if path in ("/api/login", "/api/register"):
                self.sign_in(payload, registering=path == "/api/register")
            elif path == "/api/logout":
                with closing(self.server.connect()) as db, db:
                    db.execute("DELETE FROM sessions WHERE token_hash = ?", (self.session_hash(),))
                self.json_response(HTTPStatus.OK, None, cookie=("", 0))
            elif path == "/api/editor":
                self.set_editor(payload)
            elif path == "/api/delete-account":
                self.delete_account(payload)
            else:
                self.save_progress(payload)
        except ValueError:
            self.error_response(HTTPStatus.BAD_REQUEST, "The account request contains invalid data.")
        except sqlite3.Error:
            self.error_response(HTTPStatus.SERVICE_UNAVAILABLE, "Accounts are temporarily unavailable.")

    def sign_in(self, payload, registering):
        username = payload.get("username")
        password = payload.get("password")
        if not isinstance(username, str) or not isinstance(password, str):
            raise ValueError
        username = username.strip()
        valid_name = re.fullmatch(r"[A-Za-z0-9_-]{3,32}", username)
        if registering and (not valid_name or not 8 <= len(password) <= 256):
            self.error_response(HTTPStatus.BAD_REQUEST,
                "Use a username of 3–32 letters, numbers, underscores or hyphens and a password of 8–256 characters.")
            return
        if not valid_name or not 8 <= len(password) <= 256:
            self.error_response(HTTPStatus.UNAUTHORIZED, "The username or password is incorrect.")
            return

        key = username.lower()
        with closing(self.server.connect()) as db, db:
            db.execute("BEGIN IMMEDIATE")
            if registering:
                salt = secrets.token_bytes(16)
                created = db.execute("INSERT OR IGNORE INTO accounts (username_key, username, salt, password_hash) VALUES (?, ?, ?, ?)",
                    (key, username, salt, password_hash(password, salt)))
                if not created.rowcount:
                    self.error_response(HTTPStatus.CONFLICT, "That username is already taken.")
                    return

            account = db.execute("SELECT * FROM accounts WHERE username_key = ?", (key,)).fetchone()
            if not registering:
                salt = account["salt"] if account else bytes(16)
                check = password_hash(password, salt)
                if not account or not hmac.compare_digest(check, account["password_hash"]):
                    self.error_response(HTTPStatus.UNAUTHORIZED, "The username or password is incorrect.")
                    return

            token = secrets.token_urlsafe(32)
            now = int(time.time())
            db.execute("DELETE FROM sessions WHERE expires <= ? OR token_hash = ?", (now, self.session_hash()))
            db.execute("INSERT INTO sessions VALUES (?, ?, ?)", (hashlib.sha256(token.encode()).digest(), key, now + SESSION_AGE))
        self.json_response(HTTPStatus.CREATED if registering else HTTPStatus.OK, public_account(account), cookie=(token, SESSION_AGE))

    def delete_account(self, payload):
        password = payload.get("password")
        if not isinstance(password, str) or not 1 <= len(password) <= 256:
            raise ValueError
        with closing(self.server.connect()) as db, db:
            db.execute("BEGIN IMMEDIATE")
            account = self.current_account(db)
            if not account or payload.get("username") != account["username"]:
                self.error_response(HTTPStatus.UNAUTHORIZED, "Log in again to delete your account.")
                return
            if not hmac.compare_digest(password_hash(password, account["salt"]), account["password_hash"]):
                self.error_response(HTTPStatus.UNAUTHORIZED, "The password is incorrect.")
                return
            db.execute("DELETE FROM sessions WHERE username_key = ?", (account["username_key"],))
            db.execute("DELETE FROM accounts WHERE username_key = ?", (account["username_key"],))
        self.json_response(HTTPStatus.OK, None, cookie=("", 0))

    def set_editor(self, payload):
        enabled = payload.get("editor")
        if type(enabled) is not bool:
            raise ValueError
        with closing(self.server.connect()) as db, db:
            db.execute("BEGIN IMMEDIATE")
            account = self.current_account(db)
            if not account or payload.get("username") != account["username"]:
                self.error_response(HTTPStatus.UNAUTHORIZED, "Log in again to change editor mode.")
                return
            db.execute("UPDATE accounts SET editor = ? WHERE username_key = ?", (enabled, account["username_key"]))
        self.json_response(HTTPStatus.OK, {"editor": enabled})

    def save_progress(self, payload):
        answers = quiz_answers(payload.get("answers"))
        revision = payload.get("revision")
        if type(revision) is not int or not 0 <= revision < 2**63 - 1:
            raise ValueError
        with closing(self.server.connect()) as db, db:
            account = self.current_account(db)
            if not account or payload.get("username") != account["username"]:
                self.error_response(HTTPStatus.UNAUTHORIZED, "Log in again to save progress to your account.")
                return
            saved = db.execute("""
                UPDATE accounts SET progress = ?, progress_revision = progress_revision + 1
                WHERE username_key = ? AND progress_revision = ?
                  AND EXISTS (SELECT 1 FROM sessions WHERE token_hash = ? AND expires > ?)
            """, (json.dumps(answers), account["username_key"], revision, self.session_hash(), int(time.time())))
        if not saved.rowcount:
            self.error_response(HTTPStatus.CONFLICT, "Progress changed in another tab. Reload the page to see the latest answers.")
            return
        self.json_response(HTTPStatus.OK, {"username": account["username"], "answers": answers, "revision": revision + 1})


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=int, default=8000)
    parser.add_argument("--database", type=Path, default=ROOT / "wiki.sqlite3")
    args = parser.parse_args()

    with WikiServer(("127.0.0.1", args.port), args.database) as server:
        print(f"Wiki preview at http://127.0.0.1:{server.server_port}/", flush=True)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass


if __name__ == "__main__":
    main()
