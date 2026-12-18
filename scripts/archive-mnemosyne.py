#!/usr/bin/env python3
"""Read-only Mnemosyne 3.15 archive for operator review, never prompt injection.

After stopping agent writes and before retiring the sidecar:
  docker exec -i sushii_agent_mnemosyne python - /data /data/legacy-archive < scripts/archive-mnemosyne.py

Use an encrypted destination outside any active memory/wiki root. The source SQLite
files remain the rollback copy. Each snapshot has one Markdown document per bank.
All regular application tables are included, even superseded facts and embeddings.
SQLite internals and derived full-text indexes are excluded.
"""
import base64
import hashlib
import json
import os
import shutil
import sqlite3
import sys
import tempfile
from collections import Counter
from contextlib import closing
from pathlib import Path


def require(condition):
    if not condition:
        raise ValueError("archive validation failed")


def encode(value):
    return json.dumps(value, sort_keys=True, ensure_ascii=False, allow_nan=False,
                      default=lambda blob: {"$blob64": base64.b64encode(blob).decode("ascii")})


def databases(root, destination):
    def fail(exc):
        raise exc

    result = []
    for parent, dirs, files in os.walk(root, onerror=fail):
        parent = Path(parent)
        dirs[:] = [d for d in dirs if parent / d != destination]
        require(not any((parent / d).is_symlink() for d in dirs))
        for name in files:
            path = parent / name
            if path.suffix.lower() in (".db", ".sqlite", ".sqlite3"):
                require(path.is_file() and not path.is_symlink())
                result.append(path)
    require(result)
    return sorted(result)


def document(root, path):
    # Indented JSON inside Markdown keeps quotes, links and code fences inert.
    bank = path.relative_to(root).as_posix()
    lines = ["# Archived Mnemosyne bank", "", "    " + encode({"database": bank}), ""]
    counts = {}
    with closing(sqlite3.connect(path.as_uri() + "?mode=ro", uri=True)) as db:
        db.execute("PRAGMA query_only=ON")
        db.execute("PRAGMA trusted_schema=OFF")
        db.execute("BEGIN")
        tables = sorted(name for schema, name, kind, *_ in db.execute("PRAGMA table_list")
                        if schema == "main" and kind == "table" and not name.startswith("sqlite_"))
        require("memories" in tables)
        for table in tables:
            quoted = '"' + table.replace('"', '""') + '"'
            count = db.execute("SELECT count(*) FROM " + quoted).fetchone()[0]
            counts[table] = count
            if not count:
                continue
            cursor = db.execute("SELECT * FROM " + quoted)
            columns = [c[0] for c in cursor.description]
            rows = sorted(encode(dict(zip(columns, row, strict=True))) for row in cursor)
            require(len(rows) == count)
            lines.extend(["## " + encode(table), ""])
            lines.extend("    " + row for row in rows)
            lines.append("")
    return "\n".join(lines).encode(), counts


def verify(directory, manifest):
    require(not directory.is_symlink() and directory.is_dir() and directory.stat().st_mode & 0o077 == 0)
    require({p.name for p in directory.iterdir()} == set(manifest) | {"manifest.json"})
    for path in directory.iterdir():
        require(not path.is_symlink() and path.is_file() and path.stat().st_mode & 0o077 == 0)
        data = path.read_bytes()
        if path.name == "manifest.json":
            require(data == encode(manifest).encode())
            continue
        expected = manifest[path.name]
        require(hashlib.sha256(data).hexdigest() == expected["sha256"])
        # Recount decoded records independently from the original SQL counts.
        decoded = Counter()
        table = None
        for line in data.decode().split("\n"):
            if line.startswith("## "):
                table = json.loads(line[3:])
            elif line.startswith("    ") and table is not None:
                require(isinstance(json.loads(line), dict))
                decoded[table] += 1
        require(decoded == Counter(expected["counts"]))


def archive(root, destination):
    os.umask(0o077)
    require(root == root.resolve(strict=True) and root.is_dir())
    require(destination == destination.resolve() and destination != root)
    require(destination not in root.parents)
    destination.mkdir(mode=0o700, exist_ok=True)
    require(destination.is_dir() and destination.stat().st_mode & 0o077 == 0)
    sources = databases(root, destination)
    stage = Path(tempfile.mkdtemp(dir=destination))
    try:
        manifest = {}
        counts = Counter()
        for path in sources:
            data, totals = document(root, path)
            name = hashlib.sha256(path.relative_to(root).as_posix().encode()).hexdigest() + ".md"
            with (stage / name).open("xb") as out:
                out.write(data)
            manifest[name] = {"sha256": hashlib.sha256(data).hexdigest(), "counts": totals}
            counts.update(totals)
        payload = encode(manifest).encode()
        (stage / "manifest.json").write_bytes(payload)
        verify(stage, manifest)
        digest = hashlib.sha256(payload).hexdigest()
        final = destination / digest
        if not final.exists():
            require(not final.is_symlink())
            stage.rename(final)
        verify(final, manifest)
        print(encode({"banks": len(manifest), "memories": counts["memories"],
                      "rows": sum(counts.values()), "sha256": digest, "verified": True}))
    finally:
        if stage.exists():
            shutil.rmtree(stage)


if __name__ == "__main__":
    try:
        source, target = sys.argv[1:]
        archive(Path(source).absolute(), Path(target).absolute())
    except Exception as error:
        # Paths, SQL exceptions and decoding errors can contain private data.
        sys.exit("Archive failed (" + type(error).__name__ + "). No source data changed.")
