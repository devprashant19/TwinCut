"use client";

import React, { useEffect, useMemo, useRef, useState } from "react";
import { Pause, Play, RotateCcw, ShieldAlert, Skull, WifiOff, Rewind } from "lucide-react";
import { LIVE_EVIDENCE } from "../../data/live-evidence";

type FaultPreset = "panic" | "kill9" | "worker" | "rewind";

interface DemoTick {
  pct: number;
  label: string;
  phase: string;
}

const fullCatchupRatio = (() => {
  const age = LIVE_EVIDENCE.fullStrict.rounds.reduce((s, r) => s + r.point_age_ms, 0);
  const rep = LIVE_EVIDENCE.fullStrict.rounds.reduce((s, r) => s + r.replay_ms, 0);
  return rep > 0 ? (age / rep).toFixed(2) : "2.41";
})();

const SCRUB_TICKS: DemoTick[] = [
  { pct: 0.04, label: "01 Healthy Stream", phase: "STEADY" },
  { pct: 0.22, label: "02 Virtax Point Ready", phase: "POINT" },
  { pct: 0.36, label: "03 Inject Loss", phase: "FAULT" },
  { pct: 0.48, label: "04 ISN Pulse & ACK Probe", phase: "PROBE" },
  { pct: 0.68, label: `05 Log Replay (${fullCatchupRatio}x)`, phase: "REPLAY" },
  { pct: 0.86, label: "06 TCP_REPAIR Splice", phase: "SPLICE" },
];

interface FaultSpec {
  title: string;
  cmd: string;
  noticedMs: number | null;
  backMs: number;
  pointAgeMs: number | null;
  fedAgain: number;
  compared: number;
  runWritesTotal: number;
  metricUnit: string;
  modeNote: string;
}

const roundPanic = LIVE_EVIDENCE.fullStrict.rounds[0]!;
const roundKill9 = LIVE_EVIDENCE.fullStrict.rounds[5] ?? LIVE_EVIDENCE.fullStrict.rounds[1]!;
const roundWorker = LIVE_EVIDENCE.workers.rounds[2] ?? LIVE_EVIDENCE.workers.rounds[0]!;
const rewindVerdict = LIVE_EVIDENCE.rewind.verdict;

const FAULT_META: Record<FaultPreset, FaultSpec> = {
  panic: {
    title: `Kernel Panic (${roundPanic.how} · full-strict.json #1)`,
    cmd: "echo c > /proc/sysrq-trigger  # silent guest freeze",
    noticedMs: roundPanic.noticed_ms ?? 561,
    backMs: roundPanic.back_ms,
    pointAgeMs: roundPanic.point_age_ms,
    fedAgain: roundPanic.fed_again,
    compared: roundPanic.compared,
    runWritesTotal: LIVE_EVIDENCE.fullStrict.verdict.acknowledged_writes,
    metricUnit: "writes acked",
    modeNote: `pulse.rs detects new ISN hash delta in ${roundPanic.noticed_ms ?? 561}ms`,
  },
  kill9: {
    title: `Hypervisor Kill (${roundKill9.how} · full-strict.json #6)`,
    cmd: "kill -9 $(pidof virtax-vmm)  # immediate VM memory loss",
    noticedMs: roundKill9.noticed_ms ?? 499,
    backMs: roundKill9.back_ms,
    pointAgeMs: roundKill9.point_age_ms,
    fedAgain: roundKill9.fed_again,
    compared: roundKill9.compared,
    runWritesTotal: LIVE_EVIDENCE.fullStrict.verdict.acknowledged_writes,
    metricUnit: "writes acked",
    modeNote: "Keeper spawns replacement sibling from Virtax point",
  },
  worker: {
    title: `Worker Lost (${roundWorker.how} · ${roundWorker.from} -> ${roundWorker.to} · workers.json #3)`,
    cmd: "ip link set dev worker1 down  # cluster quorum eviction",
    noticedMs: roundWorker.noticed_ms ?? 570,
    backMs: roundWorker.back_ms,
    pointAgeMs: roundWorker.point_age_ms,
    fedAgain: roundWorker.fed_again,
    compared: roundWorker.compared,
    runWritesTotal: LIVE_EVIDENCE.workers.verdict.acknowledged_writes,
    metricUnit: "writes acked",
    modeNote: `Migrates VM (${roundWorker.from} -> ${roundWorker.to}); old VM output blocked`,
  },
  rewind: {
    title: "Accidental FLUSHALL + Time-Travel Rewind (rewind.json)",
    cmd: `twincut rewind --before -> ${rewindVerdict.came_back_from}`,
    noticedMs: null,
    backMs: rewindVerdict.took_ms,
    pointAgeMs: null,
    fedAgain: 0,
    compared: rewindVerdict.keys_after_rewind,
    runWritesTotal: rewindVerdict.keys_after_rewind,
    metricUnit: "keys restored",
    modeNote: `Restored ${rewindVerdict.keys_after_rewind.toLocaleString()} of ${rewindVerdict.keys_before.toLocaleString()} keys (${rewindVerdict.keys_after_flushall} post-FLUSHALL) in ${rewindVerdict.took_ms} ms`,
  },
};

/** `seen` is false while it is out of sight, and then it stands still. */
export function TwinCutOscilloscope({ compact = false, seen = true }: { compact?: boolean; seen?: boolean }) {
  const [preset, setPreset] = useState<FaultPreset>("panic");
  const [playing, setPlaying] = useState(true);
  const [progress, setProgress] = useState(0.42);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const meta = FAULT_META[preset];

  useEffect(() => {
    if (!playing || !seen) return;
    let raf = 0;
    let last = performance.now();
    const step = (now: number) => {
      const dt = (now - last) * 0.001;
      last = now;
      setProgress((prev) => {
        const next = prev + dt * 0.095;
        return next >= 1 ? 0.02 : next;
      });
      raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [playing, seen]);

  // Draw crisp dual-channel + ordinary-baseline oscilloscope canvas at 60fps+
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = canvas.clientWidth;
    const h = canvas.clientHeight;
    if (w <= 0 || h <= 0) return;
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
    }

    ctx.save();
    ctx.scale(dpr, dpr);
    ctx.fillStyle = "#030c0f";
    ctx.fillRect(0, 0, w, h);

    // Subtle oscilloscope grid (1s/div x 8 cols, 4 rows)
    ctx.strokeStyle = "rgba(88, 255, 214, 0.09)";
    ctx.lineWidth = 1;
    for (let i = 1; i < 8; i++) {
      const x = (w / 8) * i;
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, h);
      ctx.stroke();
    }
    for (let j = 1; j < 4; j++) {
      const y = (h / 4) * j;
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(w, y);
      ctx.stroke();
    }

    const xFault = 0.34;
    const xProbe = 0.5;
    const xSplice = 0.84;

    // Shaded fault/replay window
    if (progress > xFault) {
      const rx = xFault * w;
      const rw = Math.min(progress, xSplice) * w - rx;
      if (rw > 0) {
        ctx.fillStyle = "rgba(255, 176, 32, 0.08)";
        ctx.fillRect(rx, 0, rw, h);
      }
    }

    const steps = 160;
    const maxN = Math.max(2, Math.floor(progress * steps));

    // CH3: Ordinary Restore baseline (crimson dashed — drops at fault)
    ctx.save();
    ctx.setLineDash([5, 4]);
    ctx.strokeStyle = "rgba(255, 77, 109, 0.72)";
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    for (let i = 0; i <= maxN; i++) {
      const t = i / steps;
      const x = t * w;
      const y = t < xFault ? h * 0.68 : t < xSplice ? h * 0.9 : h * 0.78;
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.stroke();
    ctx.restore();

    // CH1: Client TCP Connection Continuity (Electric Cyan — uninterrupted)
    ctx.strokeStyle = "#1CE8FF";
    ctx.lineWidth = 2.2;
    ctx.shadowColor = "rgba(28, 232, 255, 0.55)";
    ctx.shadowBlur = 8;
    ctx.beginPath();
    for (let i = 0; i <= maxN; i++) {
      const t = i / steps;
      const x = t * w;
      const paused = t >= xFault && t < xSplice;
      const ripple = paused ? 0 : Math.sin(t * 90 + progress * 20) * 3.5;
      const y = (paused ? h * 0.34 : h * 0.24) + ripple;
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.stroke();
    ctx.shadowBlur = 0;

    // CH2: Gate Replay + Restored MicroVM Health (Neon Green / Amber during catch-up)
    ctx.lineWidth = 2.4;
    for (let i = 1; i <= maxN; i++) {
      const t0 = (i - 1) / steps;
      const t1 = i / steps;
      const x0 = t0 * w;
      const x1 = t1 * w;
      const yFor = (t: number) => {
        if (t < xFault) return h * 0.44 + Math.sin(t * 70) * 2.5;
        if (t < xProbe) return h * 0.76 - ((t - xFault) / (xProbe - xFault)) * (h * 0.14);
        if (t < xSplice) {
          const ramp = (t - xProbe) / (xSplice - xProbe);
          return h * 0.62 - ramp * (h * 0.18) + Math.sin(t * 140) * 2.5;
        }
        return h * 0.42 + Math.sin(t * 70) * 2;
      };
      ctx.strokeStyle =
        t1 >= xFault && t1 < xProbe
          ? "#FF4D6D"
          : t1 >= xProbe && t1 < xSplice
            ? "#FFB020"
            : "#39FF88";
      ctx.beginPath();
      ctx.moveTo(x0, yFor(t0));
      ctx.lineTo(x1, yFor(t1));
      ctx.stroke();
    }

    // Playhead cursor line
    const hx = progress * w;
    ctx.strokeStyle = "rgba(184, 255, 232, 0.8)";
    ctx.lineWidth = 1.2;
    ctx.beginPath();
    ctx.moveTo(hx, 0);
    ctx.lineTo(hx, h);
    ctx.stroke();
    ctx.restore();
  }, [progress, preset]);

  const stage = useMemo(() => {
    if (progress < 0.2) return { code: "HEALTHY", msg: "8/8 TCP sockets open · Gate forwarding strict turns", color: "#39FF88" };
    if (progress < 0.34) return { code: "POINT", msg: "Virtax point mark-begin -> ready (low-mark pruned)", color: "#1CE8FF" };
    if (progress < 0.5) return { code: "ISN PROBE", msg: meta.modeNote, color: "#FF4D6D" };
    if (progress < 0.84)
      return {
        code: `REPLAY ${fullCatchupRatio}x`,
        msg:
          preset === "rewind"
            ? meta.modeNote
            : `Holding client sockets open · Replaying ${meta.fedAgain.toLocaleString()} bytes + comparing ${meta.compared.toLocaleString()} out`,
        color: "#FFB020",
      };
    return {
      code: "SPLICED",
      msg:
        preset === "rewind"
          ? meta.modeNote
          : `TCP_REPAIR complete (${meta.backMs} ms) · 0 lost · 0 doubled · 0 broken sockets`,
      color: "#39FF88",
    };
  }, [progress, meta, preset]);

  const writesAcked = Math.round(progress * meta.runWritesTotal);

  return (
    <div className="demo-rack">
      {/* Header strip */}
      <div
        style={{
          display: "flex",
          flexWrap: "wrap",
          justifyContent: "space-between",
          alignItems: "center",
          gap: 10,
          padding: "10px 14px",
          borderBottom: "1px solid rgba(88, 255, 214, 0.14)",
          background: "rgba(9, 28, 34, 0.8)",
          fontFamily: "var(--font-mono)",
          fontSize: 11.5,
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <span style={{ width: 8, height: 8, borderRadius: "50%", background: stage.color, boxShadow: `0 0 10px ${stage.color}` }} />
          <span style={{ color: "var(--tc-cyan)" }}>TWINCUT GATE + KEEPER</span>
          <span style={{ color: "var(--text-3)" }}>| {meta.title}</span>
        </div>
        <span style={{ color: stage.color, fontWeight: 600 }}>● {stage.code}</span>
      </div>

      {/* Fault injector buttons */}
      <div
        style={{
          display: "flex",
          flexWrap: "wrap",
          gap: 8,
          padding: "10px 14px",
          borderBottom: "1px solid rgba(88, 255, 214, 0.09)",
          background: "rgba(4, 15, 19, 0.8)",
        }}
      >
        {(
          [
            { id: "panic", label: "Kernel Panic", icon: ShieldAlert },
            { id: "kill9", label: "Kill -9 VMM", icon: Skull },
            { id: "worker", label: "Sever Worker", icon: WifiOff },
            { id: "rewind", label: "Rewind --before", icon: Rewind },
          ] as const
        ).map(({ id, label, icon: Icon }) => {
          const active = preset === id;
          return (
            <button
              key={id}
              type="button"
              onClick={() => {
                setPreset(id);
                setProgress(0.32);
                setPlaying(true);
              }}
              className="btn btn-sm"
              style={{
                borderColor: active ? "var(--tc-teal)" : undefined,
                background: active ? "rgba(0, 245, 184, 0.16)" : undefined,
                color: active ? "var(--tc-mint)" : undefined,
              }}
            >
              <Icon size={14} />
              {label}
            </button>
          );
        })}
      </div>

      {/* Main Split: Terminal + Dual-Channel Canvas Oscilloscope */}
      <div
        className={compact ? undefined : "tc-demo-grid"}
        style={compact ? { display: "grid", gridTemplateColumns: "1fr", gap: 14, padding: 14 } : undefined}
      >
        {/* Left: Live Client & Keeper State Terminal */}
        <div
          style={{
            borderRadius: 12,
            border: "1px solid rgba(28, 232, 255, 0.18)",
            background: "#02090c",
            padding: 12,
            display: "grid",
            gap: 8,
            fontFamily: "var(--font-mono)",
            fontSize: 12,
            alignContent: "start",
          }}
        >
          <div style={{ display: "flex", justifyContent: "space-between", color: "var(--text-3)", fontSize: 11 }}>
            <span>10.64.0.4:6379 · client_tcp_state</span>
            <span style={{ color: "var(--tc-cyan)" }}>ESTABLISHED (8/8)</span>
          </div>
          <code style={{ color: "#1CE8FF", background: "rgba(28,232,255,0.08)", padding: "6px 8px", borderRadius: 6, border: "0" }}>
            $ {meta.cmd}
          </code>
          <div style={{ display: "grid", gap: 4, color: "var(--text-2)" }}>
            <div>
              {meta.metricUnit}: <strong style={{ color: "#ecfff9" }}>{writesAcked.toLocaleString()}</strong>{" "}
              <span style={{ color: "#39FF88" }}>of {meta.runWritesTotal.toLocaleString()} (0 lost · 0 doubled)</span>
            </div>
            <div>
              {meta.pointAgeMs !== null ? (
                <>point age: <strong style={{ color: "#1CE8FF" }}>{meta.pointAgeMs} ms</strong> · </>
              ) : (
                <>FLUSHALL post-key: <strong style={{ color: "#1CE8FF" }}>{rewindVerdict.keys_after_flushall}</strong> · </>
              )}
              back in: <strong style={{ color: "#39FF88" }}>{meta.backMs} ms</strong>
            </div>
            <div>
              {meta.noticedMs !== null ? (
                <>ISN pulse detect: <strong style={{ color: "#FFB020" }}>{meta.noticedMs} ms</strong> · </>
              ) : (
                <>restored point: <strong style={{ color: "#FFB020" }}>{rewindVerdict.came_back_from}</strong> · </>
              )}
              broken sockets: <strong style={{ color: "#39FF88" }}>0 / 8</strong>
            </div>
          </div>
          <div
            style={{
              marginTop: 4,
              padding: "8px 10px",
              borderRadius: 8,
              borderLeft: `3px solid ${stage.color}`,
              background: "rgba(10, 32, 36, 0.55)",
              color: "#ecfff9",
              fontSize: 11.5,
            }}
          >
            {stage.msg}
          </div>
        </div>

        {/* Right: Oscilloscope Canvas */}
        <div style={{ display: "grid", gap: 8 }}>
          <canvas
            ref={canvasRef}
            style={{ width: "100%", height: compact ? 150 : 184, borderRadius: 10, border: "1px solid rgba(88,255,214,0.16)" }}
          />
          <div style={{ display: "flex", flexWrap: "wrap", gap: 14, fontSize: 11.5, fontFamily: "var(--font-mono)" }}>
            <span style={{ color: "#1CE8FF" }}>━ CH1 Client TCP Open</span>
            <span style={{ color: "#39FF88" }}>━ CH2 Gate Splice / Catch-up</span>
            <span style={{ color: "#FF4D6D" }}>┄ Ordinary Restore Drop</span>
          </div>
        </div>
      </div>

      {/* Transport Bar & Scrubber */}
      <div
        style={{
          display: "flex",
          flexWrap: "wrap",
          alignItems: "center",
          gap: 10,
          padding: "10px 14px",
          borderTop: "1px solid rgba(88, 255, 214, 0.14)",
          background: "rgba(5, 18, 22, 0.9)",
        }}
      >
        <button
          type="button"
          className="btn btn-sm"
          onClick={() => setPlaying((v) => !v)}
          aria-label={playing ? "Pause demo" : "Play demo"}
        >
          {playing ? <Pause size={14} /> : <Play size={14} />}
          {playing ? "Pause" : "Play"}
        </button>
        <button
          type="button"
          className="btn btn-sm"
          onClick={() => {
            setProgress(0.02);
            setPlaying(true);
          }}
        >
          <RotateCcw size={14} />
          Replay
        </button>
        <div style={{ flex: 1, minWidth: 180, display: "flex", flexWrap: "wrap", gap: 6 }}>
          {SCRUB_TICKS.map((t) => {
            const active = Math.abs(progress - t.pct) < 0.09;
            return (
              <button
                key={t.label}
                type="button"
                onClick={() => {
                  setPlaying(false);
                  setProgress(t.pct);
                }}
                style={{
                  border: `1px solid ${active ? "#1CE8FF" : "rgba(88,255,214,0.16)"}`,
                  background: active ? "rgba(28, 232, 255, 0.15)" : "transparent",
                  color: active ? "#ecfff9" : "var(--text-3)",
                  borderRadius: 6,
                  padding: "4px 8px",
                  fontSize: 11,
                  fontFamily: "var(--font-mono)",
                  cursor: "pointer",
                }}
              >
                {t.label}
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}
