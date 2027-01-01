"""In-guest local control helper invoked via virtax exec."""
from __future__ import annotations

import argparse
import json
import sys
import time

from guests.booking.protocol import (
    connect_control_socket,
    make_response,
    recv_framed_json,
    send_framed_json,
    validate_request,
)


def invoke_control(endpoint: str, request_obj: dict, wait_seconds: float = 5.0) -> dict:
    req = validate_request(request_obj)
    deadline = time.monotonic() + wait_seconds
    while True:
        try:
            with connect_control_socket(endpoint) as sock:
                send_framed_json(sock, req)
                return recv_framed_json(sock)
        except (FileNotFoundError, ConnectionRefusedError, OSError):
            if time.monotonic() >= deadline:
                raise
            time.sleep(0.1)


def main() -> int:
    parser = argparse.ArgumentParser(description="TwinCut in-guest control helper")
    parser.add_argument("--actor", choices=["sender", "receiver"], required=True)
    parser.add_argument("--endpoint", default=None)
    args = parser.parse_args()

    endpoint = args.endpoint or (
        "unix:///tmp/twincut-sender.sock"
        if args.actor == "sender"
        else "unix:///tmp/twincut-receiver.sock"
    )
    try:
        raw_text = sys.stdin.read()
        raw_obj = json.loads(raw_text)
        resp = invoke_control(endpoint, raw_obj)
        sys.stdout.write(json.dumps(resp, separators=(",", ":")) + "\n")
        return 0 if resp.get("ok") else 1
    except Exception as exc:
        err = make_response(
            ok=False,
            actor=args.actor,
            phase="UNKNOWN",
            observed_sequence=0,
            error_code="CONTROL_HELPER_ERROR",
            result={"message": str(exc)},
        )
        sys.stdout.write(json.dumps(err, separators=(",", ":")) + "\n")
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
