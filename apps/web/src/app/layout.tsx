import { ClerkProvider } from "@clerk/nextjs";
import type { Metadata, Viewport } from "next";
import { cookies } from "next/headers";
import type { ReactNode } from "react";
import { ErrorForwarder } from "@/components/error-forwarder";
import { SiteFooter, SiteHeader } from "@/components/site-chrome";
import type { ThemeChoice } from "@/components/theme-toggle";
import { Toaster } from "@/components/ui/toast";
import "./globals.css";

const appUrl = (process.env.APP_URL ?? "http://localhost:3000").replace(/\/$/, "");

export const metadata: Metadata = {
  metadataBase: new URL(appUrl),
  title: { default: "traces.host — open coding-agent traces", template: "%s · traces.host" },
  description:
    "A public, CC0 library of high-quality coding-agent traces from Claude Code, Codex, Pi, OpenCode, Gemini CLI and Traces Code — redacted locally, searchable, downloadable and exportable as datasets.",
  applicationName: "traces.host",
  openGraph: { type: "website", siteName: "traces.host", url: appUrl },
  twitter: { card: "summary" },
  robots: { index: true, follow: true },
};

export const viewport: Viewport = {
  themeColor: [
    { media: "(prefers-color-scheme: light)", color: "#ffffff" },
    { media: "(prefers-color-scheme: dark)", color: "#0e0d0c" },
  ],
};

export default async function RootLayout({ children }: { children: ReactNode }) {
  const raw = (await cookies()).get("theme")?.value;
  const theme: ThemeChoice = raw === "light" || raw === "dark" ? raw : "system";
  return (
    <html lang="en" data-theme={theme === "system" ? undefined : theme} suppressHydrationWarning>
      <body>
        {/* dynamic: Clerk scripts get the per-request CSP nonce (set by proxy.ts). */}
        <ClerkProvider dynamic>
          <Toaster>
            <SiteHeader theme={theme} />
            <main id="main" className="mx-auto w-full max-w-6xl px-4 pt-8 sm:px-6 sm:pt-12">
              {children}
            </main>
            <SiteFooter />
            <ErrorForwarder />
          </Toaster>
        </ClerkProvider>
      </body>
    </html>
  );
}
