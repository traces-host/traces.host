import type { CreditAdminService, CreditFlagListItem } from "@traces-host/core-server";
import Link from "next/link";
import type { ReactNode } from "react";
import { AdminList, hrefWith, TimeAgo } from "@/components/admin/admin-ui";
import {
  CreditFlagActions,
  CreditLotRevokeButton,
  CreditUserActions,
} from "@/components/admin/inference-forms";
import { Badge } from "@/components/ui/badge";
import {
  CREDIT_FLAG_STATUS_BADGES,
  CREDIT_SEVERITY_TONES,
  creditEventAmount,
  creditEventLabel,
  creditFlagLabel,
  flagDetailFacts,
  goneTraceIds,
  LOT_STATUS_BADGES,
  lotSourceLabel,
} from "@/lib/credit";
import { formatInt, formatMicros, formatTokens } from "@/lib/format";

/**
 * Admin → Inference credit views (server-rendered): the per-user credit panel and the credit
 * flags queue (docs/AGENT_PLAN.md §9.2, §10). Actions are the client forms in inference-forms.
 */

export type UserCreditView = Awaited<ReturnType<CreditAdminService["userCredit"]>>;

const th = "px-3 py-2 font-medium";
const td = "px-3 py-2";

/** Where an admin looks a user's credit up (also the flag rows' user links). */
export const creditUserHref = (username: string) =>
  `${hrefWith("/admin/inference", { creditUser: username })}#credit`;

function Empty({ children }: { children: ReactNode }) {
  return (
    <p className="rounded-lg border border-dashed border-border-strong px-6 py-6 text-center text-sm text-fg-muted">
      {children}
    </p>
  );
}

/** Trace id, linked unless the trace is known to be gone (no FK: credit rows outlive traces). */
function TraceRef({ traceId, gone }: { traceId: string | null; gone?: boolean }) {
  if (!traceId) return <span className="text-fg-subtle">—</span>;
  const code = <code className="font-mono text-xs">{traceId}</code>;
  if (gone)
    return (
      <span className="text-fg-subtle" title="Deleted or removed">
        {code} (gone)
      </span>
    );
  return (
    <Link href={`/t/${encodeURIComponent(traceId)}`} className="hover:underline">
      {code}
    </Link>
  );
}

function Stat({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-0.5 rounded-lg border border-border px-3 py-2">
      <dt className="text-xs text-fg-muted">{label}</dt>
      <dd className="text-sm font-medium tabular-nums">{children}</dd>
    </div>
  );
}

/** One credit flag: what, who, how much, its details (numbers and ids only), review state. */
export function CreditFlagItem({
  item,
  showUser = true,
}: {
  item: Pick<CreditFlagListItem, "flag" | "username" | "reviewerUsername">;
  showUser?: boolean;
}) {
  const { flag } = item;
  const label = creditFlagLabel(flag.kind);
  const status = CREDIT_FLAG_STATUS_BADGES[flag.status];
  const facts = flagDetailFacts(flag.details ?? {});
  return (
    <li className="flex flex-wrap items-start gap-3 px-4 py-3 text-sm">
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <span className="flex flex-wrap items-center gap-2">
          <Badge tone={CREDIT_SEVERITY_TONES[flag.severity]}>{flag.severity}</Badge>
          <span className="font-medium">{label}</span>
          {showUser ? (
            item.username ? (
              <Link href={creditUserHref(item.username)} className="text-fg-muted hover:text-fg">
                @{item.username}
              </Link>
            ) : (
              <span className="text-fg-subtle">a deleted user</span>
            )
          ) : null}
          <Badge tone={status.tone}>{status.label}</Badge>
        </span>
        <span className="text-xs text-fg-muted tabular-nums">
          {flag.amountMicros !== null ? `${formatMicros(flag.amountMicros)} · ` : ""}
          {flag.count > 1 ? `${formatInt(flag.count)} times · ` : ""}
          first <TimeAgo date={flag.firstSeenAt} />
          {flag.count > 1 ? (
            <>
              {" "}
              · last <TimeAgo date={flag.lastSeenAt} />
            </>
          ) : null}
          {flag.traceId ? (
            <>
              {" "}
              · trace <TraceRef traceId={flag.traceId} />
            </>
          ) : null}
        </span>
        {facts.length ? (
          <span className="text-xs break-words text-fg-subtle tabular-nums">
            {facts.join(" · ")}
          </span>
        ) : null}
        {flag.status !== "open" ? (
          <span className="text-xs text-fg-subtle">
            {status.label} by {item.reviewerUsername ? `@${item.reviewerUsername}` : "an admin"}{" "}
            <TimeAgo date={flag.reviewedAt} />
            {flag.reviewNote ? ` · “${flag.reviewNote}”` : ""}
          </span>
        ) : null}
      </div>
      {flag.status === "open" ? (
        <CreditFlagActions flag={{ id: flag.id, label, username: item.username }} />
      ) : null}
    </li>
  );
}

/**
 * Everything about one user's credit, with grant / revoke / clear debt actions. `flags` is the
 * user's flag history from `listFlags` (which names reviewers).
 */
export function CreditUserPanel({
  data,
  flags,
}: {
  data: UserCreditView;
  flags: CreditFlagListItem[];
}) {
  const { user } = data;
  const gone = goneTraceIds(data.events);
  const ref = { userId: user.id, username: user.username };
  const forgivenOnRead = data.storedDebtMicros > 0 && data.debtMicros === 0;
  return (
    <div className="flex flex-col gap-5 rounded-lg border border-border p-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <span className="flex flex-wrap items-center gap-2">
          <Link
            href={hrefWith("/admin/users", { q: user.username })}
            className="font-medium hover:underline"
          >
            @{user.username}
          </Link>
          {user.bannedAt ? <Badge tone="danger">Banned</Badge> : null}
        </span>
        <CreditUserActions
          user={{
            userId: user.id,
            username: user.username,
            balanceMicros: data.balanceMicros,
            debtMicros: data.debtMicros,
          }}
        />
      </div>

      <dl className="grid gap-2 sm:grid-cols-3">
        <Stat label="Balance">{formatMicros(data.balanceMicros)}</Stat>
        <Stat label="Debt">{formatMicros(data.debtMicros)}</Stat>
        <Stat label="Next expiry">
          {data.nextExpiry ? (
            <>
              {formatMicros(data.nextExpiry.micros)}{" "}
              <TimeAgo date={data.nextExpiry.at} className="font-normal text-fg-muted" />
            </>
          ) : (
            "—"
          )}
        </Stat>
      </dl>
      {data.storedDebtMicros > 0 ? (
        <p className="text-xs text-fg-subtle tabular-nums">
          Stored debt {formatMicros(data.storedDebtMicros)}, last changed{" "}
          <TimeAgo date={data.debtChangedAt} />.
          {forgivenOnRead
            ? " Unchanged for 15 days, so it already reads as $0; the hourly cleanup records it as forgiven."
            : " It is cleared if it stays unchanged for 15 days."}
        </p>
      ) : null}

      <section aria-labelledby="credit-lots-h" className="flex flex-col gap-2">
        <h3 id="credit-lots-h" className="text-sm font-medium">
          Lots
        </h3>
        {data.lots.length ? (
          <div className="overflow-x-auto rounded-lg border border-border">
            <table className="w-full text-sm">
              <thead className="bg-bg-subtle text-left text-xs text-fg-muted">
                <tr>
                  <th scope="col" className={th}>
                    Granted
                  </th>
                  <th scope="col" className={th}>
                    Source
                  </th>
                  <th scope="col" className={`${th} text-right`}>
                    Amount
                  </th>
                  <th scope="col" className={`${th} text-right`}>
                    Left
                  </th>
                  <th scope="col" className={th}>
                    Status
                  </th>
                  <th scope="col" className={th}>
                    Expires
                  </th>
                  <th scope="col" className={th}>
                    Trace
                  </th>
                  <th scope="col" className={th}>
                    <span className="sr-only">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border tabular-nums">
                {data.lots.map((l) => {
                  const st = LOT_STATUS_BADGES[l.status];
                  return (
                    <tr key={l.id}>
                      <td className={`${td} whitespace-nowrap`}>
                        <TimeAgo date={l.createdAt} />
                      </td>
                      <td className={td}>{lotSourceLabel(l.source, "admin")}</td>
                      <td className={`${td} text-right`}>{formatMicros(l.amountMicros)}</td>
                      <td className={`${td} text-right`}>{formatMicros(l.remainingMicros)}</td>
                      <td className={td}>
                        <Badge tone={st.tone}>{st.label}</Badge>
                      </td>
                      <td className={`${td} whitespace-nowrap`}>
                        <TimeAgo date={l.expiresAt} />
                      </td>
                      <td className={td}>
                        <TraceRef
                          traceId={l.traceId}
                          gone={l.traceId ? gone.has(l.traceId) : false}
                        />
                      </td>
                      <td className={`${td} text-right`}>
                        {l.status === "active" ? (
                          <CreditLotRevokeButton
                            user={ref}
                            lot={{ id: l.id, remainingMicros: l.remainingMicros }}
                          />
                        ) : null}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        ) : (
          <Empty>No credit lots.</Empty>
        )}
      </section>

      <section aria-labelledby="credit-events-h" className="flex flex-col gap-2">
        <h3 id="credit-events-h" className="text-sm font-medium">
          History
        </h3>
        {data.events.length ? (
          <div className="overflow-x-auto rounded-lg border border-border">
            <table className="w-full text-sm">
              <thead className="bg-bg-subtle text-left text-xs text-fg-muted">
                <tr>
                  <th scope="col" className={th}>
                    When
                  </th>
                  <th scope="col" className={th}>
                    Event
                  </th>
                  <th scope="col" className={`${th} text-right`}>
                    Amount
                  </th>
                  <th scope="col" className={`${th} text-right`}>
                    From credit / to debt
                  </th>
                  <th scope="col" className={th}>
                    Trace
                  </th>
                  <th scope="col" className={th}>
                    By
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border tabular-nums">
                {data.events.map((e) => (
                  <tr key={e.id}>
                    <td className={`${td} whitespace-nowrap`}>
                      <TimeAgo date={e.createdAt} />
                    </td>
                    <td className={td}>
                      <span className="block">{creditEventLabel(e.kind, "admin")}</span>
                      {e.tokens !== null && e.tokens > 0 ? (
                        <span className="block text-xs text-fg-subtle">
                          {formatTokens(e.tokens)} tokens counted
                        </span>
                      ) : null}
                      {e.note ? (
                        <span className="block text-xs break-words text-fg-subtle">“{e.note}”</span>
                      ) : null}
                    </td>
                    <td className={`${td} text-right whitespace-nowrap`}>
                      {creditEventAmount(e.kind, e.amountMicros)}
                    </td>
                    <td className={`${td} text-right whitespace-nowrap text-fg-muted`}>
                      {e.fromCreditMicros || e.toDebtMicros
                        ? `${formatMicros(e.fromCreditMicros)} / ${formatMicros(e.toDebtMicros)}`
                        : "—"}
                    </td>
                    <td className={td}>
                      <TraceRef
                        traceId={e.traceId}
                        gone={e.traceId ? gone.has(e.traceId) : false}
                      />
                    </td>
                    <td className={`${td} text-fg-muted`}>
                      {e.actorUsername
                        ? `@${e.actorUsername}`
                        : e.actorId
                          ? "a deleted admin"
                          : "—"}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <Empty>No credit history.</Empty>
        )}
      </section>

      <section aria-labelledby="credit-user-flags-h" className="flex flex-col gap-2">
        <h3 id="credit-user-flags-h" className="text-sm font-medium">
          Flags
        </h3>
        {flags.length ? (
          <AdminList>
            {flags.map((f) => (
              <CreditFlagItem key={f.flag.id} item={f} showUser={false} />
            ))}
          </AdminList>
        ) : (
          <Empty>No flags for this user.</Empty>
        )}
      </section>
    </div>
  );
}
