#!/usr/bin/env python3
"""Manually run an explicitly reviewed D1 migration; never log credentials or orders."""
import hashlib
import json
import os
from pathlib import Path
import re
import sqlite3
import sys
import urllib.error
import urllib.request

ROOT = Path(__file__).resolve().parent.parent
DB_ID = "7a3c2179-7ed6-485e-b450-82add22aac06"
NAME = "0014_practice_30ml.sql"
SHA256 = "4263cfb3534895bf272d627411e55b5d434e28d1e77a86f2bc7b5d5b6b9a278c"
PLAN = "practice-30ml"
EXPECTED = {
    "id": PLAN, "series": "氣味藝術序曲系列", "course": "Vol. 0｜氣味自修室",
    "variant": "Standard Work｜30ml 基本瓶器", "price": 1350,
    "capacity": 6, "unit": "位", "mode": "single", "required_slots": 1,
    "max_slots": 1, "contest": 0, "enabled": 1,
}
SOURCE = """c.series='氣味藝術序曲系列' AND c.course='Vol. 0｜氣味自修室'
AND c.variant='Mini Work｜10ml 基本瓶器'"""
FUTURE = """s.status='OPEN' AND s.capacity>s.booked AND
s.starts_at>=unixepoch()+129600 AND NOT EXISTS
(SELECT 1 FROM closed_dates d WHERE d.date=s.date)"""
SOURCE_SLOTS = f"""FROM slots s JOIN courses c ON c.id=s.course_id
WHERE {SOURCE} AND s.date>='2026-12-22'"""
TARGET = "SELECT " + ",".join(EXPECTED) + " FROM courses WHERE id='practice-30ml'"
SOURCE_COUNT = f"SELECT count(*) AS n FROM courses c WHERE {SOURCE} AND c.enabled=1"
COLLISIONS = f"""SELECT count(*) AS n {SOURCE_SLOTS}
AND EXISTS (SELECT 1 FROM slots n WHERE n.id='practice30-'||s.id
AND (n.course_id<>'practice-30ml' OR n.date<>s.date OR n.time<>s.time OR n.starts_at<>s.starts_at))"""
MISSING = f"""SELECT count(*) AS n {SOURCE_SLOTS}
AND NOT EXISTS (SELECT 1 FROM slots n WHERE n.id='practice30-'||s.id)"""
OPEN_TARGET = f"""SELECT count(*) AS n FROM slots s
WHERE s.course_id='practice-30ml' AND {FUTURE}"""
OPEN_SOURCE = f"SELECT count(*) AS n {SOURCE_SLOTS} AND {FUTURE}"

def require(condition, message):
    if not condition:
        raise RuntimeError(message)

def migration_file():
    data = (ROOT / "payment-worker" / "migrations" / NAME).read_bytes()
    require(hashlib.sha256(data).hexdigest() == SHA256, "Approved migration checksum mismatch; no write attempted.")
    return data.decode("utf-8")

def check(query):
    count = lambda sql: query(sql)[0]["n"]
    require(count(SOURCE_COUNT) == 1, "Expected exactly one enabled Mini Work catalogue row.")
    rows = query(TARGET)
    require(not rows or rows == [EXPECTED], "Existing 30ml course differs from approved catalogue; no write attempted.")
    require(count(COLLISIONS) == 0, "Existing slot ID collision; no write attempted.")
    source_open, target_open, missing = count(OPEN_SOURCE), count(OPEN_TARGET), count(MISSING)
    require(source_open > 0 or target_open > 0, "No eligible future practice slots; check calendar first.")
    print(f"Approved 30ml course exists: {bool(rows)}; source open slots: {source_open}; target open slots: {target_open}; missing slots: {missing}")
    return rows, missing

def run(query, mode, sql):
    rows, missing = check(query)
    if mode == "check":
        print("CHECK ONLY; no database writes were performed.")
        return
    if not rows or missing:
        query(sql, batch=True)
    else:
        print("Already applied; no database write required.")
    rows, missing = check(query)
    require(rows == [EXPECTED] and missing == 0, "Post-check incomplete; review outcome before retry.")
    require(query(OPEN_TARGET)[0]["n"] > 0, "Post-check: no bookable 30ml session.")
    print("Verified 30ml course NT$1,350 and available slots; existing order data was not modified by this migration.")

def api_query(account, token):
    url = f"https://api.cloudflare.com/client/v4/accounts/{account}/d1/database/{DB_ID}/query"
    def query(sql, batch=False):
        req = urllib.request.Request(url, data=json.dumps({"sql": sql}).encode(), headers={
            "Authorization": "Bearer " + token, "Content-Type": "application/json",
        }, method="POST")
        try:
            with urllib.request.urlopen(req, timeout=60) as res:
                obj = json.load(res)
        except urllib.error.HTTPError as e:
            raise RuntimeError(f"Cloudflare D1 returned HTTP {e.code}; verify account, token and D1 permissions.") from None
        except (urllib.error.URLError, TimeoutError, ValueError):
            raise RuntimeError("Cloudflare response unavailable or invalid; check run before retry.") from None
        results = obj.get("result")
        require(obj.get("success") is True and isinstance(results, list) and results and
                all(x.get("success") is True for x in results), "D1 query unsuccessful; no response body logged.")
        return [] if batch else results[0]["results"]
    return query

def self_test():
    con = sqlite3.connect(":memory:")
    con.row_factory = sqlite3.Row
    con.executescript((ROOT / "payment-worker/migrations/0001_courses.sql").read_text())
    con.execute("INSERT INTO courses VALUES('course-09','氣味藝術序曲系列','Vol. 0｜氣味自修室','Mini Work｜10ml 基本瓶器',1150,6,'位','single',1,1,0,1)")
    con.execute("INSERT INTO slots VALUES('test-open','course-09','2099-01-01','09:00–12:00',4100000000,6,2,'OPEN')")
    con.execute("INSERT INTO slots VALUES('test-closed','course-09','2099-01-02','14:00–17:00',4100100000,4,1,'CLOSED')")
    def local(sql, batch=False):
        if batch:
            con.executescript(sql)
            return []
        return [dict(r) for r in con.execute(sql)]
    sql = migration_file()
    run(local, "check", sql)
    require(not local(TARGET), "Check mode performed a write.")
    run(local, "apply", sql)
    run(local, "apply", sql)
    require(local("SELECT booked FROM slots WHERE id='test-open'") == [{"booked": 2}], "Source booking was modified.")
    require(local("SELECT booked,status FROM slots WHERE id='practice30-test-closed'") == [{"booked": 0, "status": "CLOSED"}], "Closed slot was reopened or copied booking.")
    print("Offline migration checks passed.")

def main():
    if sys.argv[1:] == ["--self-test"]:
        self_test()
        return
    require(not sys.argv[1:], "Unexpected arguments.")
    mode = os.environ.get("D1_MODE", "check")
    require(os.environ.get("GITHUB_REF") == "refs/heads/main", "Only main may access production D1.")
    require(os.environ.get("D1_MIGRATION") == NAME, "Migration is not on the approved allowlist.")
    require(mode in ("check", "apply"), "Invalid mode.")
    if mode == "apply":
        require(os.environ.get("D1_CONFIRMATION") == "APPLY " + NAME, "Explicit apply confirmation required.")
    account = os.environ.get("CLOUDFLARE_ACCOUNT_ID", "")
    token = os.environ.get("CLOUDFLARE_D1_API_TOKEN", "")
    require(re.fullmatch(r"[a-fA-F0-9]{32}", account) and token, "Missing or invalid d1-production environment secrets.")
    run(api_query(account, token), mode, migration_file())

if __name__ == "__main__":
    try:
        main()
    except RuntimeError as e:
        print("ERROR:", str(e), file=sys.stderr)
        sys.exit(1)
