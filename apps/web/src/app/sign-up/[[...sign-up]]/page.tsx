import { SignUp } from "@clerk/nextjs";
import type { Metadata } from "next";
import Link from "next/link";

export const metadata: Metadata = { title: "Create account", robots: { index: false } };

export default function SignUpPage() {
  return (
    <div className="flex flex-col items-center gap-6 py-10">
      <div className="max-w-md text-center">
        <h1 className="text-2xl font-semibold tracking-tight">Join traces.host</h1>
        <p className="mt-2 text-sm text-fg-muted">
          Sign up with GitHub. By continuing you accept the{" "}
          <Link className="underline" href="/terms">
            terms
          </Link>{" "}
          and{" "}
          <Link className="underline" href="/disclaimer">
            disclaimer
          </Link>
          .
        </p>
      </div>
      <SignUp path="/sign-up" routing="path" signInUrl="/sign-in" />
    </div>
  );
}
