"use client";

import React, { useState } from "react";
import { LIVE_EVIDENCE } from "../../data/live-evidence";

export function FaultLabView({ compact = false }: { compact?: boolean }) {
  const { faults, rewind, workers, over } = LIVE_EVIDENCE;
  const [selected, setSelected] = useState(0);
  const current = faults.results[selected] ?? faults.results[0]!;

  return (
    <div style={{ display: "grid", gap: 16 }}>
      <div style={{ minWidth: 0 }}>
        <span className="s-label">FAULT INJECTION · REWIND · CLUSTER MIGRATION</span>
        <h2 className="s-display" style={{ fontSize: compact ? "clamp(20px, 4.2vw, 22px)" : "clamp(22px, 4.2vw, 32px)", marginTop: 4 }}>
          Every Failure Mode Tested Live (0 Lost, 0 Doubled)
        </h2>
      </div>

      <div className="tc-grid-2">
        <div className="tc-card" style={{ display: "grid", gap: 8, alignContent: "start" }}>
          <div className="s-label">7 Component &amp; Double-Failure Drills · faults.json</div>
          {faults.results.map((r, i) => (
            <button
              key={r.fault}
              type="button"
              className="tc-cell-btn"
              data-selected={selected === i}
              onClick={() => setSelected(i)}
              style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 10 }}
            >
              <span>{r.fault}</span>
              <span className="tc-badge tc-badge-PASS">OK · {r.verdict.acknowledged_writes.toLocaleString()}</span>
            </button>
          ))}
        </div>

        <div style={{ display: "grid", gap: 12, alignContent: "start" }}>
          <div className="tc-card" style={{ display: "grid", gap: 10 }}>
            <div className="s-label">Selected Drill Verdict</div>
            <strong style={{ fontSize: 16 }}>{current.fault}</strong>
            <div style={{ display: "grid", gridTemplateColumns: "repeat(3, 1fr)", gap: 8, fontFamily: "var(--font-mono)", fontSize: 12.5 }}>
              <div>Clients: <strong style={{ color: "var(--tc-cyan)" }}>{current.clients}</strong></div>
              <div>Lost: <strong style={{ color: "var(--tc-neon)" }}>{current.verdict.lost}</strong></div>
              <div>Doubled: <strong style={{ color: "var(--tc-neon)" }}>{current.verdict.doubled}</strong></div>
              <div>Writes: <strong>{current.verdict.acknowledged_writes.toLocaleString()}</strong></div>
              <div>Breaks: <strong>{current.verdict.breaks}</strong></div>
              <div>Max wait: <strong>{current.verdict.longest_wait_s} s</strong></div>
            </div>
          </div>

          <div className="tc-card" style={{ display: "grid", gap: 8 }}>
            <div className="s-label">Time-Travel Rewind · rewind.json &amp; over.json</div>
            <p className="s-body" style={{ fontSize: 13.5 }}>
              <code>FLUSHALL</code> wiped Redis down to <strong>{rewind.verdict.keys_after_flushall}</strong> key;{" "}
              <code>twincut rewind --before</code> restored <strong>{rewind.verdict.keys_after_rewind.toLocaleString()}</strong> keys
              from <code>{rewind.verdict.came_back_from}</code> in <strong>{rewind.verdict.took_ms} ms</strong>. On double loss,{" "}
              <code>twincut start-over</code> rebuilt both VMs in <strong>{over.verdict.took_ms} ms</strong> keeping the address.
            </p>
            <div className="s-label" style={{ marginTop: 4 }}>3-Worker Cluster Eviction · workers.json</div>
            <p className="s-body" style={{ fontSize: 13.5 }}>
              Migrated <strong>{workers.asked_for}/{workers.asked_for}</strong> losses across workers (one ↔ three),{" "}
              <strong>{workers.verdict.acknowledged_writes.toLocaleString()}</strong> writes,{" "}
              <strong>{workers.verdict.broken}</strong> broken sockets.
            </p>
          </div>
        </div>
      </div>
    </div>
  );
}
