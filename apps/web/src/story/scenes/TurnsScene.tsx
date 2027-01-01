"use client";

import React, { useState } from "react";
import { LIVE_EVIDENCE } from "../../data/live-evidence";
import { count, runNumber, seconds } from "../../lib/format";
import { SceneWindow } from "./SceneWindow";

const { speed, roundsQueued, fullQueued } = LIVE_EVIDENCE;

const WAYS = [
  { way: "direct", label: "Straight to Redis", tone: "var(--text-3)" },
  { way: "strict", label: "One at a time (the default)", tone: "var(--tc-cyan)" },
  { way: "queued", label: "--turns queued", tone: "var(--tc-neon)" },
] as const;

const LOADS = [
  { connections: 1, pipeline: 1, label: "1 client" },
  { connections: 8, pipeline: 1, label: "8 clients" },
  { connections: 50, pipeline: 1, label: "50 clients" },
] as const;

function rate(way: string, connections: number, pipeline: number): number {
  return speed.rows.find((r) => r.way === way && r.connections === connections && r.pipeline === pipeline)?.requests_per_second ?? 0;
}

/** How fast Redis answers straight, with strict turns and with queued ones. */
export function TurnsScene() {
  const [which, setWhich] = useState(1);
  const load = LOADS[which]!;
  const rates = WAYS.map((w) => ({ ...w, rate: rate(w.way, load.connections, load.pipeline) }));
  const most = Math.max(...rates.map((r) => r.rate));
  const losses = roundsQueued.recovered + fullQueued.recovered;

  return (
    <SceneWindow
      label="WITH --TURNS QUEUED"
      title="Many at once, in the same order"
      url="twincut keep redis --port 6379 --turns queued"
      text={
        <>
          <p className="s-body">
            A copy has to take requests in the order in which the lost machine took them. One at a time is the easy way, and
            the slow one.
          </p>
          <p className="s-body">
            A server with one thread takes them in the order in which Linux hands it the connections. The gate works out that
            order, so it can let in many requests at once and the copy still does the same.
          </p>
        </>
      }
    >
      <div className="sc-head">
        <div className="segmented" role="tablist" aria-label="How many clients">
          {LOADS.map((l, i) => (
            <button key={l.label} type="button" data-active={i === which} onClick={() => setWhich(i)}>{l.label}</button>
          ))}
        </div>
      </div>
      <ul className="ts-bars" aria-label={`Requests a second with ${load.label}`}>
        {rates.map(({ way, label, tone, rate: r }) => (
          <li key={way}>
            <span className="ts-label">{label}</span>
            <span className="ts-track"><i style={{ width: `${(100 * r) / most}%`, background: tone }} /></span>
            <b className="mono">{count(Math.round(r))}</b>
          </li>
        ))}
      </ul>
      <div className="sc-note">
        Requests a second that Redis 7.4 answered, on {speed.worker.replace(/\((R|TM)\)/g, "")} (run {runNumber(speed.run)}).
      </div>
      <div className="sc-kpis">
        {[
          [String(losses), "losses with many requests in it"],
          [String((roundsQueued.verdict.forgotten ?? 0) + (fullQueued.verdict.forgotten ?? 0)), `gone of ${count(roundsQueued.verdict.acknowledged_writes + fullQueued.verdict.acknowledged_writes)} writes told`],
          [String(roundsQueued.verdict.breaks + fullQueued.verdict.breaks), "connections broken"],
          [seconds(roundsQueued.max_back_ms), `at most until back, at up to ${roundsQueued.rate} rounds a second`],
        ].map(([n, what]) => (
          <div key={what} className="tc-card">
            <strong>{n}</strong>
            <span>{what}</span>
          </div>
        ))}
      </div>
      <div className="sc-note">
        This is for software with one thread that waits with <code>epoll</code>, such as Redis, Valkey or Node.js, on a machine with one
        processor. A model of that list of Linux was tried in 10 million random worlds, and no copy took another order.
      </div>
    </SceneWindow>
  );
}
