"use client";

import React, { useEffect, useState } from "react";
import { LIVE_EVIDENCE } from "../../data/live-evidence";
import { count, runNumber, seconds } from "../../lib/format";
import { SceneWindow } from "./SceneWindow";
import { UndoPart } from "./UndoPart";

const { past, heal } = LIVE_EVIDENCE;

/** Three machines look at a quarter, half and three quarters of what is left. So a quarter is left after each time. */
function steps(inputs: number): number[] {
  const left = [inputs];
  while (left.at(-1)! > 1) left.push(Math.max(1, Math.round(left.at(-1)! / (past.beside + 1))));
  return left;
}

const width = (left: number, all: number) => `${4 + (96 * Math.log(left)) / Math.log(all)}%`;

/** How one request is found among all that came in since the oldest point. `still` shows all steps at once. */
export function PastScene({ seen, still }: { seen: boolean; still: boolean }) {
  const [inside, setInside] = useState(false);
  const [which, setWhich] = useState(past.rounds.length - 1);
  const [shown, setShown] = useState(1);
  const run = past.rounds[which]!;
  const left = steps(run.inputs);
  const found = still || shown >= left.length;

  useEffect(() => {
    if (!seen || found) return;
    const next = window.setTimeout(() => setShown((s) => s + 1), 380);
    return () => window.clearTimeout(next);
  }, [seen, shown, found]);

  return (
    <SceneWindow
      label={inside ? "TWINCUT AUDIT · TWINCUT HEAL" : "TWINCUT SCENE · TWINCUT BISECT"}
      title="Ask any moment of the past"
      url={inside ? "twincut heal redis -- redis-cli get balance" : "twincut bisect redis -- redis-cli get stock"}
      text={
        <>
          <p className="s-body">
            A point and the log together are every moment since. <code>twincut scene</code> makes one of them come true again,
            in a machine of its own that reaches nobody, with its connections open.
          </p>
          <p className="s-body">
            <code>twincut bisect</code> looks at many of them, three machines at a time, until it has the one request after
            which your check fails. The machine that your clients use is not touched.
          </p>
          <p className="s-body">
            When no request did it, <code>twincut audit</code> finds out since when, and <code>twincut heal</code> undoes that
            and nothing else. Nobody is disconnected.
          </p>
        </>
      }
    >
      <div className="segmented ud-mode" role="tablist" aria-label="What broke it">
        <button type="button" data-active={!inside} onClick={() => setInside(false)}>A request broke it</button>
        <button type="button" data-active={inside} onClick={() => setInside(true)}>No request did</button>
      </div>
      {inside ? (
        <UndoPart run={heal} />
      ) : (
        <>
          <div className="sc-head">
            <span>One request among</span>
            <div className="segmented" role="tablist" aria-label="Recorded searches">
              {past.rounds.map((r, i) => (
                <button key={r.place} type="button" data-active={i === which} onClick={() => (setWhich(i), setShown(1))}>
                  {count(r.inputs)}
                </button>
              ))}
            </div>
          </div>
          <ol className="ps-steps" aria-label="How many requests are left after each step">
            {left.map((n, i) => (
              <li key={i} className={`${still || i < shown ? "is-on" : ""} ${n === 1 ? "is-found" : ""}`}>
                <span className="ps-bar" style={{ width: width(n, run.inputs) }} />
                <span className="ps-n">{n === 1 ? "the one" : i === 0 ? count(n) : `about ${count(n)}`}</span>
              </li>
            ))}
          </ol>
          <div className="sc-kpis">
            {[
              [count(run.inputs), "requests it could have been"],
              [String(run.looks), "machines started and asked"],
              [seconds(run.took_ms), "until it was found"],
              [`${count(run.scene.played ?? 0)} ms`, "to open one moment"],
            ].map(([n, what]) => (
              <div key={what} className="tc-card">
                <strong>{n}</strong>
                <span>{what}</span>
              </div>
            ))}
          </div>
          <div className="sc-note">
            Each bar is a quarter of the one above it, on a logarithmic scale. {past.rounds.length} recorded searches on Virtax (run {runNumber(past.run)}), each for a request that we had hidden among those of{" "}
            {past.verdict.connections} busy clients. All {past.rounds.length} found the right one. The clients were answered meanwhile, {count(past.answers_per_second)} times a
            second, and none waited longer than {seconds(past.verdict.longest_wait_s * 1000, 2)}.
          </div>
        </>
      )}
    </SceneWindow>
  );
}
