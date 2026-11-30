import { SignIn } from "@clerk/nextjs";
import type { Metadata } from "next";
import { LogoMark } from "@/components/site-chrome";

export const metadata: Metadata = { title: "Sign in", robots: { index: false } };

export default function SignInPage() {
  return (
    <div className="flex flex-col items-center gap-8 py-8">
      <div className="flex max-w-sm flex-col items-center gap-3 text-center">
        <LogoMark className="h-9 w-9" />
        <h1 className="text-2xl font-semibold tracking-tight">Sign in to traces.host</h1>
        <p className="text-sm text-fg-muted">
          GitHub is the only sign-in option. Your GitHub username becomes your public handle.
        </p>
      </div>
      <SignIn path="/sign-in" routing="path" signUpUrl="/sign-up" />
    </div>
  );
}
