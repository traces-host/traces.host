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
        <h1 className="text-headline-medium">Join traces.host</h1>
        <p className="text-body-medium text-on-surface-variant">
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
