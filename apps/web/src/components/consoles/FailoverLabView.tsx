"use client";

import React, { useState } from "react";
import { LIVE_EVIDENCE } from "../../data/live-evidence";

type TabId = "redis-full" | "redis-300" | "postgres" | "orders" | "speed";

export function FailoverLabView({ compact = false }: { compact?: boolean }) {
  const [tab, setTab] = useState<TabId>("redis-full");
  const e = LIVE_EVIDENCE;

  return (
    <div style={{ display: "grid", gap: 16 }}>
      <div style={{ display: "flex", flexWrap: "wrap", justifyContent: "space-between", alignItems: "center", gap: 10, minWidth: 0 }}>
        <div style={{ minWidth: 0 }}>
          <span className="s-label">GATE + KEEPER LIVE BENCHMARKS</span>
          <h2 className="s-display" style={{ fontSize: compact ? "clamp(20px, 4.5vw, 24px)" : "clamp(22px, 4.2vw, 34px)", marginTop: 4 }}>
            TCP Failover &amp; Workload Verification
          </h2>
        </div>
        <div className="segmented" role="tablist" aria-label="Benchmark suites">
          {(
            [
              ["redis-full", "Redis Full-Load"],
              ["redis-300", "300x Kills"],
              ["postgres", "Postgres 17"],
              ["orders", "Node Orders"],
              ["speed", "Throughput & Affinity"],
            ] as const
          ).map(([id, label]) => (
            <button key={id} type="button" data-active={tab === id} onClick={() => setTab(id)}>
              {label}
            </button>
          ))}
        </div>
      </div>

      {tab === "redis-full" && (
        <div style={{ display: "grid", gap: 12 }}>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))", gap: 10 }}>
            <div className="tc-card">
              <div className="s-label">Acknowledged Writes</div>
              <div style={{ fontSize: 28, fontFamily: "var(--font-mono)", color: "var(--tc-neon)" }}>
                {e.fullStrict.verdict.acknowledged_writes.toLocaleString()}
              </div>
              <div style={{ fontSize: 12, color: "var(--text-3)" }}>Full gate throughput ({e.fullStrict.answers_per_second} ans/s)</div>
            </div>
            <div className="tc-card">
              <div className="s-label">Lost / Doubled</div>
              <div style={{ fontSize: 28, fontFamily: "var(--font-mono)", color: "var(--tc-cyan)" }}>
                {e.fullStrict.verdict.lost} / {e.fullStrict.verdict.doubled}
              </div>
              <div style={{ fontSize: 12, color: "var(--text-3)" }}>Ordinary restore lost {e.plain.verdict.forgotten?.toLocaleString()}</div>
            </div>
            <div className="tc-card">
              <div className="s-label">Broken Sockets</div>
              <div style={{ fontSize: 28, fontFamily: "var(--font-mono)", color: "var(--tc-teal)" }}>
                {e.fullStrict.verdict.broken} / {e.fullStrict.verdict.connections}
              </div>
              <div style={{ fontSize: 12, color: "var(--text-3)" }}>Longest wait {e.fullStrict.verdict.longest_wait_s} s</div>
            </div>
          </div>

          <div className="tc-card tc-table-wrap">
            <table className="tc-matrix">
              <thead>
                <tr>
                  <th>Failure Trigger</th>
                  <th>Point Age</th>
                  <th>Back In</th>
                  <th>Replay</th>
                  <th>Re-Fed Bytes</th>
                  <th>Compared Bytes</th>
                </tr>
              </thead>
              <tbody>
                {e.fullStrict.rounds.map((r, i) => (
                  <tr key={`${r.how}-${i}`}>
                    <td>{r.how}</td>
                    <td className="mono">{(r.point_age_ms / 1000).toFixed(1)} s</td>
                    <td className="mono" style={{ color: "var(--tc-neon)" }}>{(r.back_ms / 1000).toFixed(1)} s</td>
                    <td className="mono">{(r.replay_ms / 1000).toFixed(2)} s</td>
                    <td className="mono">{r.fed_again.toLocaleString()}</td>
                    <td className="mono">{r.compared.toLocaleString()}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {tab === "redis-300" && (
        <div className="tc-card" style={{ display: "grid", gap: 12 }}>
          <div style={{ display: "flex", flexWrap: "wrap", gap: 20 }}>
            <div>
              <div className="s-label">Consecutive Recoveries</div>
              <div style={{ fontSize: 32, fontFamily: "var(--font-mono)", color: "var(--tc-neon)" }}>
                {e.longStrict.recovered} / {e.longStrict.asked_for}
              </div>
            </div>
            <div>
              <div className="s-label">Writes Told</div>
              <div style={{ fontSize: 32, fontFamily: "var(--font-mono)", color: "var(--tc-cyan)" }}>
                {e.longStrict.verdict.acknowledged_writes.toLocaleString()}
              </div>
            </div>
            <div>
              <div className="s-label">Median / Max Back</div>
              <div style={{ fontSize: 32, fontFamily: "var(--font-mono)" }}>
                {(e.longStrict.median_back_ms / 1000).toFixed(2)} s / {(e.longStrict.max_back_ms / 1000).toFixed(2)} s
              </div>
            </div>
          </div>
          <p className="s-body">
            Zero dropped connections across 300 consecutive kills (kernel panic, hypervisor kill, forced remove, reset) on 8 persistent client sockets (`--turns strict`, `--every 4000`). Contrast `--turns free`: {e.longFree.recovered} of {e.longFree.asked_for} refused on divergent replay.
          </p>
        </div>
      )}

      {tab === "postgres" && (
        <div className="tc-card" style={{ display: "grid", gap: 12 }}>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))", gap: 12 }}>
            <div>
              <div className="s-label">--turns strict (4 kills)</div>
              <div style={{ fontSize: 24, fontFamily: "var(--font-mono)", color: "var(--tc-neon)" }}>
                {e.pgStrict.verdict.pgbench_counted} / {e.pgStrict.verdict.history_holds} txns
              </div>
              <div style={{ fontSize: 13, color: "var(--text-2)" }}>
                {Math.round(e.pgStrict.transactions_per_second.gated)} gated vs {Math.round(e.pgStrict.transactions_per_second.direct)} direct TPS · 0 clients aborted
              </div>
            </div>
            <div>
              <div className="s-label">--turns free (4 kills)</div>
              <div style={{ fontSize: 24, fontFamily: "var(--font-mono)", color: "var(--tc-cyan)" }}>
                {e.pgFree.verdict.pgbench_counted} / {e.pgFree.verdict.history_holds} txns
              </div>
              <div style={{ fontSize: 13, color: "var(--text-2)" }}>
                {Math.round(e.pgFree.transactions_per_second.gated)} gated vs {Math.round(e.pgFree.transactions_per_second.direct)} direct TPS · open temp-table txns [{e.pgStrict.verdict.open_transaction_told.join(", ")}] kept
              </div>
            </div>
          </div>
        </div>
      )}

      {tab === "orders" && (
        <div className="tc-card" style={{ display: "grid", gap: 10 }}>
          <div className="s-label">{e.orders.software}</div>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(160px, 1fr))", gap: 10 }}>
            <div><strong>Confirmed</strong><div className="mono" style={{ fontSize: 24, color: "var(--tc-neon)" }}>{e.orders.verdict.confirmed}</div></div>
            <div><strong>Charges</strong><div className="mono" style={{ fontSize: 24, color: "var(--tc-cyan)" }}>{e.orders.verdict.charges}</div></div>
            <div><strong>Charged Twice</strong><div className="mono" style={{ fontSize: 24, color: "var(--tc-neon)" }}>{e.orders.verdict.charged_twice}</div></div>
            <div><strong>Broken Sockets</strong><div className="mono" style={{ fontSize: 24 }}>{e.orders.verdict.broken_connections}</div></div>
          </div>
        </div>
      )}

      {tab === "speed" && (
        <div className="tc-card tc-table-wrap">
          <div className="s-label" style={{ marginBottom: 8 }}>Throughput Cost · speed.json ({e.speed.worker})</div>
          <table className="tc-matrix">
            <thead>
              <tr>
                <th>Mode</th>
                <th>Clients × Pipe</th>
                <th>Req / s</th>
                <th>p50 (ms)</th>
                <th>p99 (ms)</th>
              </tr>
            </thead>
            <tbody>
              {e.speed.rows.map((r, i) => (
                <tr key={i}>
                  <td>{r.way}</td>
                  <td className="mono">{r.connections} × {r.pipeline}</td>
                  <td className="mono" style={{ color: r.way === "strict" ? "var(--tc-cyan)" : "var(--text)" }}>{r.requests_per_second.toLocaleString()}</td>
                  <td className="mono">{r.p50_ms}</td>
                  <td className="mono">{r.p99_ms}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
