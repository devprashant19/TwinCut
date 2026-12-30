"""TwinCut Sender Guest: volatile RAM retry key + peer verification + policy execution."""
from __future__ import annotations

import argparse
import http.client
import json
import secrets
import signal
import threading
from typing import Any
from urllib.parse import urlparse

from guests.booking.protocol import (
    ALLOWED_POLICIES,
    ProtocolError,
    bind_control_socket,
    make_response,
    recv_framed_json,
    send_framed_json,
    validate_request,
)


class SenderState:
    def __init__(
        self,
        *,
        history_id: str,
        trial_id: str,
        intent: str = "O17",
        payload: str = "B7",
        expected_marker: str | None = None,
        stock_code: str | None = None,
        quantity: int | None = None,
        unit_price_gbp: str | None = None,
    ) -> None:
        self.history_id = history_id
        self.trial_id = trial_id
        self.intent = intent
        self.payload = payload
        self.stock_code = stock_code
        self.quantity = quantity
        self.unit_price_gbp = unit_price_gbp

        # Generated fresh in RAM at process startup; never seeded from env
        self.boot_marker = secrets.token_hex(8)
        self.expected_marker = expected_marker or self.boot_marker
        self._retry_key = secrets.token_hex(12)

        self.phase = "P"
        self.receipt: int | None = None
        self.gated = True
        self.peer_url: str | None = None
        self.last_sequence = -1
        self.completed_sequences: dict[int, dict[str, Any]] = {}
        self.shutdown_event = threading.Event()

    def _http_call(self, method: str, path: str, body: dict[str, Any] | None = None, timeout: float = 5.0) -> tuple[int, dict[str, Any]]:
        if not self.peer_url:
            raise ProtocolError("PEER_NOT_BOUND", "Peer receiver has not been bound")
        parsed = urlparse(self.peer_url)
        if parsed.scheme != "http" or not parsed.hostname:
            raise ProtocolError("INVALID_PEER_URL", "Peer URL must be private http://host:port")
        conn = http.client.HTTPConnection(parsed.hostname, parsed.port or 80, timeout=timeout)
        try:
            headers = {"Content-Type": "application/json"}
            raw = json.dumps(body, separators=(",", ":")).encode("utf-8") if body is not None else None
            conn.request(method, path, body=raw, headers=headers)
            resp = conn.getresponse()
            data = resp.read().decode("utf-8")
            parsed_body = json.loads(data) if data else {}
            return resp.status, parsed_body
        except (http.client.RemoteDisconnected, ConnectionResetError, BrokenPipeError, EOFError) as exc:
            raise ProtocolError("DROPPED_REPLY", f"Peer dropped connection before reply: {exc}") from exc
        except OSError as exc:
            raise ProtocolError("PEER_UNREACHABLE", f"Cannot reach peer: {exc}") from exc
        finally:
            conn.close()

    def inspect_redacted(self) -> dict[str, Any]:
        return {
            "phase": self.phase,
            "bootMarker": self.boot_marker,
            "expectedMarker": self.expected_marker,
            "markerMatches": self.boot_marker == self.expected_marker,
            "acknowledgedReceipt": self.receipt,
            "intent": self.intent,
            "payload": self.payload,
            "hasRetryKey": bool(self._retry_key),
            "peerBound": self.peer_url is not None,
            "gated": self.gated,
        }

    def handle_control(self, req: dict[str, Any]) -> dict[str, Any]:
        if req["historyId"] != self.history_id:
            return make_response(
                ok=False,
                actor="sender",
                phase=self.phase,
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
                    actor="sender",
                    phase=self.phase,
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
                return make_response(
                    ok=True,
                    actor="sender",
                    phase=self.phase,
                    observed_sequence=0,
                    result={"adopted": True, "trialId": self.trial_id},
                )
            return make_response(
                ok=False,
                actor="sender",
                phase=self.phase,
                observed_sequence=max(0, self.last_sequence),
                error_code="TRIAL_MISMATCH",
            )
        if req["trialId"] != self.trial_id:
            return make_response(
                ok=False,
                actor="sender",
                phase=self.phase,
                observed_sequence=max(0, self.last_sequence),
                error_code="TRIAL_MISMATCH",
            )

        seq = int(req["sequence"])

        if seq in self.completed_sequences and cmd != "inspect":
            return self.completed_sequences[seq]
        if seq <= self.last_sequence and cmd != "inspect":
            return make_response(
                ok=False,
                actor="sender",
                phase=self.phase,
                observed_sequence=self.last_sequence,
                error_code="STALE_SEQUENCE",
            )

        if cmd == "inspect":
            return make_response(
                ok=True,
                actor="sender",
                phase=self.phase,
                observed_sequence=max(0, seq),
                result=self.inspect_redacted(),
            )

        self.last_sequence = seq
        if cmd == "bind-peer":
            peer_url = payload.get("peerUrl")
            if not isinstance(peer_url, str) or not peer_url.startswith("http://"):
                resp = make_response(
                    ok=False,
                    actor="sender",
                    phase=self.phase,
                    observed_sequence=seq,
                    error_code="INVALID_PEER_URL",
                )
            else:
                nonce = secrets.token_hex(8)
                prev_peer = self.peer_url
                self.peer_url = peer_url
                try:
                    status, res = self._http_call(
                        "POST",
                        "/nonce",
                        {"trialId": self.trial_id, "nonce": nonce},
                    )
                    if status != 200 or res.get("nonce") != nonce:
                        self.peer_url = prev_peer
                        resp = make_response(
                            ok=False,
                            actor="sender",
                            phase=self.phase,
                            observed_sequence=seq,
                            error_code="PEER_NONCE_FAILED",
                        )
                    else:
                        self.gated = False
                        resp = make_response(
                            ok=True,
                            actor="sender",
                            phase=self.phase,
                            observed_sequence=seq,
                            result={"peerBound": True, "nonceVerified": True},
                        )
                except ProtocolError as exc:
                    self.peer_url = prev_peer
                    resp = make_response(
                        ok=False,
                        actor="sender",
                        phase=self.phase,
                        observed_sequence=seq,
                        error_code=exc.code,
                        result={"message": exc.message},
                    )

        elif cmd == "issue":
            if self.gated or not self.peer_url:
                resp = make_response(
                    ok=False,
                    actor="sender",
                    phase=self.phase,
                    observed_sequence=seq,
                    error_code="ACTION_BEFORE_BIND",
                )
            else:
                drop_reply = bool(payload.get("dropReply", False))
                req_key = str(payload.get("overrideKey") or self._retry_key)
                req_intent = str(payload.get("intent") or self.intent)
                req_payload = str(payload.get("payload") or self.payload)
                try:
                    status, res = self._http_call(
                        "POST",
                        "/issue",
                        {
                            "trialId": self.trial_id,
                            "requestKey": req_key,
                            "intent": req_intent,
                            "payload": req_payload,
                            "dropReply": drop_reply,
                            **({"stockCode": self.stock_code} if self.stock_code is not None else {}),
                            **({"quantity": self.quantity} if self.quantity is not None else {}),
                            **({"unitPriceGbp": self.unit_price_gbp} if self.unit_price_gbp is not None else {}),
                        },
                    )
                    if status == 200 and isinstance(res.get("receipt"), int):
                        self.receipt = int(res["receipt"])
                        self.phase = "A"
                        resp = make_response(
                            ok=True,
                            actor="sender",
                            phase=self.phase,
                            observed_sequence=seq,
                            result={"receipt": self.receipt, "pending": False},
                        )
                    else:
                        resp = make_response(
                            ok=False,
                            actor="sender",
                            phase=self.phase,
                            observed_sequence=seq,
                            error_code=str(res.get("errorCode", "ISSUE_FAILED")),
                            result={"status": status},
                        )
                except ProtocolError as exc:
                    if exc.code == "DROPPED_REPLY":
                        # Controlled pending outcome: receiver committed, sender still P without receipt
                        resp = make_response(
                            ok=True,
                            actor="sender",
                            phase=self.phase,
                            observed_sequence=seq,
                            error_code="DROPPED_REPLY",
                            result={"receipt": None, "pending": True},
                        )
                    else:
                        resp = make_response(
                            ok=False,
                            actor="sender",
                            phase=self.phase,
                            observed_sequence=seq,
                            error_code=exc.code,
                            result={"message": exc.message},
                        )

        elif cmd == "deliver-receipt":
            receipt = payload.get("receipt")
            if not isinstance(receipt, int) or isinstance(receipt, bool) or receipt <= 0:
                resp = make_response(
                    ok=False,
                    actor="sender",
                    phase=self.phase,
                    observed_sequence=seq,
                    error_code="INVALID_RECEIPT",
                )
            else:
                self.receipt = receipt
                self.phase = "A"
                resp = make_response(
                    ok=True,
                    actor="sender",
                    phase=self.phase,
                    observed_sequence=seq,
                    result={"receipt": self.receipt},
                )

        elif cmd == "run-policy":
            policy = payload.get("policy")
            if not isinstance(policy, str) or policy not in ALLOWED_POLICIES:
                resp = make_response(
                    ok=False,
                    actor="sender",
                    phase=self.phase,
                    observed_sequence=seq,
                    error_code="INVALID_POLICY",
                )
            elif self.gated or not self.peer_url:
                resp = make_response(
                    ok=False,
                    actor="sender",
                    phase=self.phase,
                    observed_sequence=seq,
                    error_code="ACTION_BEFORE_BIND",
                )
            else:
                resp = self._execute_policy(seq, policy, payload)

        elif cmd == "gate":
            self.gated = True
            resp = make_response(
                ok=True,
                actor="sender",
                phase=self.phase,
                observed_sequence=seq,
                result={"gated": True},
            )

        elif cmd == "shutdown":
            self.gated = True
            resp = make_response(
                ok=True,
                actor="sender",
                phase=self.phase,
                observed_sequence=seq,
                result={"shuttingDown": True},
            )
            self.shutdown_event.set()

        else:
            resp = make_response(
                ok=False,
                actor="sender",
                phase=self.phase,
                observed_sequence=seq,
                error_code="UNSUPPORTED_FOR_SENDER",
            )

        self.completed_sequences[seq] = resp
        return resp

    def _execute_policy(self, seq: int, policy: str, payload: dict[str, Any]) -> dict[str, Any]:
        if policy in ("fresh", "stable"):
            if self.phase == "A" and self.receipt is not None:
                return make_response(
                    ok=True,
                    actor="sender",
                    phase=self.phase,
                    observed_sequence=seq,
                    result={"actionAttempted": False, "refused": False, "receipt": self.receipt},
                )
            key = secrets.token_hex(12) if policy == "fresh" else self._retry_key
            try:
                status, res = self._http_call(
                    "POST",
                    "/issue",
                    {
                        "trialId": self.trial_id,
                        "requestKey": key,
                        "intent": self.intent,
                        "payload": self.payload,
                        **({"stockCode": self.stock_code} if self.stock_code is not None else {}),
                        **({"quantity": self.quantity} if self.quantity is not None else {}),
                        **({"unitPriceGbp": self.unit_price_gbp} if self.unit_price_gbp is not None else {}),
                    },
                )
                if status == 200 and isinstance(res.get("receipt"), int):
                    self.receipt = int(res["receipt"])
                    self.phase = "A"
                    return make_response(
                        ok=True,
                        actor="sender",
                        phase=self.phase,
                        observed_sequence=seq,
                        result={"actionAttempted": True, "refused": False, "receipt": self.receipt},
                    )
                return make_response(
                    ok=False,
                    actor="sender",
                    phase=self.phase,
                    observed_sequence=seq,
                    error_code=str(res.get("errorCode", "ISSUE_FAILED")),
                    result={"actionAttempted": True, "refused": True},
                )
            except ProtocolError as exc:
                return make_response(
                    ok=False,
                    actor="sender",
                    phase=self.phase,
                    observed_sequence=seq,
                    error_code=exc.code,
                )

        # Guard or Witness mode
        witness_available = bool(payload.get("witnessAvailable", True))
        witness_prior = bool(payload.get("witnessPriorCommitted", False))
        if policy == "witness" and not witness_available:
            return make_response(
                ok=False,
                actor="sender",
                phase=self.phase,
                observed_sequence=seq,
                error_code="WITNESS_UNAVAILABLE",
                result={"actionAttempted": False, "refused": False},
            )

        try:
            status, eff_state = self._http_call("GET", "/effects")
        except ProtocolError as exc:
            return make_response(
                ok=False,
                actor="sender",
                phase=self.phase,
                observed_sequence=seq,
                error_code=exc.code,
            )
        if status != 200:
            return make_response(
                ok=False,
                actor="sender",
                phase=self.phase,
                observed_sequence=seq,
                error_code="RECEIVER_INSPECT_FAILED",
            )

        rows = [r for r in eff_state.get("effectRows", []) if r.get("intent") == self.intent]
        if any(r.get("payload") != self.payload for r in rows):
            return make_response(
                ok=True,
                actor="sender",
                phase=self.phase,
                observed_sequence=seq,
                error_code="GUARD_PAYLOAD_CONFLICT",
                result={"actionAttempted": True, "refused": True, "refusalReason": "GUARD_PAYLOAD_CONFLICT"},
            )
        if len(rows) > 1:
            return make_response(
                ok=True,
                actor="sender",
                phase=self.phase,
                observed_sequence=seq,
                error_code="GUARD_DUPLICATE_DETECTED",
                result={"actionAttempted": True, "refused": True, "refusalReason": "GUARD_DUPLICATE_DETECTED"},
            )
        if len(rows) == 0:
            if self.phase == "A" or (policy == "witness" and witness_prior):
                reason = "WITNESS_EMPTY_LEDGER" if policy == "witness" and witness_prior else "CONFIRMED_MISSING_EFFECT"
                return make_response(
                    ok=True,
                    actor="sender",
                    phase=self.phase,
                    observed_sequence=seq,
                    error_code=reason,
                    result={"actionAttempted": True, "refused": True, "refusalReason": reason},
                )
            # Only pending, closed-world empty case issues once
            try:
                st, res = self._http_call(
                    "POST",
                    "/issue",
                    {
                        "trialId": self.trial_id,
                        "requestKey": self._retry_key,
                        "intent": self.intent,
                        "payload": self.payload,
                        **({"stockCode": self.stock_code} if self.stock_code is not None else {}),
                        **({"quantity": self.quantity} if self.quantity is not None else {}),
                        **({"unitPriceGbp": self.unit_price_gbp} if self.unit_price_gbp is not None else {}),
                    },
                )
                if st == 200 and isinstance(res.get("receipt"), int):
                    self.receipt = int(res["receipt"])
                    self.phase = "A"
                    return make_response(
                        ok=True,
                        actor="sender",
                        phase=self.phase,
                        observed_sequence=seq,
                        result={"actionAttempted": True, "refused": False, "receipt": self.receipt},
                    )
                return make_response(
                    ok=False,
                    actor="sender",
                    phase=self.phase,
                    observed_sequence=seq,
                    error_code=str(res.get("errorCode", "ISSUE_FAILED")),
                )
            except ProtocolError as exc:
                return make_response(
                    ok=False,
                    actor="sender",
                    phase=self.phase,
                    observed_sequence=seq,
                    error_code=exc.code,
                )

        # Exactly 1 matching row exists -> adopt receipt without inserting
        existing_receipt = int(rows[0]["receipt"])
        self.receipt = existing_receipt
        self.phase = "A"
        return make_response(
            ok=True,
            actor="sender",
            phase=self.phase,
            observed_sequence=seq,
            result={"actionAttempted": True, "refused": False, "receipt": existing_receipt, "adopted": True},
        )


def run_sender(
    *,
    control_endpoint: str,
    history_id: str,
    trial_id: str,
    intent: str = "O17",
    payload: str = "B7",
    expected_marker: str | None = None,
    stock_code: str | None = None,
    quantity: int | None = None,
    unit_price_gbp: str | None = None,
) -> tuple[SenderState, threading.Thread]:
    state = SenderState(
        history_id=history_id,
        trial_id=trial_id,
        intent=intent,
        payload=payload,
        expected_marker=expected_marker,
        stock_code=stock_code,
        quantity=quantity,
        unit_price_gbp=unit_price_gbp,
    )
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
                            actor="sender",
                            phase=state.phase,
                            observed_sequence=max(0, state.last_sequence),
                            error_code=exc.code,
                            result={"message": exc.message},
                        )
                    send_framed_json(conn, resp)
        finally:
            ctl_srv.close()

    ctl_thread = threading.Thread(target=serve_control, daemon=True)
    ctl_thread.start()
    return state, ctl_thread


def main() -> int:
    parser = argparse.ArgumentParser(description="TwinCut Sender Guest")
    parser.add_argument("--control-endpoint", default="unix:///tmp/twincut-sender.sock")
    parser.add_argument("--history-id", required=True)
    parser.add_argument("--trial-id", required=True)
    parser.add_argument("--intent", default="O17")
    parser.add_argument("--payload", default="B7")
    parser.add_argument("--expected-marker", default=None)
    parser.add_argument("--stock-code", default=None)
    parser.add_argument("--quantity", type=int, default=None)
    parser.add_argument("--unit-price-gbp", default=None)
    args = parser.parse_args()

    state, ctl_thread = run_sender(
        control_endpoint=args.control_endpoint,
        history_id=args.history_id,
        trial_id=args.trial_id,
        intent=args.intent,
        payload=args.payload,
        expected_marker=args.expected_marker,
        stock_code=args.stock_code,
        quantity=args.quantity,
        unit_price_gbp=args.unit_price_gbp,
    )

    def _stop(_sig: int, _frame: Any) -> None:
        state.shutdown_event.set()

    signal.signal(signal.SIGTERM, _stop)
    signal.signal(signal.SIGINT, _stop)
    ctl_thread.join()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
