import React from "react";
import { ConsoleNavHeader } from "../../components/consoles/ConsoleNavHeader";
import { TwinCutOscilloscope } from "../../components/fx/TwinCutOscilloscope";

export default function DemoPage() {
  return (
    <div style={{ minHeight: "100vh", background: "var(--bg)" }}>
      <ConsoleNavHeader />
      <main className="tc-shell">
        <div>
          <span className="s-label">SIMULATION WITH FIGURES FROM RECORDED RUNS</span>
          <h1 className="s-display" style={{ fontSize: "clamp(24px, 4.5vw, 38px)", marginTop: 6 }}>
            What Happens When the Machine Is Lost
          </h1>
          <p className="s-body" style={{ marginTop: 8, maxWidth: "70ch" }}>
            This is an animation. Nothing is killed here. Choose a kernel panic, a killed hypervisor, a lost worker or a rewind. The cyan line is a client&apos;s connection: it stays open and waits while a copy is brought up to date (amber), and goes on once the gate has joined the two (green). A rewind breaks the connections.
          </p>
        </div>
        <TwinCutOscilloscope />
      </main>
    </div>
  );
}
