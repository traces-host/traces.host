import { SignIn } from "@clerk/nextjs";
import type { Metadata } from "next";

export const metadata: Metadata = { title: "Sign in", robots: { index: false } };

export default function SignInPage() {
  return (
    <div className="flex flex-col items-center gap-6 py-10">
      <div className="max-w-md text-center">
        <h1 className="text-2xl font-semibold tracking-tight">Sign in to traces.host</h1>
        <p className="mt-2 text-sm text-fg-muted">
          GitHub is the only sign-in option. Your GitHub username becomes your public handle.
        </p>
      </div>
      <SignIn path="/sign-in" routing="path" signUpUrl="/sign-up" />
    </div>
  );
}
