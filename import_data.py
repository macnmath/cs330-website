"""Load the wiki articles in data.json into the wiki's SQLite database.

Put this file next to server.py and run it from that folder:

    python import_data.py              # import data.json into wiki.sqlite3
    python import_data.py --dry-run    # print the generated wikitext, save nothing

Each article becomes a wiki page. Importing again updates those pages in place,
which replaces any edits made to them in the wiki's editor. Pages that are not
in data.json (such as the Main page) are left alone.

How data.json fields become visibility rules:
  * "book_spoiled" + "chapter_spoils", or a "spoiled" list, set where a
    paragraph (or a whole article) starts showing. The wiki allows one start
    point per rule, so a "spoiled" list uses its latest milestone in reading order.
  * A paragraph with "original" (or listed in another paragraph's "alternates")
    is a spoiler-free stand-in: it stops showing where the original starts.
  * An article with "spoiler-alternate" (or named by another article's
    "spoiler-free-alternate") stops showing where that spoiler article starts.
  * <a link='article-id'>text</a> becomes [[Article title|text]].
"""

import argparse
import hashlib
import json
import re
import sqlite3
import sys
from contextlib import closing
from pathlib import Path

from server import MAX_SOURCE_LENGTH, MILESTONE_LIMITS, ROOT, VISIBILITY_LINE, validate_visibility

BOOK_ORDER = list(MILESTONE_LIMITS)
LINK = re.compile(r"""<a\s+link\s*=\s*(['"])(.*?)\1\s*>(.*?)</a>""", re.S)


class DataError(Exception):
    pass


def warn(message):
    print(f"warning: {message}", file=sys.stderr)


def spoiler_point(item, where):
    """Return where the item starts showing, as 'book:chapter', or None if always visible."""
    points = []
    if "book_spoiled" in item or "chapter_spoils" in item:
        points.append((item.get("book_spoiled"), item.get("chapter_spoils")))
    for entry in item.get("spoiled", []):
        points.append((entry.get("book"), entry.get("chapter")))

    parsed = []
    for book, chapter in points:
        value = f"{book}:{chapter}"
        try:
            validate_visibility(value, None)
        except ValueError:
            raise DataError(f"{where}: {value!r} is not a valid book and chapter") from None
        parsed.append((BOOK_ORDER.index(book), chapter, value))
    return max(parsed)[2] if parsed else None


def visibility_rule(start, stop, where):
    start = start or "always"
    if start == "always" and not stop:
        return None
    try:
        validate_visibility(start, stop)
    except ValueError:
        raise DataError(f"{where}: stop point {stop} must come after start point {start}") from None
    rule = f"<!-- visibility: {start} / {stop or 'never'} -->"
    assert VISIBILITY_LINE.fullmatch(rule)
    return rule


def convert_links(text, titles, where):
    def replace(match):
        target, label = match[2], match[3].strip()
        if target not in titles:
            warn(f"{where}: no article has id {target!r}, so {label!r} will be plain text")
            return label
        return f"[[{titles[target]}|{label}]]"

    return LINK.sub(replace, text)


def paragraph_stops(article):
    """Map each alternate paragraph's id to the start point of the paragraph it stands in for."""
    name = article["article_title"]
    paragraphs = {}
    for section in article["sections"]:
        for paragraph in section["paragraphs"]:
            if "id" in paragraph:
                if paragraph["id"] in paragraphs:
                    raise DataError(f"{name}: more than one paragraph has id {paragraph['id']}")
                paragraphs[paragraph["id"]] = paragraph

    pairs = {(paragraph["original"], pid) for pid, paragraph in paragraphs.items() if "original" in paragraph}
    pairs |= {(pid, alt) for pid, paragraph in paragraphs.items() for alt in paragraph.get("alternates", [])}

    stops = {}
    for original_id, alternate_id in pairs:
        if original_id not in paragraphs or alternate_id not in paragraphs:
            raise DataError(f"{name}: paragraphs {original_id} and {alternate_id} can't both be found")
        start = spoiler_point(paragraphs[original_id], f"{name}, paragraph {original_id}")
        if start is None:
            raise DataError(f"{name}: paragraph {original_id} is always visible, "
                            f"so its alternate {alternate_id} would never show")
        stops[alternate_id] = start
    return stops


def article_source(article, titles):
    name = article["article_title"]
    stops = paragraph_stops(article)
    lines = []
    for section in article["sections"]:
        if section.get("section_title", "_") != "_":
            lines += [f"== {section['section_title']} ==", ""]
        for paragraph in section["paragraphs"]:
            where = f"{name}, paragraph {paragraph.get('id', '(no id)')}"
            rule = visibility_rule(spoiler_point(paragraph, where), stops.get(paragraph.get("id")), where)
            text = " ".join(convert_links(paragraph["text"], titles, where).split())
            lines += ([rule] if rule else []) + [text, ""]
    source = "\n".join(lines).strip() + "\n"
    if len(source) > MAX_SOURCE_LENGTH:
        raise DataError(f"{name}: the article is longer than {MAX_SOURCE_LENGTH:,} characters")
    return source


def build_pages(articles):
    titles = {}
    for article in articles:
        title = re.sub(r"[_\s]+", " ", article["article_title"]).strip()
        if not 0 < len(title) <= 120:
            raise DataError(f"article {article.get('id')!r} needs a title of 1–120 characters")
        if article["id"] in titles:
            raise DataError(f"more than one article has id {article['id']!r}")
        titles[article["id"]] = title
    if len({title.lower() for title in titles.values()}) != len(titles):
        raise DataError("two articles have the same title")

    starts = {article["id"]: spoiler_point(article, article["article_title"]) for article in articles}
    pairs = set()
    for article in articles:
        if "spoiler-alternate" in article:
            pairs.add((article["spoiler-alternate"], article["id"]))
        if "spoiler-free-alternate" in article:
            pairs.add((article["id"], article["spoiler-free-alternate"]))
    page_stops = {}
    for spoiler_id, free_id in sorted(pairs):
        missing = [item for item in (spoiler_id, free_id) if item not in titles]
        if missing:
            raise DataError(f"alternate article {missing[0]!r} doesn't exist")
        if starts[spoiler_id] is None:
            warn(f"{titles[spoiler_id]} has no article-level spoiler point, so "
                 f"{titles[free_id]} stays visible to every reader")
        else:
            page_stops[free_id] = starts[spoiler_id]

    pages = []
    for article in articles:
        start, stop = starts[article["id"]] or "always", page_stops.get(article["id"])
        visibility_rule(start, stop, article["article_title"])  # validates the article-level range
        pages.append({"title": titles[article["id"]], "source": article_source(article, titles),
                      "start_at": start, "stop_at": stop})
    return pages


def save_pages(database, pages):
    with closing(sqlite3.connect(database)) as db, db:
        db.row_factory = sqlite3.Row
        # Same tables server.py creates, in case the server hasn't been run yet.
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
        db.execute("""
            CREATE TABLE IF NOT EXISTS page_deletions (
                title_hash BLOB PRIMARY KEY,
                revision INTEGER NOT NULL
            )
        """)
        db.execute("BEGIN IMMEDIATE")
        for page in pages:
            key = page["title"].lower()
            values = (page["title"], page["source"], page["start_at"], page["stop_at"])
            existing = db.execute("SELECT title, source, start_at, stop_at FROM pages WHERE title_key = ?",
                                  (key,)).fetchone()
            if existing and tuple(existing) == values:
                print(f"unchanged  {page['title']}")
            elif existing:
                # Bumping the revision makes any editor still open on the old text report a conflict.
                db.execute("""UPDATE pages SET title = ?, source = ?, start_at = ?, stop_at = ?,
                              revision = revision + 1 WHERE title_key = ?""", (*values, key))
                print(f"updated    {page['title']}")
            else:
                title_hash = hashlib.sha256(key.encode()).digest()
                deleted = db.execute("SELECT revision FROM page_deletions WHERE title_hash = ?",
                                     (title_hash,)).fetchone()
                db.execute("""INSERT INTO pages (title_key, title, source, start_at, stop_at, revision)
                              VALUES (?, ?, ?, ?, ?, ?)""", (key, *values, deleted[0] + 1 if deleted else 1))
                db.execute("DELETE FROM page_deletions WHERE title_hash = ?", (title_hash,))
                print(f"created    {page['title']}")


def main():
    parser = argparse.ArgumentParser(description="Load data.json into the wiki database.")
    parser.add_argument("data", nargs="?", type=Path, default=ROOT / "data.json")
    parser.add_argument("--database", type=Path, default=ROOT / "wiki.sqlite3")
    parser.add_argument("--dry-run", action="store_true", help="print the wikitext without saving it")
    args = parser.parse_args()

    try:
        articles = json.loads(args.data.read_text(encoding="utf-8"))
        if not isinstance(articles, list):
            raise DataError("data.json should contain a list of articles")
        pages = build_pages(articles)
    except (OSError, json.JSONDecodeError, KeyError, DataError) as error:
        detail = f"missing field {error}" if isinstance(error, KeyError) else error
        sys.exit(f"error: {detail}\nNothing was imported.")

    if args.dry_run:
        for page in pages:
            print(f"===== {page['title']}  (start: {page['start_at']}, stop: {page['stop_at'] or 'never'})")
            print(page["source"])
        return

    try:
        save_pages(args.database, pages)
    except sqlite3.Error as error:
        sys.exit(f"error: couldn't write to {args.database}: {error}\nNothing was imported.")
    print(f"Imported {len(pages)} articles. Reload the wiki to see them.")


if __name__ == "__main__":
    main()