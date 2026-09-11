import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "CULL",
  description: "100 seats, five sessions, three survivors.",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <head>
        <link rel="preconnect" href="https://fonts.googleapis.com" />
        <link rel="preconnect" href="https://fonts.gstatic.com" crossOrigin="anonymous" />
        {/* Luckiest Guy for the shouting, Baloo 2 for everything that has to be read, and
            Plex Mono kept for figures alone — a rounded face with proportional digits makes
            a pot that jumps sideways every time it changes. */}
        <link
          rel="stylesheet"
          href="https://fonts.googleapis.com/css2?family=Luckiest+Guy&family=Baloo+2:wght@400;500;600;700;800&family=IBM+Plex+Mono:wght@400;500;600&display=swap"
        />
      </head>
      <body>{children}</body>
    </html>
  );
}
