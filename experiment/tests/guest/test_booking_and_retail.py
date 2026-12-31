"""Phase 04 guest integration tests: real SQLite receiver + HTTP peer + local control sockets."""
from __future__ import annotations

import os
import socket
import tempfile
import unittest

from guests.booking.control import invoke_control
from guests.booking.receiver import run_receiver
from guests.booking.sender import run_sender


def free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


class GuestWorkloadTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.db_path = os.path.join(self.tmp.name, "receiver.sqlite")

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def _start_pair(
        self,
        *,
        history_id: str = "hist-1",
        trial_id: str = "tr-1",
        intent: str = "O17",
        payload: str = "B7",
        hardened: bool = False,
        stock_code: str | None = None,
        quantity: int | None = None,
        unit_price_gbp: str | None = None,
    ):
        http_port = free_port()
        recv_ctl = f"tcp://127.0.0.1:{free_port()}"
        send_ctl = f"tcp://127.0.0.1:{free_port()}"
        http_srv, r_state, r_thread = run_receiver(
            http_host="127.0.0.1",
            http_port=http_port,
            control_endpoint=recv_ctl,
            db_path=self.db_path,
            history_id=history_id,
            trial_id=trial_id,
            hardened=hardened,
        )
        s_state, s_thread = run_sender(
            control_endpoint=send_ctl,
            history_id=history_id,
            trial_id=trial_id,
            intent=intent,
            payload=payload,
            stock_code=stock_code,
            quantity=quantity,
            unit_price_gbp=unit_price_gbp,
        )
        return {
            "peer_url": f"http://127.0.0.1:{http_port}",
            "recv_ctl": recv_ctl,
            "send_ctl": send_ctl,
            "http_srv": http_srv,
            "r_state": r_state,
            "r_thread": r_thread,
            "s_state": s_state,
            "s_thread": s_thread,
            "history_id": history_id,
            "trial_id": trial_id,
        }

    def _stop_pair(self, p: dict) -> None:
        invoke_control(
            p["send_ctl"],
            {
                "schemaVersion": "v1",
                "historyId": p["history_id"],
                "trialId": p["trial_id"],
                "sequence": 999,
                "command": "shutdown",
                "payload": {},
            },
        )
        invoke_control(
            p["recv_ctl"],
            {
                "schemaVersion": "v1",
                "historyId": p["history_id"],
                "trialId": p["trial_id"],
                "sequence": 999,
                "command": "shutdown",
                "payload": {},
            },
        )
        p["s_thread"].join(timeout=3)
        p["r_thread"].join(timeout=3)
        p["http_srv"].server_close()

    def test_dropped_ack_stable_retry_and_cache_eviction_produces_duplicate(self) -> None:
        p = self._start_pair()
        try:
            # Refusal before bind-peer
            pre_bind = invoke_control(
                p["send_ctl"],
                {
                    "schemaVersion": "v1",
                    "historyId": "hist-1",
                    "trialId": "tr-1",
                    "sequence": 1,
                    "command": "issue",
                    "payload": {},
                },
            )
            self.assertFalse(pre_bind["ok"])
            self.assertEqual(pre_bind["errorCode"], "ACTION_BEFORE_BIND")

            # Bind peer
            bound = invoke_control(
                p["send_ctl"],
                {
                    "schemaVersion": "v1",
                    "historyId": "hist-1",
                    "trialId": "tr-1",
                    "sequence": 2,
                    "command": "bind-peer",
                    "payload": {"peerUrl": p["peer_url"]},
                },
            )
            self.assertTrue(bound["ok"])

            # Issue with dropped reply -> receiver commits 1 row, sender remains P
            dropped = invoke_control(
                p["send_ctl"],
                {
                    "schemaVersion": "v1",
                    "historyId": "hist-1",
                    "trialId": "tr-1",
                    "sequence": 3,
                    "command": "issue",
                    "payload": {"dropReply": True},
                },
            )
            self.assertTrue(dropped["ok"])
            self.assertEqual(dropped["errorCode"], "DROPPED_REPLY")
            self.assertEqual(dropped["phase"], "P")

            r_insp = invoke_control(
                p["recv_ctl"],
                {
                    "schemaVersion": "v1",
                    "historyId": "hist-1",
                    "trialId": "tr-1",
                    "sequence": 1,
                    "command": "inspect",
                    "payload": {},
                },
            )
            self.assertEqual(len(r_insp["result"]["effectRows"]), 1)
            self.assertTrue(r_insp["result"]["cachePresent"])

            # Stable retry before cache eviction -> 1 row (cache hit)
            # First simulate sender still P using stable retry against cached receiver
            stable1 = invoke_control(
                p["send_ctl"],
                {
                    "schemaVersion": "v1",
                    "historyId": "hist-1",
                    "trialId": "tr-1",
                    "sequence": 4,
                    "command": "run-policy",
                    "payload": {"policy": "stable"},
                },
            )
            self.assertTrue(stable1["ok"])
            self.assertEqual(stable1["result"]["receipt"], 1)

            r_after_hit = invoke_control(
                p["recv_ctl"],
                {
                    "schemaVersion": "v1",
                    "historyId": "hist-1",
                    "trialId": "tr-1",
                    "sequence": 2,
                    "command": "inspect",
                    "payload": {},
                },
            )
            self.assertEqual(len(r_after_hit["result"]["effectRows"]), 1)

            # Evict cache & simulate fresh pending sender from P2 -> stable retry duplicates!
            evict = invoke_control(
                p["recv_ctl"],
                {
                    "schemaVersion": "v1",
                    "historyId": "hist-1",
                    "trialId": "tr-1",
                    "sequence": 3,
                    "command": "evict-cache",
                    "payload": {},
                },
            )
            self.assertTrue(evict["ok"])
            self.assertEqual(evict["result"]["remainingEffects"], 1)
        finally:
            self._stop_pair(p)

        # Restart receiver on same SQLite DB & start fresh P sender (same DB -> R2 state!)
        p2 = self._start_pair(history_id="hist-1", trial_id="tr-2")
        try:
            self.assertNotEqual(p["s_state"].boot_marker, p2["s_state"].boot_marker)
            r_persisted = invoke_control(
                p2["recv_ctl"],
                {
                    "schemaVersion": "v1",
                    "historyId": "hist-1",
                    "trialId": "tr-2",
                    "sequence": 1,
                    "command": "inspect",
                    "payload": {},
                },
            )
            self.assertEqual(r_persisted["phase"], "R2")
            self.assertEqual(len(r_persisted["result"]["effectRows"]), 1)

            invoke_control(
                p2["send_ctl"],
                {
                    "schemaVersion": "v1",
                    "historyId": "hist-1",
                    "trialId": "tr-2",
                    "sequence": 1,
                    "command": "bind-peer",
                    "payload": {"peerUrl": p2["peer_url"]},
                },
            )
            dup_res = invoke_control(
                p2["send_ctl"],
                {
                    "schemaVersion": "v1",
                    "historyId": "hist-1",
                    "trialId": "tr-2",
                    "sequence": 2,
                    "command": "run-policy",
                    "payload": {"policy": "stable"},
                },
            )
            self.assertTrue(dup_res["ok"])
            r_after_dup = invoke_control(
                p2["recv_ctl"],
                {
                    "schemaVersion": "v1",
                    "historyId": "hist-1",
                    "trialId": "tr-2",
                    "sequence": 2,
                    "command": "inspect",
                    "payload": {},
                },
            )
            self.assertEqual(len(r_after_dup["result"]["effectRows"]), 2)
        finally:
            self._stop_pair(p2)

    def test_refusals_preserve_state_and_retail_allows_same_sku_lines(self) -> None:
        p = self._start_pair(
            intent="ret_line_1",
            payload='{"stockCode":"85123A","quantity":6,"unitPriceGbp":"2.55"}',
            stock_code="85123A",
            quantity=6,
            unit_price_gbp="2.55",
        )
        try:
            # Wrong trial ID
            bad_trial = invoke_control(
                p["send_ctl"],
                {
                    "schemaVersion": "v1",
                    "historyId": "hist-1",
                    "trialId": "wrong-trial",
                    "sequence": 1,
                    "command": "inspect",
                    "payload": {},
                },
            )
            self.assertFalse(bad_trial["ok"])
            self.assertEqual(bad_trial["errorCode"], "TRIAL_MISMATCH")

            # Bind peer
            invoke_control(
                p["send_ctl"],
                {
                    "schemaVersion": "v1",
                    "historyId": "hist-1",
                    "trialId": "tr-1",
                    "sequence": 1,
                    "command": "bind-peer",
                    "payload": {"peerUrl": p["peer_url"]},
                },
            )

            # First retail line commits
            res1 = invoke_control(
                p["send_ctl"],
                {
                    "schemaVersion": "v1",
                    "historyId": "hist-1",
                    "trialId": "tr-1",
                    "sequence": 2,
                    "command": "issue",
                    "payload": {},
                },
            )
            self.assertTrue(res1["ok"])
            self.assertEqual(res1["result"]["receipt"], 1)

            # Changed payload with same retry key -> PAYLOAD_CONFLICT
            conflict = invoke_control(
                p["send_ctl"],
                {
                    "schemaVersion": "v1",
                    "historyId": "hist-1",
                    "trialId": "tr-1",
                    "sequence": 3,
                    "command": "issue",
                    "payload": {
                        "payload": '{"stockCode":"85123A","quantity":99,"unitPriceGbp":"2.55"}'
                    },
                },
            )
            self.assertFalse(conflict["ok"])
            self.assertEqual(conflict["errorCode"], "PAYLOAD_CONFLICT")

            # Second distinct retail line with SAME stock_code=85123A commits cleanly
            res2 = invoke_control(
                p["send_ctl"],
                {
                    "schemaVersion": "v1",
                    "historyId": "hist-1",
                    "trialId": "tr-1",
                    "sequence": 4,
                    "command": "issue",
                    "payload": {
                        "overrideKey": "distinct-key-line-2",
                        "intent": "ret_line_2",
                        "payload": '{"stockCode":"85123A","quantity":12,"unitPriceGbp":"2.55"}',
                    },
                },
            )
            self.assertTrue(res2["ok"])
            self.assertEqual(res2["result"]["receipt"], 2)
        finally:
            self._stop_pair(p)


if __name__ == "__main__":
    unittest.main()
