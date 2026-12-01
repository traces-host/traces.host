import { SignUp } from "@clerk/nextjs";
import type { Metadata } from "next";
import Link from "next/link";
import { LogoMark } from "@/components/site-chrome";

export const metadata: Metadata = { title: "Create account", robots: { index: false } };

export default function SignUpPage() {
  return (
    <div className="flex flex-col items-center gap-8 py-8">
      <div className="flex max-w-sm flex-col items-center gap-3 text-center">
        <LogoMark className="h-9 w-9" />
        <h1 className="text-2xl font-semibold tracking-tight">Join traces.host</h1>
        <p className="text-sm text-fg-muted">
          Sign up with GitHub. You must be 18 or older. By continuing you accept the{" "}
          <Link className="underline" href="/terms">
            Terms of Service
          </Link>{" "}
          and{" "}
          <Link className="underline" href="/disclaimer">
            Disclaimer
          </Link>{" "}
          and confirm you have read the{" "}
          <Link className="underline" href="/privacy">
            Privacy notice
          </Link>
          .
        </p>
      </div>
      <SignUp path="/sign-up" routing="path" signInUrl="/sign-in" />
    </div>
  );
}
