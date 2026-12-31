"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Line, Scene } from "./facts";

const SILENCE_MS = 250;
const seconds = (ms: number) => (ms / 1000).toFixed(1);
const isClient = (l: Line) => l.who === "client";

/** What a line is about, which gives it its colour. */
function tone(l: Line): string {
  if (l.text.startsWith("LOST")) return "lost";
  if (l.text.startsWith("BACK")) return "back";
  if (l.text.startsWith("TAKEN OUT")) return "ask";
  if (l.who === "operator" || l.who === "stranger") return "typed";
  if (l.who === "keeper") return "quiet";
  return "answer";
}

function markOf(l: Line): string | null {
  if (l.who === "operator" && /sysrq|kill -9|stopped by force|FLUSHALL$/.test(l.text)) return "lost";
  if (l.who === "stranger" && l.text.startsWith("DEBUG")) return "lost";
  return l.text.startsWith("BACK") ? "back" : null;
}

/** Plays what a test on Virtax wrote down, with the pauses it had. Nothing is made up here. */
export function Player({ scenes, run }: { scenes: Scene[]; run: string }) {
  const [at, setAt] = useState(0);
  const [time, setTime] = useState(0);
  const [playing, setPlaying] = useState(false);
  const scene = scenes[at]!;
  const last = useRef<number | null>(null);

  useEffect(() => {
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) setTime(scenes[0]!.length);
    else setPlaying(true);
  }, [scenes]);

  useEffect(() => {
    if (!playing) return;
    let frame = 0;
    last.current = null;
    const step = (now: number) => {
      const passed = last.current === null ? 0 : now - last.current;
      last.current = now;
      setTime((t) => Math.min(t + passed, scene.length));
      frame = requestAnimationFrame(step);
    };
    frame = requestAnimationFrame(step);
    return () => cancelAnimationFrame(frame);
  }, [playing, scene]);

  useEffect(() => {
    if (time >= scene.length) setPlaying(false);
  }, [time, scene]);

  const show = useCallback((i: number) => {
    setAt(i);
    setTime(0);
    setPlaying(true);
  }, []);

  const answers = useMemo(() => scene.lines.filter(isClient), [scene]);
  const events = useMemo(() => scene.lines.filter((l) => !isClient(l)), [scene]);
  const heard = answers.filter((l) => l.at <= time);
  const said = events.filter((l) => l.at <= time);
  const newest = heard.at(-1);
  const silent = newest && time < answers.at(-1)!.at ? time - newest.at : 0;
  const done = time >= scene.length;

  return (
    <figure className="player">
      <div className="player-tabs" role="group" aria-label="Recorded runs">
        {scenes.map((s, i) => (
          <button key={s.id} type="button" aria-pressed={i === at} onClick={() => show(i)}>
            {s.tab}
          </button>
        ))}
      </div>
      <p className="player-what">{scene.what}</p>

      <div className={answers.length ? "screen two" : "screen"}>
        {answers.length > 0 && (
          <div className="counter" aria-hidden="true">
            <span className="pane-name">what the client hears</span>
            <ol>
              {heard.slice(-6, -1).map((l) => (
                <li key={l.at + l.text}>{l.text}</li>
              ))}
            </ol>
            <strong>{newest?.text ?? "–"}</strong>
            <span className={silent > SILENCE_MS ? "waiting on" : "waiting"}>
              {silent > SILENCE_MS ? `waiting ${seconds(silent)} s` : "connected"}
            </span>
          </div>
        )}
        <div className="log">
          <span className="pane-name">{answers.length ? "what happens to the machine" : "what is typed, answered and lost"}</span>
          <ol>
            {said.slice(-9).map((l) => (
              <li key={`${l.at}${l.text}`} className={tone(l)}>
                <span>{l.who}</span>
                <span>{l.text}</span>
              </li>
            ))}
          </ol>
        </div>
      </div>

      <div className="bar">
        <button type="button" className="play" onClick={() => (done ? show(at) : setPlaying(!playing))}>
          {done ? "Play again" : playing ? "Pause" : "Play"}
        </button>
        <div className="track">
          <svg viewBox="0 0 1000 30" preserveAspectRatio="none" aria-hidden="true">
            {answers.map((l) => (
              <rect key={l.at} x={(l.at / scene.length) * 1000} y={10} width={1.6} height={10} className="tick" />
            ))}
            {events.map((l) => {
              const mark = markOf(l);
              return mark && <rect key={l.at + l.text} x={(l.at / scene.length) * 1000 - 2} y={3} width={4} height={24} className={`mark ${mark}`} />;
            })}
            <rect x={(time / scene.length) * 1000 - 1} y={0} width={2} height={30} className="head" />
          </svg>
          <input
            type="range"
            min={0}
            max={scene.length}
            step={50}
            value={time}
            aria-label="Place in the recording"
            aria-valuetext={`${seconds(time)} of ${seconds(scene.length)} seconds`}
            onChange={(e) => {
              setPlaying(false);
              setTime(Number(e.target.value));
            }}
          />
        </div>
        <span className="clock">
          {seconds(time)} / {seconds(scene.length)} s
        </span>
      </div>
      <figcaption>
        A recording, at the speed it had, of <a href={run}>a test on a Virtax server</a>. Red is where the machine is lost, green where the copy
        takes over.
      </figcaption>
    </figure>
  );
}
