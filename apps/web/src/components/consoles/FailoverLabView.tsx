"use client";

import React, { useState } from "react";
import { LIVE_EVIDENCE } from "../../data/live-evidence";
import { count, runNumber, seconds } from "../../lib/format";

type TabId = "all" | "redis-full" | "redis-300" | "servers" | "postgres" | "orders" | "speed";

const WAYS: Record<string, string> = {
  direct: "straight to Redis",
  strict: "through the gate",
  queued: "with --turns queued",
  free: "with --turns free",
  "strict-sync": "with --sync",
};

const FILES = "https://github.com/devprashant19/TwinCut/blob/main/evidence/live";

/** Recorded runs with other figures than what was written. */
const MORE: [name: string, label: string][] = [
  ["tour", "The four scenes"],
  ["postgres-strict", "Postgres 17"],
  ["postgres-free", "Postgres 17, any order"],
  ["orders", "Node orders"],
  ["visits", "Page visits"],
  ["software", "Nine kinds of server"],
  ["faults", "Nine faults"],
  ["controls", "Safeguards taken out"],
  ["rewind", "Rewind"],
  ["over", "Start over"],
  ["speed", "Speed"],
];

/** Every run, what came of it, and where to check that. */
function AllRuns() {
  const ours = LIVE_EVIDENCE.runs.filter((r) => r.name !== "plain");
  const clean = ours.filter((r) => r.broken === 0);
  const known = ours.filter((r) => r.lost !== null);
  return (
    <div style={{ display: "grid", gap: 12 }}>
      <p className="s-body">
        {ours.length} runs with TwinCut and one without it, each on real Virtax machines. In {clean.length} of the {ours.length}{" "}
        no connection broke. No confirmed write was lost in the {known.length} where they could be counted at the end:{" "}
        {count(known.reduce((a, r) => a + r.writes, 0))} writes in all. Open a run on GitHub, or the file with its figures.
      </p>
      <div className="tc-card tc-table-wrap">
        <table className="tc-matrix" style={{ whiteSpace: "nowrap" }}>
          <thead>
            <tr>
              <th>Run</th>
              <th>Times</th>
              <th>Writes Told</th>
              <th>Lost</th>
              <th>Doubled</th>
              <th>Broken</th>
              <th>Longest Wait</th>
              <th>Check It</th>
            </tr>
          </thead>
          <tbody>
            {LIVE_EVIDENCE.runs.map((r) => {
              const figure = (n: number | null) => <td className="mono" style={{ color: n === null ? "var(--text-3)" : n > 0 ? "var(--crit)" : "var(--tc-neon)" }}>{n === null ? "not known" : count(n)}</td>;
              return (
                <tr key={r.name}>
                  <td style={{ whiteSpace: "normal", minWidth: 150 }}>{r.what}</td>
                  <td className="mono">{r.times}</td>
                  <td className="mono">{count(r.writes)}</td>
                  {figure(r.lost)}
                  {figure(r.doubled)}
                  {figure(r.broken)}
                  <td className="mono">{r.longest_wait_s.toFixed(1)} s</td>
                  <td className="mono">
                    <a href={r.run} target="_blank" rel="noreferrer" style={{ color: "var(--tc-cyan)" }}>run</a>
                    {" · "}
                    <a href={`${FILES}/${r.name}.json`} target="_blank" rel="noreferrer" style={{ color: "var(--tc-cyan)" }}>file</a>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <div style={{ display: "flex", flexWrap: "wrap", gap: "6px 16px", fontSize: 13, color: "var(--text-3)" }}>
        <span>Runs with other figures:</span>
        {MORE.map(([name, label]) => (
          <a key={name} href={`${FILES}/${name}.json`} target="_blank" rel="noreferrer" style={{ color: "var(--text-2)" }}>{label}</a>
        ))}
      </div>
    </div>
  );
}

/** The middle one of the rounds with eight connections. */
function coresFigure(where: string): number {
  const all = LIVE_EVIDENCE.cores.rows.filter((r) => r.where === where && r.connections === 8).map((r) => r.requests_per_second);
  return Math.round(all.sort((a, b) => a - b)[all.length >> 1] ?? 0);
}

export function FailoverLabView({ compact = false }: { compact?: boolean }) {
  const [tab, setTab] = useState<TabId>("redis-full");
  const e = LIVE_EVIDENCE;

  return (
    <div style={{ display: "grid", gap: 16 }}>
      <div style={{ display: "flex", flexWrap: "wrap", justifyContent: "space-between", alignItems: "center", gap: 10, minWidth: 0 }}>
        <div style={{ minWidth: 0 }}>
          <span className="s-label">RECORDED RUNS ON VIRTAX</span>
          <h2 className="s-display" style={{ fontSize: compact ? "clamp(20px, 4.5vw, 24px)" : "clamp(22px, 4.2vw, 34px)", marginTop: 4 }}>
            What clients saw when the machine was lost
          </h2>
        </div>
        <div className="segmented" role="tablist" aria-label="Recorded runs">
          {(
            [
              ["redis-full", "Redis, Full Load"],
              ["all", "All Runs"],
              ["redis-300", `${e.longStrict.asked_for} Losses`],
              ["servers", `${e.software.results.length} Servers`],
              ["postgres", "Postgres 17"],
              ["orders", "Node Orders"],
              ["speed", "Throughput"],
            ] as const
          ).map(([id, label]) => (
            <button key={id} type="button" data-active={tab === id} onClick={() => setTab(id)}>
              {label}
            </button>
          ))}
        </div>
      </div>

      {tab === "all" && <AllRuns />}

      {tab === "redis-full" && (
        <div style={{ display: "grid", gap: 12 }}>
          <div className="tc-stats" style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 140px), 1fr))", gap: 10 }}>
            <div className="tc-card">
              <div className="s-label">Writes Told</div>
              <div style={{ fontSize: "clamp(20px, 5.2vw, 28px)", fontFamily: "var(--font-mono)", color: "var(--tc-neon)" }}>
                {count(e.fullStrict.verdict.acknowledged_writes)}
              </div>
              <div style={{ fontSize: 12, color: "var(--text-3)" }}>{count(e.fullStrict.answers_per_second)} answers a second</div>
            </div>
            <div className="tc-card">
              <div className="s-label">Lost / Doubled</div>
              <div style={{ fontSize: "clamp(20px, 5.2vw, 28px)", fontFamily: "var(--font-mono)", color: "var(--tc-cyan)" }}>
                {e.fullStrict.verdict.lost} / {e.fullStrict.verdict.doubled}
              </div>
              <div style={{ fontSize: 12, color: "var(--text-3)" }}>Ordinary restore: {count(e.plain.verdict.forgotten ?? 0)} (other run)</div>
            </div>
            <div className="tc-card">
              <div className="s-label">Connections Broken</div>
              <div style={{ fontSize: "clamp(20px, 5.2vw, 28px)", fontFamily: "var(--font-mono)", color: "var(--tc-teal)" }}>
                {e.fullStrict.verdict.breaks} / {e.fullStrict.verdict.connections}
              </div>
              <div style={{ fontSize: 12, color: "var(--text-3)" }}>Longest wait {e.fullStrict.verdict.longest_wait_s.toFixed(1)} s</div>
            </div>
          </div>

          <div className="tc-card tc-table-wrap">
            <table className="tc-matrix">
              <thead>
                <tr>
                  <th>Loss</th>
                  <th>Point Age</th>
                  <th>Back After</th>
                  <th>Replay</th>
                  <th>Bytes Fed</th>
                  <th>Bytes Compared</th>
                </tr>
              </thead>
              <tbody>
                {e.fullStrict.rounds.map((r, i) => (
                  <tr key={`${r.how}-${i}`}>
                    <td>{r.how}</td>
                    <td className="mono">{seconds(r.point_age_ms)}</td>
                    <td className="mono" style={{ color: "var(--tc-neon)" }}>{seconds(r.back_ms)}</td>
                    <td className="mono">{seconds(r.replay_ms)}</td>
                    <td className="mono">{count(r.fed_again)}</td>
                    <td className="mono">{count(r.compared)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div style={{ fontSize: 12.5, color: "var(--text-3)" }}>
            Redis with nothing on disk, eight clients that ask again as soon as they have an answer, and a point every{" "}
            {e.fullStrict.every_ms / 1000} seconds. One virtual server, run {runNumber(e.fullStrict.run)}.
          </div>
        </div>
      )}

      {tab === "redis-300" && (
        <div className="tc-card" style={{ display: "grid", gap: 12 }}>
          <div style={{ display: "flex", flexWrap: "wrap", gap: 20 }}>
            <div>
              <div className="s-label">Losses in a Row</div>
              <div style={{ fontSize: 32, fontFamily: "var(--font-mono)", color: "var(--tc-neon)" }}>
                {e.longStrict.recovered} / {e.longStrict.asked_for}
              </div>
            </div>
            <div>
              <div className="s-label">Writes Told</div>
              <div style={{ fontSize: 32, fontFamily: "var(--font-mono)", color: "var(--tc-cyan)" }}>
                {count(e.longStrict.verdict.acknowledged_writes)}
              </div>
            </div>
            <div>
              <div className="s-label">Back After, Median / Longest</div>
              <div style={{ fontSize: 32, fontFamily: "var(--font-mono)" }}>
                {seconds(e.longStrict.median_back_ms)} / {seconds(e.longStrict.max_back_ms)}
              </div>
            </div>
          </div>
          <p className="s-body">
            Eight clients kept their connections while the machine was lost {e.longStrict.recovered} times in turn by kernel
            panic, killed hypervisor, removal and reset: {e.longStrict.verdict.breaks} of {e.longStrict.verdict.connections}{" "}
            connections broken, {e.longStrict.verdict.lost} writes lost, {e.longStrict.verdict.doubled} doubled. The load was
            light, {e.longStrict.verdict.answers_per_second} answers a second in all, with one request at a time and a point
            every 4 seconds. {e.longStrict.second_tries === 0 ? "None" : e.longStrict.second_tries} of these losses needed a second try. Run {runNumber(e.longStrict.run)}.
          </p>
          <p className="s-body">
            With <code>--turns free</code>, a run planned for {e.longFree.asked_for} losses came back from{" "}
            {e.longFree.recovered}. At the next one the requests had raced another way, every point was refused, and the clients
            got no more answers. {e.longFree.verdict.lost} of the writes they had been told of were missing in a later
            answer.
          </p>
        </div>
      )}

      {tab === "servers" && (
        <div style={{ display: "grid", gap: 12 }}>
          <div className="tc-card tc-table-wrap">
            <table className="tc-matrix" style={{ fontSize: 13 }}>
              <thead>
                <tr>
                  <th>Server</th>
                  <th>Right Answers</th>
                  <th>Back After Each Loss</th>
                  <th>Longest Wait</th>
                  <th>What No Copy Can Say Again</th>
                </tr>
              </thead>
              <tbody>
                {e.software.results.map((r) => (
                  <tr key={r.software}>
                    <td>{r.software}</td>
                    <td className="mono" style={{ color: r.ok ? "var(--tc-neon)" : "#ffa6b8" }}>{r.answers === undefined ? "the test failed" : count(r.answers)}</td>
                    <td className="mono" style={{ whiteSpace: "nowrap" }}>{r.losses && `${r.losses.map((l) => (l.back_ms / 1000).toFixed(1)).join(" · ")} s`}</td>
                    <td className="mono" style={{ whiteSpace: "nowrap" }}>{r.longest_wait_s !== undefined && `${r.longest_wait_s.toFixed(1)} s`}</td>
                    <td>{r.because ?? "nothing"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div style={{ fontSize: 12.5, color: "var(--text-3)" }}>
            The servers run as their makers ship them, with {e.software.clients} clients and {e.software.losses_each} losses each. Every client knows what the
            next answer must be and checks it. Where a server puts random numbers or the time in its answers, the machine is
            kept with <code>--cover</code>. Run {runNumber(e.software.run)}.
          </div>
        </div>
      )}

      {tab === "postgres" && (
        <div className="tc-card" style={{ display: "grid", gap: 12 }}>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))", gap: 12 }}>
            <div>
              <div className="s-label">--turns strict ({e.pgStrict.rounds.length} losses)</div>
              <div style={{ fontSize: 24, fontFamily: "var(--font-mono)", color: "var(--tc-neon)" }}>
                {count(e.pgStrict.verdict.pgbench_counted)} / {count(e.pgStrict.verdict.history_holds)}
              </div>
              <div style={{ fontSize: 13, color: "var(--text-2)" }}>
                {count(Math.round(e.pgStrict.transactions_per_second.gated))} transactions a second, {count(Math.round(e.pgStrict.transactions_per_second.direct))} without the gate · {e.pgStrict.verdict.clients_aborted} clients cut off
              </div>
            </div>
            <div>
              <div className="s-label">--turns free ({e.pgFree.rounds.length} losses)</div>
              <div style={{ fontSize: 24, fontFamily: "var(--font-mono)", color: "var(--tc-cyan)" }}>
                {count(e.pgFree.verdict.pgbench_counted)} / {count(e.pgFree.verdict.history_holds)}
              </div>
              <div style={{ fontSize: 13, color: "var(--text-2)" }}>
                {count(Math.round(e.pgFree.transactions_per_second.gated))} transactions a second, {count(Math.round(e.pgFree.transactions_per_second.direct))} without the gate · {e.pgFree.verdict.clients_aborted} clients cut off
              </div>
            </div>
          </div>
          <p className="s-body">
            Transactions that pgbench counted, and rows that its history table holds: Postgres 17, eight clients. In both runs a
            transaction that had made a temporary table before the first loss was still open after the last one, and committed.
          </p>
        </div>
      )}

      {tab === "orders" && (
        <div className="tc-card" style={{ display: "grid", gap: 10 }}>
          <div className="s-label">{e.orders.software} · {e.orders.rounds.length} losses</div>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(160px, 1fr))", gap: 10 }}>
            <div><strong>Orders Confirmed</strong><div className="mono" style={{ fontSize: 24, color: "var(--tc-neon)" }}>{count(e.orders.verdict.confirmed)}</div></div>
            <div><strong>Cards Charged</strong><div className="mono" style={{ fontSize: 24, color: "var(--tc-cyan)" }}>{count(e.orders.verdict.charges)}</div></div>
            <div><strong>Charged Twice</strong><div className="mono" style={{ fontSize: 24, color: "var(--tc-neon)" }}>{e.orders.verdict.charged_twice}</div></div>
            <div><strong>Connections Broken</strong><div className="mono" style={{ fontSize: 24 }}>{e.orders.verdict.broken_connections}</div></div>
          </div>
        </div>
      )}

      {tab === "speed" && (
        <div style={{ display: "grid", gap: 12 }}>
          {[
            { of: e.speed, file: "speed.json", note: "" },
            { of: e.speedElsewhere, file: "speed-elsewhere.json", note: ", with an older build of the gate" },
          ].map(({ of, file, note }) => (
            <div key={file} className="tc-card tc-table-wrap">
              <div className="s-label" style={{ marginBottom: 8 }}>What It Costs · {of.worker} · {file}{note}</div>
              <table className="tc-matrix">
                <thead>
                  <tr>
                    <th>Way</th>
                    <th>Connections × Pipeline</th>
                    <th>Requests a Second</th>
                    <th>p50 (ms)</th>
                    <th>p99 (ms)</th>
                  </tr>
                </thead>
                <tbody>
                  {of.rows.map((r) => (
                    <tr key={`${r.way}-${r.connections}-${r.pipeline}`}>
                      <td>{WAYS[r.way] ?? r.way}</td>
                      <td className="mono">{r.connections} × {r.pipeline}</td>
                      <td className="mono" style={{ color: r.way === "strict" ? "var(--tc-cyan)" : "var(--text)" }}>{count(Math.round(r.requests_per_second))}</td>
                      <td className="mono">{r.p50_ms}</td>
                      <td className="mono">{r.p99_ms}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ))}
          <div style={{ fontSize: 12.5, color: "var(--text-3)" }}>
            Each figure is the middle one of 3 rounds, on virtual servers whose processors, named above it, did everything. On an Intel server with two
            eight connections got {count(coresFigure("anywhere"))} requests a second, and {count(coresFigure("on one processor"))}{" "}
            when the test held the gate and the machine on one processor (cores.json). TwinCut has no option for that.
          </div>
        </div>
      )}
    </div>
  );
}
