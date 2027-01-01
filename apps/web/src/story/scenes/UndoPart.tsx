"use client";

import React, { useState } from "react";
import type { HealRun } from "../../data/live-evidence";
import { count, runNumber, seconds } from "../../lib/format";

const sum = (x: number[]) => x.reduce((a, b) => a + b, 0);

/** A value that somebody changed from inside the machine: which points have it, and how it is undone. */
export function UndoPart({ run }: { run: HealRun }) {
  const [which, setWhich] = useState(0);
  const [undone, setUndone] = useState(false);
  const round = run.rounds[which]!;
  const [from, to] = [round.seen[0]!.since_change_ms, round.seen.at(-1)!.since_change_ms];
  const place = (ms: number) => `${(100 * (ms - from)) / (to - from)}%`;
  const clean = round.seen.filter((one) => !one.changed).at(-1)!;

  return (
    <>
      <div className="sc-head">
        <button type="button" className="btn btn-sm" onClick={() => setUndone(!undone)}>
          {undone ? "Show it as it was" : "Undo the change"}
        </button>
        <div className="segmented" role="tablist" aria-label="Recorded changes">
          {run.rounds.map((_, i) => (
            <button key={i} type="button" data-active={i === which} onClick={() => (setWhich(i), setUndone(false))}>
              {i + 1}
            </button>
          ))}
        </div>
      </div>
      <div className="tc-card ud-card">
        <span className="s-label">{undone ? "After twincut heal" : "What twincut audit saw"}</span>
        <div className="ud-line">
          <i className="ud-good" style={{ width: undone ? "100%" : place(0) }} />
          <b className={undone ? "ud-change is-gone" : "ud-change"} style={{ left: place(0) }} />
          {round.seen.map((one) => (
            <i key={one.since_change_ms} className={`ud-point ${one.changed ? "is-changed" : ""} ${undone && one.changed ? "is-gone" : ""}`} style={{ left: place(one.since_change_ms) }} />
          ))}
        </div>
        <ul className="ud-key">
          <li><i className="ud-point" /> a copy as it should be</li>
          <li><i className="ud-point is-changed" /> a copy with the changed value</li>
          <li><b className="ud-change" /> the change</li>
        </ul>
        <p className="sv-said" aria-live="polite">
          {undone
            ? `A machine from ${seconds(-clean.since_change_ms, 1)} before the change heard all ${count(round.requests_since)} requests since, and took the other one's place. The value is the old one again.`
            : `Somebody set a balance to 1,000,000 from a shell in the machine. No request shows it. ${round.looks} copies of ${round.points} points show when it was.`}
        </p>
      </div>
      <div className="sc-kpis">
        {[
          [seconds(round.audit_ms), `to see it, and that it was within these ${seconds(round.between_ms)}`],
          [seconds(round.heal_ms), "to undo it"],
          [`${count(round.pause_ms)} ms`, "in which nobody was let in"],
          [String(run.verdict.forgotten ?? 0), `lost of ${count(run.verdict.acknowledged_writes)} confirmed writes`],
        ].map(([n, what]) => (
          <div key={what} className="tc-card">
            <strong>{n}</strong>
            <span>{what}</span>
          </div>
        ))}
      </div>
      <div className="sc-note">
        {run.rounds.length} recorded changes on Virtax (run {runNumber(run.run)}) under {run.verdict.connections} busy clients, {count(sum(run.rounds.map((r) => r.requests_since)))} requests since in all. None of
        them lost its connection. When a client has read the changed value already, <code>heal</code> refuses, and the machine
        goes on as it is.
      </div>
    </>
  );
}
