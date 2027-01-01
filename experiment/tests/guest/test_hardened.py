"""Phase 04 & 09 hardened schema concurrency test: race two callers against hardened SQLite receiver."""
from __future__ import annotations

import concurrent.futures
import http.client
import json
import os
import socket
import tempfile
import unittest

from guests.booking.control import invoke_control
from guests.booking.receiver import run_receiver


def free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


class HardenedConcurrencyTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.db_path = os.path.join(self.tmp.name, "hardened.sqlite")

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def test_concurrent_race_produces_at_most_one_effect_and_rejects_payload_conflict(self) -> None:
        http_port = free_port()
        recv_ctl = f"tcp://127.0.0.1:{free_port()}"
        http_srv, _state, r_thread = run_receiver(
            http_host="127.0.0.1",
            http_port=http_port,
            control_endpoint=recv_ctl,
            db_path=self.db_path,
            history_id="hist-hard",
            trial_id="tr-hard",
            hardened=True,
        )
        try:
            def post_issue(req_key: str, payload: str) -> tuple[int, dict]:
                conn = http.client.HTTPConnection("127.0.0.1", http_port, timeout=5)
                try:
                    body = json.dumps({
                        "trialId": "tr-hard",
                        "requestKey": req_key,
                        "intent": "O17",
                        "payload": payload,
                    }).encode("utf-8")
                    conn.request("POST", "/issue", body=body, headers={"Content-Type": "application/json"})
                    resp = conn.getresponse()
                    return resp.status, json.loads(resp.read().decode("utf-8"))
                finally:
                    conn.close()

            # Race two callers with different retry keys on the same intent O17 & same payload B7
            with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
                f1 = pool.submit(post_issue, "k-race-1", "B7")
                f2 = pool.submit(post_issue, "k-race-2", "B7")
                r1, r2 = f1.result(), f2.result()

            self.assertEqual(r1[0], 200)
            self.assertEqual(r2[0], 200)
            self.assertEqual(r1[1]["receipt"], 1)
            self.assertEqual(r2[1]["receipt"], 1)

            # Conflicting payload on same intent must be rejected with 409 and no new row
            status_conflict, body_conflict = post_issue("k-race-3", "B9")
            self.assertEqual(status_conflict, 409)
            self.assertEqual(body_conflict["errorCode"], "PAYLOAD_CONFLICT")

            insp = invoke_control(
                recv_ctl,
                {
                    "schemaVersion": "v1",
                    "historyId": "hist-hard",
                    "trialId": "tr-hard",
                    "sequence": 1,
                    "command": "inspect",
                    "payload": {},
                },
            )
            self.assertEqual(len(insp["result"]["effectRows"]), 1)
        finally:
            invoke_control(
                recv_ctl,
                {
                    "schemaVersion": "v1",
                    "historyId": "hist-hard",
                    "trialId": "tr-hard",
                    "sequence": 999,
                    "command": "shutdown",
                    "payload": {},
                },
            )
            r_thread.join(timeout=3)
            http_srv.server_close()


if __name__ == "__main__":
    unittest.main()
