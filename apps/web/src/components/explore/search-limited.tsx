import { Callout } from "@/components/ui/callout";

/**
 * Shown in place of results when a server-rendered search hit the per-IP search limit. Next's
 * app router can't set a page's status to 429, so the page answers 200 with this notice.
 */
export function SearchLimitedNotice({ retryAfterSec }: { retryAfterSec: number }) {
  const wait =
    retryAfterSec <= 60
      ? `${retryAfterSec} second${retryAfterSec === 1 ? "" : "s"}`
      : `${Math.ceil(retryAfterSec / 60)} minutes`;
  return (
    <Callout tone="warn" title="Too many searches" role="alert">
      <p>You've searched a lot in a short time. Try again shortly (in about {wait}).</p>
    </Callout>
  );
}
