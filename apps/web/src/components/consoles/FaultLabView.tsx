"use client";

import React, { useState } from "react";
import { LIVE_EVIDENCE } from "../../data/live-evidence";
import { count, seconds } from "../../lib/format";

/** What stands between two stars is what clients were told that is not so. */
function Outcome({ text }: { text: string }) {
  return text.split("**").map((part, i) => (i % 2 ? <strong key={i} style={{ color: "#ffa6b8" }}>{part}</strong> : part));
}

export function FaultLabView({ compact = false }: { compact?: boolean }) {
  const { faults, rewind, workers, over, safeguards } = LIVE_EVIDENCE;
  const [selected, setSelected] = useState(0);
  const workersBack = workers.rounds.map((r) => r.back_ms);
  const broken = faults.results.filter((r) => r.clients === "connect again").length;
  const sum = (what: "lost" | "doubled") => faults.results.reduce((n, r) => n + r.verdict[what], 0);
  const current = faults.results[selected] ?? faults.results[0]!;

  return (
    <div style={{ display: "grid", gap: 16 }}>
      <div style={{ minWidth: 0 }}>
        <span className="s-label">FAULTS · REWIND · LOST WORKERS</span>
        <h2 className="s-display" style={{ fontSize: compact ? "clamp(20px, 4.2vw, 22px)" : "clamp(22px, 4.2vw, 32px)", marginTop: 4 }}>
          {faults.results.length} Faults, Tested on Virtax
        </h2>
        <p className="s-body" style={{ marginTop: 6, fontSize: 13.5 }}>
          {sum("lost")} writes lost and {sum("doubled")} doubled in all {faults.results.length}. In {broken} of them the gate is lost so that its connections break, and clients
          connect again. In the others they never do.
        </p>
      </div>

      <div className="tc-grid-2">
        <div className="tc-card" style={{ display: "grid", gap: 8, alignContent: "start" }}>
          <div className="s-label">What Was Killed · faults.json</div>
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
              <span className="tc-badge tc-badge-PASS">OK · {count(r.verdict.acknowledged_writes)}</span>
            </button>
          ))}
        </div>

        <div style={{ display: "grid", gap: 12, alignContent: "start" }}>
          <div className="tc-card" style={{ display: "grid", gap: 10 }}>
            <div className="s-label">What the Clients Saw</div>
            <strong style={{ fontSize: 16 }}>{current.fault}</strong>
            <div style={{ display: "grid", gridTemplateColumns: "repeat(3, 1fr)", gap: 8, fontFamily: "var(--font-mono)", fontSize: 12.5 }}>
              <div>Clients: <strong style={{ color: "var(--tc-cyan)" }}>{current.clients}</strong></div>
              <div>Lost: <strong style={{ color: "var(--tc-neon)" }}>{current.verdict.lost}</strong></div>
              <div>Doubled: <strong style={{ color: "var(--tc-neon)" }}>{current.verdict.doubled}</strong></div>
              <div>Writes: <strong>{count(current.verdict.acknowledged_writes)}</strong></div>
              <div>Broken: <strong>{current.verdict.breaks}</strong></div>
              <div>Longest wait: <strong>{current.verdict.longest_wait_s} s</strong></div>
            </div>
          </div>

          <div className="tc-card" style={{ display: "grid", gap: 8 }}>
            <div className="s-label">Rewind · rewind.json &amp; over.json</div>
            <p className="s-body" style={{ fontSize: 13.5 }}>
              After <code>FLUSHALL</code>, <code>twincut rewind</code> brought{" "}
              <strong>{count(rewind.verdict.keys_after_rewind)}</strong> keys back in <strong>{rewind.verdict.took_ms} ms</strong>.
              With the gate and the machine both gone for good, <code>twincut start-over</code> made both again in{" "}
              <strong>{seconds(over.verdict.took_ms)}</strong>, and {over.verdict.keys_before - over.verdict.keys_after} of{" "}
              {count(over.verdict.keys_before)} keys were gone. Both break the connections.
            </p>
            <div className="s-label" style={{ marginTop: 4 }}>A Worker Lost · workers.json</div>
            <p className="s-body" style={{ fontSize: 13.5 }}>
              Killed or cut off <strong>{workers.asked_for}</strong> times, in {workers.workers} containers on one server. Back on
              another worker after {seconds(Math.min(...workersBack))} to {seconds(Math.max(...workersBack))}:{" "}
              <strong>{count(workers.verdict.acknowledged_writes)}</strong> writes told, <strong>{workers.verdict.lost}</strong>{" "}
              lost, <strong>{workers.verdict.breaks}</strong> connections broken.
            </p>
          </div>
        </div>
      </div>

      <div className="tc-card tc-table-wrap">
        <div className="s-label" style={{ marginBottom: 8 }}>The Same Losses With a Safeguard Taken Out · controls.json</div>
        <table className="tc-matrix tc-stack" style={{ fontSize: 13.5 }}>
          <thead>
            <tr>
              <th>Safeguard</th>
              <th>Without It</th>
              <th>With It</th>
            </tr>
          </thead>
          <tbody>
            {safeguards.rows.map(({ name, without, with: kept }) => (
              <tr key={name}>
                <td>{name}</td>
                <td data-label="Without It"><Outcome text={without} /></td>
                <td data-label="With It"><Outcome text={kept} /></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
