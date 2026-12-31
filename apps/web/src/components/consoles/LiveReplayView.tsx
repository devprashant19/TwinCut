"use client";

import React, { useEffect, useState } from "react";
import { Pause, Play, RotateCcw } from "lucide-react";
import { LIVE_EVIDENCE } from "../../data/live-evidence";

/** `seen` is false while it is out of sight, and then it stands still. */
export function LiveReplayView({ compact = false, seen = true }: { compact?: boolean; seen?: boolean }) {
  const scenes = LIVE_EVIDENCE.tour.scenes;
  const [sceneIdx, setSceneIdx] = useState(0);
  const [cursor, setCursor] = useState(14);
  const [playing, setPlaying] = useState(true);

  const scene = scenes[sceneIdx] ?? scenes[0]!;
  const maxCursor = scene.lines.length;

  useEffect(() => {
    if (!playing || !seen) return;
    const t = setInterval(() => {
      setCursor((c) => (c >= maxCursor ? 1 : c + 1));
    }, 320);
    return () => clearInterval(t);
  }, [playing, seen, maxCursor, sceneIdx]);

  const visible = scene.lines.slice(Math.max(0, cursor - (compact ? 7 : 12)), cursor);

  return (
    <div style={{ display: "grid", gap: 14 }}>
      <div style={{ display: "flex", flexWrap: "wrap", justifyContent: "space-between", alignItems: "center", gap: 10, minWidth: 0 }}>
        <div style={{ minWidth: 0 }}>
          <span className="s-label">RECORDED CLUSTER TOUR REPLAY · evidence/live/tour.json</span>
          <h2 className="s-display" style={{ fontSize: compact ? "clamp(20px, 4.2vw, 22px)" : "clamp(22px, 4.2vw, 32px)", marginTop: 4 }}>
            Watch Live Recoveries Stream Line-by-Line
          </h2>
        </div>
        <div className="segmented">
          {scenes.map((s, i) => (
            <button
              key={s.name}
              type="button"
              data-active={sceneIdx === i}
              onClick={() => {
                setSceneIdx(i);
                setCursor(6);
                setPlaying(true);
              }}
            >
              Scene {i + 1}
            </button>
          ))}
        </div>
      </div>

      <div className="tc-card" style={{ display: "grid", gap: 10 }}>
        <div style={{ display: "flex", flexWrap: "wrap", justifyContent: "space-between", gap: 8, alignItems: "center" }}>
          <div style={{ fontFamily: "var(--font-mono)", fontSize: 12, color: "var(--tc-cyan)" }}>
            {scene.name} · {cursor}/{maxCursor} sampled ({scene.totalLines} raw events)
          </div>
          <div style={{ display: "flex", gap: 8 }}>
            <button type="button" className="btn btn-sm" onClick={() => setPlaying((v) => !v)}>
              {playing ? <Pause size={13} /> : <Play size={13} />}
              {playing ? "Pause" : "Play"}
            </button>
            <button type="button" className="btn btn-sm" onClick={() => { setCursor(1); setPlaying(true); }}>
              <RotateCcw size={13} />
              Restart
            </button>
          </div>
        </div>

        <div
          style={{
            borderRadius: 10,
            background: "#02090c",
            border: "1px solid rgba(28,232,255,0.16)",
            padding: 12,
            display: "grid",
            gap: 6,
            fontFamily: "var(--font-mono)",
            fontSize: 12,
            minHeight: compact ? 180 : 260,
            alignContent: "start",
          }}
        >
          {visible.map((ln, idx) => {
            const color =
              ln.who === "keeper"
                ? "#1CE8FF"
                : ln.who === "operator"
                  ? "#FF4D6D"
                  : ln.who === "client"
                    ? "#39FF88"
                    : "#FFB020";
            return (
              <div key={`${ln.offsetMs}-${idx}`} style={{ display: "grid", gridTemplateColumns: "68px 82px 1fr", gap: 8 }}>
                <span style={{ color: "var(--text-3)" }}>+{(ln.offsetMs / 1000).toFixed(2)}s</span>
                <span style={{ color, fontWeight: 600 }}>{ln.who}</span>
                <span style={{ color: "#ecfff9", overflowWrap: "anywhere" }}>{ln.text}</span>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
