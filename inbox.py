#!/usr/bin/env python3
"""Compact JSON output from your read-only inbox. Uses Python 3's standard library."""
import argparse
import getpass
import http.client
import json
import re
import warnings
from pathlib import Path


def reader_host():
    try:
        host = Path(__file__).with_name(".reader-host").read_text().strip()
    except OSError:
        raise SystemExit("Set the Worker hostname in .reader-host first.") from None
    if not re.fullmatch(r"[a-z0-9][a-z0-9-]{0,62}\.[a-z0-9][a-z0-9-]{0,62}\.workers\.dev", host):
        raise SystemExit("Expected a workers.dev hostname without scheme, port or path.")
    return host


def request(host, data, key):
    if not re.fullmatch(r"[!-~]{32,128}", key):
        raise SystemExit("Check the reader key format.")
    conn = http.client.HTTPSConnection(host, timeout=25)
    try:
        conn.request("POST", "/", json.dumps(data).encode(), {
            "Content-Type": "application/json", "Authorization": "Bearer " + key
        })
        res = conn.getresponse()
        if res.status != 200:
            raise SystemExit(f"Reader HTTP {res.status}. Check the query (400), key (401) or mailbox (502).")
        if res.getheader("Content-Type", "").split(";")[0] != "application/json":
            raise SystemExit("Unexpected response format.")
        return json.loads(res.read(256 * 1024))
    except (OSError, http.client.HTTPException, ValueError):
        raise SystemExit("Could not read a valid reply from the inbox reader.") from None
    finally:
        conn.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(required=True, dest="op")
    search = sub.add_parser("find", help="return newest matching headers")
    search.add_argument("q", help='e.g. (from:aws.com OR subject:bill) NOT is:read')
    search.add_argument("-n", "--limit", type=int, choices=range(9), default=5, help="0 for count only")
    for name in ("preview", "read"):
        command = sub.add_parser(name)
        command.add_argument("validity")
        command.add_argument("uid")
    data = vars(parser.parse_args())
    host = reader_host()
    with warnings.catch_warnings():
        warnings.simplefilter("error", getpass.GetPassWarning)
        try:
            key = getpass.getpass(f"Reader key for {host} (hidden): ")
        except (getpass.GetPassWarning, EOFError):
            raise SystemExit("Use an interactive terminal with hidden input.") from None
    print(json.dumps(request(host, data, key), separators=(",", ":"), ensure_ascii=True))


if __name__ == "__main__":
    main()
