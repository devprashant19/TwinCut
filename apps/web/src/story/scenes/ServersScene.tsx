"use client";

import React, { useEffect, useState } from "react";
import { LIVE_EVIDENCE } from "../../data/live-evidence";
import { count, runNumber, seconds } from "../../lib/format";
import { SceneWindow } from "./SceneWindow";

const { gates, inside } = LIVE_EVIDENCE;

type Server = "one" | "two";
const OTHER: Record<Server, Server> = { one: "two", two: "one" };

/** `lost` is gone and nothing has its place yet. `back` is when the other server has everything. */
type Phase = "whole" | "lost" | "back";
interface Now {
  /** The server that the machine is on, and the gate. */
  main: Server;
  lost: Server | undefined;
  phase: Phase;
}

/** How long the drawing takes for each step. The real times are in the table under it. */
const STEP_MS = { lost: 1500, back: 1800 };

const losses = [...gates.rounds, ...inside.rounds].map((r) => r.back_ms);
const told = gates.verdict.acknowledged_writes + inside.verdict.acknowledged_writes;
const broken = gates.verdict.breaks + inside.verdict.breaks;
const gone = (gates.verdict.forgotten ?? 0) + (inside.verdict.forgotten ?? 0);
const doubled = gates.verdict.doubled + inside.verdict.doubled;

function partsOn(server: Server, { main, lost, phase }: Now): { what: string; state: "on" | "spare" | "new" | "gone" }[] {
  const first = server === main;
  if (server === lost) return ["Your machine", "The gate", "The keeper"].map((what, i) => ({ what: first ? what : ["The log, again", "A second keeper"][i] ?? "", state: "gone" as const })).filter((p) => p.what);
  if (!lost) return first ? ["Your machine", "The gate", "The keeper"].map((what) => ({ what, state: "on" as const })) : ["The log, again", "A second keeper"].map((what) => ({ what, state: "spare" as const }));
  if (first) return ["Your machine", "The gate", "The keeper"].map((what) => ({ what, state: "on" as const }));
  return phase === "lost"
    ? ["The log, again", "A second keeper"].map((what) => ({ what, state: "spare" as const }))
    : [
        { what: "A copy of your machine", state: "new" as const },
        { what: "The next gate", state: "new" as const },
        { what: "The second keeper", state: "new" as const },
      ];
}

/** Three servers, and a button that takes one away. */
export function ServersScene() {
  const [now, setNow] = useState<Now>({ main: "one", lost: undefined, phase: "whole" });

  useEffect(() => {
    if (!now.lost) return;
    const next = window.setTimeout(
      () => setNow(({ main, lost, phase }) => (phase === "lost" ? { main, lost, phase: "back" } : { main: lost === main ? OTHER[main] : main, lost: undefined, phase: "whole" })),
      now.phase === "lost" ? STEP_MS.lost : STEP_MS.back,
    );
    return () => window.clearTimeout(next);
  }, [now]);

  const waits = now.lost === now.main && now.phase === "lost";
  const said = !now.lost
    ? "Everything that is needed to go on is on two servers."
    : now.lost !== now.main
      ? now.phase === "lost"
        ? "The gate may not promise anything without the second log. Clients wait for a moment, and then it goes on alone."
        : "The machine was never away. A new second log and a new second keeper are made."
      : now.phase === "lost"
        ? "The machine, its gate and its keeper are gone at once. The second keeper notices, and the log is still there."
        : "The next gate has the old address and the same connections. The copy has caught up, and clients get their answers.";

  return (
    <SceneWindow
      label="WITH --MIRROR --IN-CLUSTER"
      title="Take away a server"
      url="twincut keep redis --port 6379 --mirror --in-cluster"
      text={
        <>
          <p className="s-body">
            TwinCut is not a new thing that can fail instead. The gate writes its log to another server before it promises
            anything, and two keepers in the cluster look after each other.
          </p>
          <p className="s-body">Press a button and see what goes on where.</p>
        </>
      }
    >
      <div className="sv-row">
        {(["one", "two"] as const).map((server) => (
          <div key={server} className={`tc-card sv-box ${now.lost === server ? "is-lost" : ""}`}>
            <div className="sv-head">
              <span className="s-label">Server {server}</span>
              <button type="button" className="btn btn-sm" disabled={now.lost !== undefined} onClick={() => setNow({ ...now, lost: server, phase: "lost" })}>
                {now.lost === server ? "Lost" : "Take it away"}
              </button>
            </div>
            <ul className="sv-parts">
              {partsOn(server, now).map(({ what, state }) => (
                <li key={what} className={`sv-part is-${state}`}>{what}</li>
              ))}
            </ul>
          </div>
        ))}
        <div className="tc-card sv-box">
          <div className="sv-head">
            <span className="s-label">Elsewhere</span>
          </div>
          <ul className="sv-parts">
            <li className={`sv-part ${waits ? "is-waiting" : "is-on"}`}>Clients {waits ? "wait" : "are connected"}</li>
          </ul>
        </div>
      </div>
      <p className="sv-said" aria-live="polite">{said}</p>
      <div className="tc-card" style={{ padding: 14 }}>
        <table className="tc-matrix tc-fits sc-table">
          <thead>
            <tr>
              <th>Measured on Virtax</th>
              <th>Gate&apos;s server lost</th>
              <th>Either server lost</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td>Losses</td>
              <td className="mono">{gates.rounds.length}</td>
              <td className="mono">{inside.rounds.length}</td>
            </tr>
            <tr>
              <td>Answers again after</td>
              {[gates, inside].map((r) => (
                <td key={r.run} className="mono">{seconds(Math.min(...r.rounds.map((x) => x.back_ms)))} to {seconds(Math.max(...r.rounds.map((x) => x.back_ms)))}</td>
              ))}
            </tr>
            <tr>
              <td>Writes told, gone, doubled</td>
              {[gates, inside].map((r) => (
                <td key={r.run} className="mono" style={{ color: "var(--tc-neon)" }}>{count(r.verdict.acknowledged_writes)}, {r.verdict.forgotten}, {r.verdict.doubled}</td>
              ))}
            </tr>
            <tr>
              <td>Connections broken</td>
              {[gates, inside].map((r) => (
                <td key={r.run} className="mono" style={{ color: "var(--tc-neon)" }}>{r.verdict.breaks} of {r.verdict.connections}</td>
              ))}
            </tr>
          </tbody>
        </table>
      </div>
      <div className="sc-note">
        The drawing is faster than it is. Most of the real time is Virtax making sure that the server is dead: {gates.dead_after_s} s without
        a sign of life in these clusters, whose servers were containers on one computer ({gates.run === inside.run ? `run ${runNumber(gates.run)}` : `runs ${runNumber(gates.run)} and ${runNumber(inside.run)}`}).
      </div>
    </SceneWindow>
  );
}

/** For the questions at the end of the page. */
export const SERVERS = { losses: losses.length, longest_ms: Math.max(...losses), told, gone, doubled, broken };
