"""Local Python guest harness bridging FakeVirtaxProvider execControl to real SQLite/HTTP ReceiverState & SenderState."""
from __future__ import annotations

import json
import os
import shutil
import socket
import sys
import tempfile
from typing import Any

from guests.booking.receiver import run_receiver
from guests.booking.sender import SenderState


def free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


class LocalGuestHarness:
    def __init__(self) -> None:
        self.tmp = tempfile.TemporaryDirectory(prefix="twincut-harness-")
        self.machines: dict[str, dict[str, Any]] = {}
        self.points: dict[str, dict[str, Any]] = {}

    def handle(self, cmd: dict[str, Any]) -> dict[str, Any]:
        op = cmd["op"]
        if op == "boot":
            m_id = cmd["machineId"]
            actor = cmd["actor"]
            history_id = cmd["historyId"]
            trial_id = cmd["trialId"]
            intent = cmd.get("intent", "O17")
            payload = cmd.get("payload", "B7")
            hardened = bool(cmd.get("hardened", False))
            if actor == "receiver":
                db_path = os.path.join(self.tmp.name, f"{m_id}.sqlite")
                port = free_port()
                http_srv, state, ctl_thread = run_receiver(
                    http_host="127.0.0.1",
                    http_port=port,
                    control_endpoint=f"tcp://127.0.0.1:{free_port()}",
                    db_path=db_path,
                    history_id=history_id,
                    trial_id=trial_id,
                    hardened=hardened,
                )
                self.machines[m_id] = {
                    "actor": "receiver",
                    "state": state,
                    "http_srv": http_srv,
                    "ctl_thread": ctl_thread,
                    "db_path": db_path,
                    "peer_url": f"http://127.0.0.1:{port}",
                }
                return {"ok": True, "peerUrl": f"http://127.0.0.1:{port}"}
            else:
                state = SenderState(
                    history_id=history_id,
                    trial_id=trial_id,
                    intent=intent,
                    payload=payload,
                    stock_code=cmd.get("stockCode"),
                    quantity=cmd.get("quantity"),
                    unit_price_gbp=cmd.get("unitPriceGbp"),
                )
                self.machines[m_id] = {"actor": "sender", "state": state}
                return {"ok": True}

        if op == "capture":
            m_id = cmd["machineId"]
            pt_id = cmd["pointId"]
            rec = self.machines[m_id]
            if rec["actor"] == "receiver":
                snap_db = os.path.join(self.tmp.name, f"{pt_id}.sqlite")
                shutil.copy2(rec["db_path"], snap_db)
                self.points[pt_id] = {
                    "actor": "receiver",
                    "snap_db": snap_db,
                    "expected_marker": rec["state"].boot_marker,
                }
            else:
                s: SenderState = rec["state"]
                self.points[pt_id] = {
                    "actor": "sender",
                    "phase": s.phase,
                    "receipt": s.receipt,
                    "boot_marker": s.boot_marker,
                    "retry_key": s._retry_key,
                    "intent": s.intent,
                    "payload": s.payload,
                    "stock_code": s.stock_code,
                    "quantity": s.quantity,
                    "unit_price_gbp": s.unit_price_gbp,
                }
            return {"ok": True}

        if op == "restore":
            pt_id = cmd["pointId"]
            m_id = cmd["machineId"]
            trial_id = cmd["trialId"]
            history_id = cmd["historyId"]
            hardened = bool(cmd.get("hardened", False))
            cold = bool(cmd.get("cold", False))
            snap = self.points[pt_id]
            if snap["actor"] == "receiver":
                db_path = os.path.join(self.tmp.name, f"{m_id}.sqlite")
                shutil.copy2(snap["snap_db"], db_path)
                port = free_port()
                http_srv, state, ctl_thread = run_receiver(
                    http_host="127.0.0.1",
                    http_port=port,
                    control_endpoint=f"tcp://127.0.0.1:{free_port()}",
                    db_path=db_path,
                    history_id=history_id,
                    trial_id=trial_id,
                    expected_marker=snap["expected_marker"],
                    hardened=hardened,
                )
                if not cold:
                    state.boot_marker = snap["expected_marker"]
                self.machines[m_id] = {
                    "actor": "receiver",
                    "state": state,
                    "http_srv": http_srv,
                    "ctl_thread": ctl_thread,
                    "db_path": db_path,
                    "peer_url": f"http://127.0.0.1:{port}",
                }
                return {"ok": True, "peerUrl": f"http://127.0.0.1:{port}"}
            else:
                state = SenderState(
                    history_id=history_id,
                    trial_id=trial_id,
                    intent=snap["intent"],
                    payload=snap["payload"],
                    expected_marker=snap["boot_marker"],
                    stock_code=snap["stock_code"],
                    quantity=snap["quantity"],
                    unit_price_gbp=snap["unit_price_gbp"],
                )
                if not cold:
                    state.boot_marker = snap["boot_marker"]
                    state._retry_key = snap["retry_key"]
                state.phase = snap["phase"]
                state.receipt = snap["receipt"]
                self.machines[m_id] = {"actor": "sender", "state": state}
                return {"ok": True}

        if op == "exec":
            m_id = cmd["machineId"]
            req = cmd["request"]
            rec = self.machines[m_id]
            # Resolve receiver peerUrl if bind-peer provides peerMachineId
            if req.get("command") == "bind-peer" and "peerMachineId" in req.get("payload", {}):
                peer_id = req["payload"]["peerMachineId"]
                peer_rec = self.machines.get(peer_id)
                if peer_rec and peer_rec.get("peer_url"):
                    req["payload"]["peerUrl"] = peer_rec["peer_url"]
            resp = rec["state"].handle_control(req)
            return {"ok": True, "response": resp}

        if op == "stop":
            m_id = cmd["machineId"]
            rec = self.machines.pop(m_id, None)
            if rec and rec["actor"] == "receiver":
                rec["state"].shutdown_event.set()
                rec["ctl_thread"].join(timeout=2)
                rec["http_srv"].server_close()
            return {"ok": True}

        if op == "close":
            for m_id in list(self.machines.keys()):
                self.handle({"op": "stop", "machineId": m_id})
            self.tmp.cleanup()
            return {"ok": True, "closed": True}

        return {"ok": False, "error": f"Unknown op {op}"}


def main() -> int:
    harness = LocalGuestHarness()
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        cmd = json.loads(line)
        res = harness.handle(cmd)
        sys.stdout.write(json.dumps(res, separators=(",", ":")) + "\n")
        sys.stdout.flush()
        if cmd.get("op") == "close":
            break
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
