import React from "react";
import { ConsoleNavHeader } from "../../components/consoles/ConsoleNavHeader";
import { TwinCutOscilloscope } from "../../components/fx/TwinCutOscilloscope";

export default function DemoPage() {
  return (
    <div style={{ minHeight: "100vh", background: "var(--bg)" }}>
      <ConsoleNavHeader />
      <main className="tc-shell">
        <div>
          <span className="s-label">INTERACTIVE LIVE SIMULATOR</span>
          <h1 className="s-display" style={{ fontSize: "clamp(24px, 4.5vw, 38px)", marginTop: 6 }}>
            Crash the MicroVM Mid-Stream &amp; Watch TwinCut Splice It Back
          </h1>
          <p className="s-body" style={{ marginTop: 8, maxWidth: "70ch" }}>
            Trigger a kernel panic, hypervisor kill, worker network cut, or accidental FLUSHALL. Watch the client TCP stream stay uninterrupted (Cyan) while Gate replays the log at 2.4x and splices via TCP_REPAIR (Neon Green).
          </p>
        </div>
        <TwinCutOscilloscope />
      </main>
    </div>
  );
}
