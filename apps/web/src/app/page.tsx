import React from "react";
import { DashboardClient } from "../components/DashboardClient";
import { ConsoleNavHeader } from "../components/consoles/ConsoleNavHeader";
import { StoryShowcase } from "../story/StoryShowcase";

export const dynamic = "force-dynamic";

export default async function HomePage({
  searchParams,
}: {
  searchParams: Promise<{ trial?: string }>;
}) {
  const sp = await searchParams;
  if (sp.trial) {
    const mode = process.env.TWINCUT_MODE === "live" ? "live" : "local";
    return (
      <div style={{ minHeight: "100vh", background: "var(--bg)" }}>
        <ConsoleNavHeader />
        <DashboardClient initialCellKey={sp.trial} initialMode={mode} />
      </div>
    );
  }
  return <StoryShowcase />;
}
