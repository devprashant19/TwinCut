"""Guest protocol v1 schema, validation, and local control socket transport."""
from __future__ import annotations

import json
import os
import socket
import struct
from typing import Any

SCHEMA_VERSION = "v1"
MAX_MESSAGE_BYTES = 65536

ALLOWED_COMMANDS = frozenset({
    "inspect",
    "bind-peer",
    "issue",
    "deliver-receipt",
    "evict-cache",
    "run-policy",
    "gate",
    "adopt-trial",
    "shutdown",
})

ALLOWED_POLICIES = frozenset({"fresh", "stable", "guard", "witness"})


class ProtocolError(Exception):
    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message


def validate_request(raw: Any) -> dict[str, Any]:
    if not isinstance(raw, dict):
        raise ProtocolError("MALFORMED_REQUEST", "Request must be a JSON object")
    if raw.get("schemaVersion") != SCHEMA_VERSION:
        raise ProtocolError("INVALID_SCHEMA_VERSION", "schemaVersion must be v1")
    history_id = raw.get("historyId")
    trial_id = raw.get("trialId")
    sequence = raw.get("sequence")
    command = raw.get("command")
    payload = raw.get("payload", {})

    if not isinstance(history_id, str) or not history_id or len(history_id) > 128:
        raise ProtocolError("INVALID_HISTORY_ID", "historyId must be a non-empty string")
    if not isinstance(trial_id, str) or not trial_id or len(trial_id) > 128:
        raise ProtocolError("INVALID_TRIAL_ID", "trialId must be a non-empty string")
    if not isinstance(sequence, int) or isinstance(sequence, bool) or sequence < 0:
        raise ProtocolError("INVALID_SEQUENCE", "sequence must be a non-negative integer")
    if not isinstance(command, str) or command not in ALLOWED_COMMANDS:
        raise ProtocolError("UNSUPPORTED_COMMAND", f"Command {command!r} is not allowlisted")
    if not isinstance(payload, dict):
        raise ProtocolError("INVALID_PAYLOAD", "payload must be a JSON object")

    return {
        "schemaVersion": SCHEMA_VERSION,
        "historyId": history_id,
        "trialId": trial_id,
        "sequence": sequence,
        "command": command,
        "payload": payload,
    }


def make_response(
    *,
    ok: bool,
    actor: str,
    phase: str,
    observed_sequence: int,
    error_code: str | None = None,
    result: dict[str, Any] | None = None,
) -> dict[str, Any]:
    return {
        "ok": ok,
        "actor": actor,
        "phase": phase,
        "observedSequence": observed_sequence,
        "errorCode": error_code,
        "result": result or {},
    }


def bind_control_socket(endpoint: str) -> socket.socket:
    """Bind either unix:///path/to.sock or tcp://127.0.0.1:port."""
    if endpoint.startswith("unix://"):
        sock_path = endpoint[len("unix://") :]
        if os.path.exists(sock_path):
            os.unlink(sock_path)
        srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        srv.bind(sock_path)
        if os.name != "nt":
            os.chmod(sock_path, 0o600)
        srv.listen(16)
        return srv
    if endpoint.startswith("tcp://"):
        host_port = endpoint[len("tcp://") :]
        host, port_str = host_port.rsplit(":", 1)
        srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        srv.bind((host, int(port_str)))
        srv.listen(16)
        return srv
    raise ValueError(f"Unsupported control endpoint: {endpoint}")


def connect_control_socket(endpoint: str, timeout: float = 5.0) -> socket.socket:
    if endpoint.startswith("unix://"):
        sock_path = endpoint[len("unix://") :]
        cli = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        cli.settimeout(timeout)
        cli.connect(sock_path)
        return cli
    if endpoint.startswith("tcp://"):
        host_port = endpoint[len("tcp://") :]
        host, port_str = host_port.rsplit(":", 1)
        cli = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        cli.settimeout(timeout)
        cli.connect((host, int(port_str)))
        return cli
    raise ValueError(f"Unsupported control endpoint: {endpoint}")


def send_framed_json(sock: socket.socket, data: dict[str, Any]) -> None:
    encoded = json.dumps(data, separators=(",", ":")).encode("utf-8")
    if len(encoded) > MAX_MESSAGE_BYTES:
        raise ProtocolError("MESSAGE_TOO_LARGE", "Message exceeds 64 KiB bound")
    sock.sendall(struct.pack(">I", len(encoded)) + encoded)


def recv_framed_json(sock: socket.socket) -> dict[str, Any]:
    hdr = _recv_exact(sock, 4)
    if not hdr:
        raise ProtocolError("EOF", "Connection closed before length header")
    (length,) = struct.unpack(">I", hdr)
    if length == 0 or length > MAX_MESSAGE_BYTES:
        raise ProtocolError("MESSAGE_TOO_LARGE", f"Invalid frame length {length}")
    body = _recv_exact(sock, length)
    try:
        parsed = json.loads(body.decode("utf-8"))
    except Exception as exc:
        raise ProtocolError("INVALID_JSON", f"Malformed JSON payload: {exc}") from exc
    if not isinstance(parsed, dict):
        raise ProtocolError("INVALID_JSON", "Frame must decode to a JSON object")
    return parsed


def _recv_exact(sock: socket.socket, n: int) -> bytes:
    buf = bytearray()
    while len(buf) < n:
        chunk = sock.recv(n - len(buf))
        if not chunk:
            if len(buf) == 0:
                return b""
            raise ProtocolError("TRUNCATED_FRAME", "Unexpected EOF reading frame")
        buf.extend(chunk)
    return bytes(buf)
