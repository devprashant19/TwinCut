"""TwinCut Receiver Guest: SQLite durable ledger + bounded HTTP peer API + local control socket."""
from __future__ import annotations

import argparse
from contextlib import closing
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
import secrets
import signal
import sqlite3
import sys
import threading
from typing import Any

from guests.booking.protocol import (
    MAX_MESSAGE_BYTES,
    ProtocolError,
    bind_control_socket,
    make_response,
    recv_framed_json,
    send_framed_json,
    validate_request,
)


class ReceiverState:
    def __init__(
        self,
        *,
        db_path: str,
        history_id: str,
        trial_id: str,
        expected_marker: str | None = None,
        hardened: bool = False,
    ) -> None:
        self.db_path = db_path
        self.history_id = history_id
        self.trial_id = trial_id
        self.boot_marker = secrets.token_hex(8)
        self.expected_marker = expected_marker or self.boot_marker
        self.hardened = hardened
        self.gated = False
        self.last_sequence = -1
        self.completed_sequences: dict[int, dict[str, Any]] = {}
        self.lock = threading.Lock()
        self.shutdown_event = threading.Event()
        self._init_db()

    def _connect(self) -> sqlite3.Connection:
        conn = sqlite3.connect(self.db_path, timeout=10.0, isolation_level=None)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA journal_mode=WAL")
        conn.execute("PRAGMA synchronous=FULL")
        return conn

    def _init_db(self) -> None:
        db_dir = os.path.dirname(os.path.abspath(self.db_path))
        if db_dir:
            os.makedirs(db_dir, exist_ok=True)
        with closing(self._connect()) as conn:
            conn.execute(
                """
                CREATE TABLE IF NOT EXISTS effects (
                    receipt INTEGER PRIMARY KEY AUTOINCREMENT,
                    intent TEXT NOT NULL,
                    payload TEXT NOT NULL,
                    stock_code TEXT,
                    quantity INTEGER,
                    unit_price_gbp TEXT
                )
                """
            )
            conn.execute(
                """
                CREATE TABLE IF NOT EXISTS cache (
                    request_key TEXT PRIMARY KEY,
                    receipt INTEGER NOT NULL,
                    payload TEXT NOT NULL
                )
                """
            )
            if self.hardened:
                conn.execute(
                    """
                    CREATE UNIQUE INDEX IF NOT EXISTS idx_effects_hardened_intent
                    ON effects(intent)
                    """
                )

    def current_phase(self) -> str:
        with closing(self._connect()) as conn:
            eff_count = conn.execute("SELECT COUNT(*) FROM effects").fetchone()[0]
            cache_count = conn.execute("SELECT COUNT(*) FROM cache").fetchone()[0]
        if eff_count == 0:
            return "R0"
        return "R1" if cache_count > 0 else "R2"

    def inspect_state(self) -> dict[str, Any]:
        with closing(self._connect()) as conn:
            rows = [
                {
                    "receipt": int(r["receipt"]),
                    "intent": str(r["intent"]),
                    "payload": str(r["payload"]),
                    **({"stockCode": r["stock_code"]} if r["stock_code"] is not None else {}),
                    **({"quantity": int(r["quantity"])} if r["quantity"] is not None else {}),
                    **({"unitPriceGbp": r["unit_price_gbp"]} if r["unit_price_gbp"] is not None else {}),
                }
                for r in conn.execute(
                    "SELECT receipt, intent, payload, stock_code, quantity, unit_price_gbp FROM effects ORDER BY receipt ASC"
                ).fetchall()
            ]
            cache_count = int(conn.execute("SELECT COUNT(*) FROM cache").fetchone()[0])
        return {
            "phase": "R0" if not rows else ("R1" if cache_count > 0 else "R2"),
            "bootMarker": self.boot_marker,
            "expectedMarker": self.expected_marker,
            "markerMatches": self.boot_marker == self.expected_marker,
            "effectRows": rows,
            "cachePresent": cache_count > 0,
            "gated": self.gated,
            "hardened": self.hardened,
        }

    def issue_effect(
        self,
        *,
        request_key: str,
        intent: str,
        payload: str,
        stock_code: str | None = None,
        quantity: int | None = None,
        unit_price_gbp: str | None = None,
    ) -> tuple[int, dict[str, Any]]:
        if not request_key or not intent or not payload:
            return 400, {"errorCode": "INVALID_ISSUE_INPUT", "message": "requestKey, intent, and payload required"}
        with self.lock:
            if self.gated:
                return 409, {"errorCode": "RECEIVER_GATED", "message": "Receiver is gated"}
            with closing(self._connect()) as conn:
                conn.execute("BEGIN IMMEDIATE")
                try:
                    cached = conn.execute(
                        "SELECT receipt, payload FROM cache WHERE request_key = ?",
                        (request_key,),
                    ).fetchone()
                    if cached is not None:
                        if str(cached["payload"]) != payload:
                            conn.execute("ROLLBACK")
                            return 409, {
                                "errorCode": "PAYLOAD_CONFLICT",
                                "message": "Idempotency key reused with different payload",
                            }
                        receipt = int(cached["receipt"])
                        conn.execute("COMMIT")
                        return 200, {"receipt": receipt, "deduped": True}

                    if self.hardened:
                        existing = conn.execute(
                            "SELECT receipt, payload FROM effects WHERE intent = ?",
                            (intent,),
                        ).fetchone()
                        if existing is not None:
                            if str(existing["payload"]) != payload:
                                conn.execute("ROLLBACK")
                                return 409, {
                                    "errorCode": "PAYLOAD_CONFLICT",
                                    "message": "Existing intent has different payload",
                                }
                            receipt = int(existing["receipt"])
                            conn.execute(
                                "INSERT OR REPLACE INTO cache(request_key, receipt, payload) VALUES (?, ?, ?)",
                                (request_key, receipt, payload),
                            )
                            conn.execute("COMMIT")
                            return 200, {"receipt": receipt, "deduped": True}

                    cur = conn.execute(
                        "INSERT INTO effects(intent, payload, stock_code, quantity, unit_price_gbp) VALUES (?, ?, ?, ?, ?)",
                        (intent, payload, stock_code, quantity, unit_price_gbp),
                    )
                    receipt = int(cur.lastrowid)
                    conn.execute(
                        "INSERT INTO cache(request_key, receipt, payload) VALUES (?, ?, ?)",
                        (request_key, receipt, payload),
                    )
                    conn.execute("COMMIT")
                    return 200, {"receipt": receipt, "deduped": False}
                except sqlite3.IntegrityError:
                    conn.execute("ROLLBACK")
                    return 409, {"errorCode": "UNIQUE_INTENT_CONFLICT", "message": "Duplicate intent blocked"}
                except Exception:
                    conn.execute("ROLLBACK")
                    raise

    def evict_cache(self) -> dict[str, Any]:
        with self.lock:
            with closing(self._connect()) as conn:
                conn.execute("BEGIN IMMEDIATE")
                cur = conn.execute("DELETE FROM cache")
                eff_count = int(conn.execute("SELECT COUNT(*) FROM effects").fetchone()[0])
                conn.execute("COMMIT")
            return {"evictedEntries": cur.rowcount, "remainingEffects": eff_count}

    def handle_control(self, req: dict[str, Any]) -> dict[str, Any]:
        if req["historyId"] != self.history_id:
            return make_response(
                ok=False,
                actor="receiver",
                phase=self.current_phase(),
                observed_sequence=max(0, self.last_sequence),
                error_code="HISTORY_MISMATCH",
            )
        cmd = str(req["command"])
        payload = req["payload"]
        if cmd == "adopt-trial":
            src = payload.get("sourceTrialId")
            if self.trial_id == req["trialId"]:
                return make_response(
                    ok=True,
                    actor="receiver",
                    phase=self.current_phase(),
                    observed_sequence=max(0, self.last_sequence),
                    result={"adopted": False, "trialId": self.trial_id},
                )
            if (
                isinstance(src, str)
                and self.trial_id.startswith("src-")
                and src == self.trial_id
            ):
                self.trial_id = str(req["trialId"])
                self.last_sequence = 0
                self.completed_sequences.clear()
                if payload.get("hardened") is True:
                    self.hardened = True
                return make_response(
                    ok=True,
                    actor="receiver",
                    phase=self.current_phase(),
                    observed_sequence=0,
                    result={"adopted": True, "trialId": self.trial_id},
                )
            return make_response(
                ok=False,
                actor="receiver",
                phase=self.current_phase(),
                observed_sequence=max(0, self.last_sequence),
                error_code="TRIAL_MISMATCH",
            )
        if req["trialId"] != self.trial_id:
            return make_response(
                ok=False,
                actor="receiver",
                phase=self.current_phase(),
                observed_sequence=max(0, self.last_sequence),
                error_code="TRIAL_MISMATCH",
            )
        seq = int(req["sequence"])

        if seq in self.completed_sequences and cmd != "inspect":
            return self.completed_sequences[seq]
        if seq <= self.last_sequence and cmd != "inspect":
            return make_response(
                ok=False,
                actor="receiver",
                phase=self.current_phase(),
                observed_sequence=self.last_sequence,
                error_code="STALE_SEQUENCE",
            )

        if cmd == "inspect":
            return make_response(
                ok=True,
                actor="receiver",
                phase=self.current_phase(),
                observed_sequence=max(0, seq),
                result=self.inspect_state(),
            )

        self.last_sequence = seq
        if cmd == "evict-cache":
            res = self.evict_cache()
            resp = make_response(
                ok=True,
                actor="receiver",
                phase=self.current_phase(),
                observed_sequence=seq,
                result=res,
            )
        elif cmd == "gate":
            self.gated = True
            resp = make_response(
                ok=True,
                actor="receiver",
                phase=self.current_phase(),
                observed_sequence=seq,
                result={"gated": True},
            )
        elif cmd == "shutdown":
            self.gated = True
            resp = make_response(
                ok=True,
                actor="receiver",
                phase=self.current_phase(),
                observed_sequence=seq,
                result={"shuttingDown": True},
            )
            self.shutdown_event.set()
        else:
            resp = make_response(
                ok=False,
                actor="receiver",
                phase=self.current_phase(),
                observed_sequence=seq,
                error_code="UNSUPPORTED_FOR_RECEIVER",
            )
        self.completed_sequences[seq] = resp
        return resp


def make_http_handler(state: ReceiverState, expected_trial_id: str) -> type[BaseHTTPRequestHandler]:
    class ReceiverHttpHandler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, format: str, *args: Any) -> None:
            return

        def _send_json(self, code: int, body: dict[str, Any]) -> None:
            raw = json.dumps(body, separators=(",", ":")).encode("utf-8")
            self.send_response(code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def do_GET(self) -> None:
            if self.path == "/health":
                self._send_json(200, {"ok": True, "actor": "receiver", "phase": state.current_phase()})
                return
            if self.path == "/effects":
                self._send_json(200, state.inspect_state())
                return
            self._send_json(404, {"errorCode": "NOT_FOUND"})

        def do_POST(self) -> None:
            length_hdr = self.headers.get("Content-Length", "0")
            try:
                length = int(length_hdr)
            except ValueError:
                self._send_json(400, {"errorCode": "INVALID_CONTENT_LENGTH"})
                return
            if length <= 0 or length > MAX_MESSAGE_BYTES:
                self._send_json(413, {"errorCode": "PAYLOAD_TOO_LARGE"})
                return
            try:
                body = json.loads(self.rfile.read(length).decode("utf-8"))
            except Exception:
                self._send_json(400, {"errorCode": "INVALID_JSON"})
                return

            if not isinstance(body, dict) or body.get("trialId") != state.trial_id:
                self._send_json(403, {"errorCode": "TRIAL_MISMATCH"})
                return

            if self.path == "/nonce":
                self._send_json(
                    200,
                    {"ok": True, "nonce": body.get("nonce"), "trialId": state.trial_id},
                )
                return

            if self.path == "/issue":
                drop_reply = bool(body.get("dropReply", False))
                status, res = state.issue_effect(
                    request_key=str(body.get("requestKey", "")),
                    intent=str(body.get("intent", "")),
                    payload=str(body.get("payload", "")),
                    stock_code=body.get("stockCode"),
                    quantity=body.get("quantity"),
                    unit_price_gbp=body.get("unitPriceGbp"),
                )
                if drop_reply and status == 200:
                    # Transaction already committed in SQLite; close socket without HTTP reply!
                    try:
                        self.connection.shutdown(2)
                    except OSError:
                        pass
                    self.connection.close()
                    self.close_connection = True
                    return
                self._send_json(status, res)
                return

            self._send_json(404, {"errorCode": "NOT_FOUND"})

    return ReceiverHttpHandler


def run_receiver(
    *,
    http_host: str,
    http_port: int,
    control_endpoint: str,
    db_path: str,
    history_id: str,
    trial_id: str,
    expected_marker: str | None = None,
    hardened: bool = False,
) -> tuple[ThreadingHTTPServer, ReceiverState, threading.Thread]:
    state = ReceiverState(
        db_path=db_path,
        history_id=history_id,
        trial_id=trial_id,
        expected_marker=expected_marker,
        hardened=hardened,
    )
    http_srv = ThreadingHTTPServer((http_host, http_port), make_http_handler(state, trial_id))
    ctl_srv = bind_control_socket(control_endpoint)
    ctl_srv.settimeout(0.25)

    def serve_control() -> None:
        try:
            while not state.shutdown_event.is_set():
                try:
                    conn, _ = ctl_srv.accept()
                except TimeoutError:
                    continue
                except OSError:
                    break
                with conn:
                    try:
                        raw = recv_framed_json(conn)
                        req = validate_request(raw)
                        resp = state.handle_control(req)
                    except ProtocolError as exc:
                        resp = make_response(
                            ok=False,
                            actor="receiver",
                            phase=state.current_phase(),
                            observed_sequence=max(0, state.last_sequence),
                            error_code=exc.code,
                            result={"message": exc.message},
                        )
                    send_framed_json(conn, resp)
        finally:
            ctl_srv.close()
            http_srv.shutdown()

    ctl_thread = threading.Thread(target=serve_control, daemon=True)
    ctl_thread.start()
    http_thread = threading.Thread(target=http_srv.serve_forever, daemon=True)
    http_thread.start()
    return http_srv, state, ctl_thread


def main() -> int:
    parser = argparse.ArgumentParser(description="TwinCut Receiver Guest")
    parser.add_argument("--http-host", default="127.0.0.1")
    parser.add_argument("--http-port", type=int, default=8081)
    parser.add_argument("--control-endpoint", default="unix:///tmp/twincut-receiver.sock")
    parser.add_argument("--db-path", default="/var/lib/twincut/receiver.sqlite")
    parser.add_argument("--history-id", required=True)
    parser.add_argument("--trial-id", required=True)
    parser.add_argument("--expected-marker", default=None)
    parser.add_argument("--hardened", action="store_true")
    args = parser.parse_args()

    http_srv, state, ctl_thread = run_receiver(
        http_host=args.http_host,
        http_port=args.http_port,
        control_endpoint=args.control_endpoint,
        db_path=args.db_path,
        history_id=args.history_id,
        trial_id=args.trial_id,
        expected_marker=args.expected_marker,
        hardened=args.hardened,
    )

    def _stop(_sig: int, _frame: Any) -> None:
        state.shutdown_event.set()

    signal.signal(signal.SIGTERM, _stop)
    signal.signal(signal.SIGINT, _stop)
    ctl_thread.join()
    http_srv.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
