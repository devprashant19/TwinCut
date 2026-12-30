"""OCI container entrypoint dispatching TwinCut receiver or sender microVM actors."""
from __future__ import annotations

import os
import pwd
import sys
from pathlib import Path


def _drop_to_twincut_user() -> None:
    if os.geteuid() != 0:
        return
    try:
        pw = pwd.getpwnam("twincut")
    except KeyError:
        return
    for d in ("/var/lib/twincut", "/run/twincut"):
        p = Path(d)
        if p.exists():
            os.chown(p, pw.pw_uid, pw.pw_gid)
    os.setgid(pw.pw_gid)
    os.setuid(pw.pw_uid)


def main() -> int:
    actor = os.environ.get("TWINCUT_ACTOR", "sender")
    history_id = os.environ.get("TWINCUT_HISTORY_ID")
    trial_id = os.environ.get("TWINCUT_TRIAL_ID")
    if not history_id or not trial_id:
        sys.stderr.write("TWINCUT_HISTORY_ID and TWINCUT_TRIAL_ID are required\n")
        return 2

    _drop_to_twincut_user()

    if actor == "receiver":
        argv = [
            "python3",
            "-m",
            "guests.booking.receiver",
            "--http-host",
            "0.0.0.0",
            "--http-port",
            os.environ.get("TWINCUT_HTTP_PORT", "8081"),
            "--db-path",
            os.environ.get("TWINCUT_DB_PATH", "/var/lib/twincut/receiver.sqlite"),
            "--history-id",
            history_id,
            "--trial-id",
            trial_id,
        ]
        os.execvp("python3", argv)

    argv = [
        "python3",
        "-m",
        "guests.booking.sender",
        "--history-id",
        history_id,
        "--trial-id",
        trial_id,
        "--intent",
        os.environ.get("TWINCUT_INTENT", "O17"),
        "--payload",
        os.environ.get("TWINCUT_PAYLOAD", "B7"),
    ]
    if os.environ.get("TWINCUT_STOCK_CODE"):
        argv.extend(["--stock-code", os.environ["TWINCUT_STOCK_CODE"]])
    if os.environ.get("TWINCUT_QUANTITY"):
        argv.extend(["--quantity", os.environ["TWINCUT_QUANTITY"]])
    if os.environ.get("TWINCUT_UNIT_PRICE_GBP"):
        argv.extend(["--unit-price-gbp", os.environ["TWINCUT_UNIT_PRICE_GBP"]])
    os.execvp("python3", argv)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
