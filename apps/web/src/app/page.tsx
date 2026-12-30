import { DashboardClient } from "../components/DashboardClient";

export const dynamic = "force-dynamic";

export default async function HomePage({
  searchParams,
}: {
  searchParams: Promise<{ trial?: string }>;
}) {
  const sp = await searchParams;
  const mode = process.env.TWINCUT_MODE === "live" ? "live" : "local";
  return <DashboardClient initialCellKey={sp.trial} initialMode={mode} />;
}
