import React from "react";
import { ConsoleNavHeader } from "../../components/consoles/ConsoleNavHeader";
import { FailoverLabView } from "../../components/consoles/FailoverLabView";

export default function FailoverPage() {
  return (
    <div style={{ minHeight: "100vh", background: "var(--bg)" }}>
      <ConsoleNavHeader />
      <main className="tc-shell">
        <FailoverLabView />
      </main>
    </div>
  );
}
