import React from "react";
import { ConsoleNavHeader } from "../../components/consoles/ConsoleNavHeader";
import { LiveReplayView } from "../../components/consoles/LiveReplayView";

export default function LivePage() {
  return (
    <div style={{ minHeight: "100vh", background: "var(--bg)" }}>
      <ConsoleNavHeader />
      <main className="tc-shell">
        <LiveReplayView />
      </main>
    </div>
  );
}
