import React from "react";
import { ConsoleNavHeader } from "../../components/consoles/ConsoleNavHeader";
import { FaultLabView } from "../../components/consoles/FaultLabView";

export default function FaultsPage() {
  return (
    <div style={{ minHeight: "100vh", background: "var(--bg)" }}>
      <ConsoleNavHeader />
      <main className="tc-shell">
        <FaultLabView />
      </main>
    </div>
  );
}
