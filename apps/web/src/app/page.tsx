import { DashboardClient } from "../components/DashboardClient";

export default async function HomePage({
  searchParams,
}: {
  searchParams: Promise<{ trial?: string }>;
}) {
  const sp = await searchParams;
  return <DashboardClient initialCellKey={sp.trial} />;
}
