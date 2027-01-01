"use client";

import React, { useEffect, useState } from "react";
import { LIVE_EVIDENCE, type StepInRun } from "../../data/live-evidence";
import { count, runNumber, seconds } from "../../lib/format";
import { SceneWindow } from "./SceneWindow";

const { stepIn } = LIVE_EVIDENCE;

type Phase = "before" | "halted" | "in";
/** How long the drawing takes for a step that the bar under it shows at its real length. */
const HALT_MS = 1600;

/** Each step of the pause, and the last thing in the evidence that belongs to it. */
const STEPS = [
  { what: "Nothing goes in or out", until: ["halted"], tone: "var(--text-3)" },
  { what: "A point is taken", until: ["taken"], tone: "var(--tc-cyan)" },
  { what: "The address is free", until: ["copied", "cleared"], tone: "var(--s-warn)" },
  { what: "The gate and the copy start", until: ["started", "masked", "gate"], tone: "var(--tc-sky)" },
  { what: "Both kernels say how far they are", until: ["asked"], tone: "var(--tc-neon)" },
] as const;

function partsOf({ stepped_in: { took } }: StepInRun) {
  let from = 0;
  return STEPS.map(({ what, until, tone }) => {
    const to = Math.max(from, ...until.map((name) => took[name] ?? 0));
    const ms = to - from;
    from = to;
    return { what, tone, ms };
  });
}

const nameOf = (r: StepInRun) => (r.mirror ? "--mirror" : r.turns === "queued" ? "--turns queued" : "as it comes");
const sum = (of: (r: StepInRun) => number) => stepIn.reduce((all, r) => all + of(r), 0);
const longest = Math.max(...stepIn.map((r) => r.stepped_in.watched.longest_wait_ms));

/** A gate takes the address of a machine that is in use, and nobody has to connect again. */
export function StepInScene() {
  const [phase, setPhase] = useState<Phase>("before");
  const [which, setWhich] = useState(0);
  const run = stepIn[which]!;
  const parts = partsOf(run);
  const all = parts.reduce((ms, p) => ms + p.ms, 0);

  useEffect(() => {
    if (phase !== "halted") return;
    const next = window.setTimeout(() => setPhase("in"), HALT_MS);
    return () => window.clearTimeout(next);
  }, [phase]);

  const places: { label: string; part: string; state: string }[] = [
    { label: "Clients", part: phase === "halted" ? "wait" : phase === "in" ? "have the same connections" : "are connected", state: phase === "halted" ? "waiting" : "on" },
    { label: "The address they know", part: phase === "in" ? "The gate" : phase === "halted" ? "Your machine, halted" : "Your machine", state: phase === "in" ? "new" : phase === "halted" ? "waiting" : "on" },
    { label: "Behind it", part: phase === "in" ? "Your machine, from the point" : "Nothing yet", state: phase === "in" ? "new" : "spare" },
  ];

  return (
    <SceneWindow
      label="WITH --IN-PLACE"
      title="Step in while it is busy"
      url="twincut keep redis --port 6379 --in-place"
      text={
        <>
          <p className="s-body">
            Your machine may be in use already. The gate takes its address, and nobody has to connect again or learn a new
            one.
          </p>
          <p className="s-body">
            It asks the two kernels of every open connection how far they are, builds its own two ends in between, and begins
            its log there. <code>twincut unkeep</code> gives the address back.
          </p>
        </>
      }
    >
      <div className="sc-head">
        <button type="button" className="btn btn-sm" disabled={phase === "halted"} onClick={() => setPhase(phase === "before" ? "halted" : "before")}>
          {phase === "before" ? "Put the gate in" : phase === "halted" ? "Stepping in" : "Start over"}
        </button>
      </div>
      <div className="sv-row">
        {places.map(({ label, part, state }) => (
          <div key={label} className="tc-card sv-box si-box">
            <span className="s-label">{label}</span>
            <ul className="sv-parts">
              <li className={`sv-part is-${state}`}>{part}</li>
            </ul>
          </div>
        ))}
      </div>
      <div className="tc-card" style={{ padding: 14, display: "grid", gridTemplateColumns: "minmax(0, 1fr)", gap: 10 }}>
        <div className="sc-head">
          <span>{seconds(all, 2)} in which clients waited, in a run with</span>
          <div className="segmented" role="tablist" aria-label="Recorded runs">
            {stepIn.map((r, i) => (
              <button key={nameOf(r)} type="button" data-active={i === which} onClick={() => setWhich(i)}>{nameOf(r)}</button>
            ))}
          </div>
        </div>
        <div className="si-bar" aria-hidden="true">
          {parts.map((p) => (
            <i key={p.what} style={{ width: `${(100 * p.ms) / all}%`, background: p.tone }} />
          ))}
        </div>
        <ol className="si-steps">
          {parts.map((p) => (
            <li key={p.what}>
              <i style={{ background: p.tone }} />
              <span>{p.what}</span>
              <b className="mono">{count(p.ms)} ms</b>
            </li>
          ))}
        </ol>
      </div>
      <div className="sc-kpis">
        {[
          [`${sum((r) => r.stepped_in.met)} of ${sum((r) => r.stepped_in.met + r.stepped_in.passing)}`, "open connections taken over"],
          [String(sum((r) => r.verdict.breaks)), `broken, also in ${sum((r) => r.recovered)} losses after that`],
          [String(sum((r) => r.verdict.forgotten ?? 0)), `gone of ${count(sum((r) => r.verdict.acknowledged_writes))} writes told`],
          [seconds(longest, 1), "was the longest that a client waited while it stepped in"],
        ].map(([n, what]) => (
          <div key={what} className="tc-card">
            <strong>{n}</strong>
            <span>{what}</span>
          </div>
        ))}
      </div>
      <div className="sc-note">
        {stepIn.length} recorded runs on Virtax with Redis and nine busy clients (run {[...new Set(stepIn.map((r) => runNumber(r.run)))].join(", ")}). Connections that your
        machine made itself begin anew.
      </div>
    </SceneWindow>
  );
}
