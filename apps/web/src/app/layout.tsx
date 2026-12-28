import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "TwinCut — Crash-Consistent Fork Recovery Operator Console",
  description:
    "Verify whether green VM health checks hide duplicate writes or missing confirmed orders across 5-point checkpoints.",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
