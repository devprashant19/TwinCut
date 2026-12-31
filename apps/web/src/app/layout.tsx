import type { Metadata, Viewport } from "next";
import React from "react";
import "@fontsource-variable/instrument-sans";
import "@fontsource-variable/jetbrains-mono";

const title = "TwinCut: a machine dies, its clients see a pause";
const description =
  "TwinCut brings a lost Virtax machine back from an older snapshot, up to the last byte it said. Open connections stay open, and the software inside is not changed.";

export const metadata: Metadata = {
  metadataBase: new URL("https://twin-cut.vercel.app"),
  title,
  description,
  icons: { icon: "/favicon.svg" },
  openGraph: { title, description, type: "website" },
};

export const viewport: Viewport = { themeColor: "#15171b" };

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
