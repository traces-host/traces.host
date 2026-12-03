import {
  CREDIT_FLAG_KINDS,
  CREDIT_FLAG_STATUSES,
  CREDIT_RULES,
  type CreditFlagListItem,
  isAppError,
  isPriced,
  type Viewer,
} from "@traces-host/core-server";
import type { Metadata } from "next";
import type { ReactNode } from "react";
import { AdminList, hrefWith, Pager, TimeAgo } from "@/components/admin/admin-ui";
import {
  CreditFlagItem,
  CreditUserPanel,
  type UserCreditView,
} from "@/components/admin/credit-panels";
import {
  CreditSettingsForm,
  InferenceSettingsForm,
  KeyActions,
  LimitActions,
  ModelActions,
  NewLimitButton,
  NewModelButton,
  NewProviderButton,
  ProviderActions,
  RouteActions,
} from "@/components/admin/inference-forms";
import { SettingsSection } from "@/components/settings/section";
import { Badge } from "@/components/ui/badge";
import { buttonClasses } from "@/components/ui/button";
import { Callout } from "@/components/ui/callout";
import { Field, Input, Select } from "@/components/ui/input";
import { CREDIT_FLAG_LABELS, CREDIT_FLAG_STATUS_BADGES, parseFlagFilter } from "@/lib/credit";
import { formatInt, formatMicros, formatTokens } from "@/lib/format";
import { getServices } from "@/server/context";
import { requirePageUser } from "@/server/pages";

export const metadata: Metadata = { title: "Inference · Admin", robots: { index: false } };

const SECTIONS = [
  ["settings", "Settings"],
  ["models", "Models"],
  ["providers", "Providers"],
  ["limits", "Limits"],
  ["credit", "Credit"],
  ["flags", "Credit flags"],
  ["usage", "Usage"],
] as const;

const FLAG_PAGE = 50;

type Props = { searchParams: Promise<Record<string, string | string[] | undefined>> };

/** The per-user credit panel's data; "missing" when no user has that username. */
async function loadUserCredit(
  viewer: Viewer,
  username: string,
): Promise<{ data: UserCreditView; flags: CreditFlagListItem[] } | "missing"> {
  const credit = (await getServices()).creditAdmin;
  try {
    const data = await credit.userCredit(viewer, username);
    const flags = await credit.listFlags(viewer, { userId: data.user.id, limit: 100 });
    return { data, flags: flags.items };
  } catch (err) {
    if (isAppError(err) && err.status === 404) return "missing";
    throw err;
  }
}

interface UsageSums {
  requests: number;
  errors: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costMicros: number;
  /** Requests billed from an estimate (an interrupted or failed stream). */
  estimated: number;
}

function Empty({ children }: { children: ReactNode }) {
  return (
    <p className="rounded-lg border border-dashed border-border-strong px-6 py-6 text-center text-sm text-fg-muted">
      {children}
    </p>
  );
}

const th = "px-3 py-2 font-medium";
const td = "px-3 py-2";

/** One usage breakdown table (by model, provider or user). */
function UsageTable({
  label,
  rows,
}: {
  label: string;
  rows: ({ key: string; name: ReactNode } & UsageSums)[];
}) {
  if (rows.length === 0) return null;
  return (
    <div className="overflow-x-auto rounded-lg border border-border">
      <table className="w-full text-sm">
        <thead className="bg-bg-subtle text-left text-xs text-fg-muted">
          <tr>
            <th scope="col" className={th}>
              {label}
            </th>
            <th scope="col" className={`${th} text-right`}>
              Requests
            </th>
            <th scope="col" className={`${th} text-right`}>
              Errors
            </th>
            <th
              scope="col"
              className={`${th} text-right`}
              title="Billed from an estimate because the stream was interrupted or failed before reporting usage"
            >
              Estimated
            </th>
            <th scope="col" className={`${th} text-right`}>
              Tokens in / out
            </th>
            <th scope="col" className={`${th} text-right`}>
              Cost
            </th>
          </tr>
        </thead>
        <tbody className="divide-y divide-border tabular-nums">
          {rows.map((r) => (
            <tr key={r.key}>
              <td className={`${td} max-w-56 truncate`}>{r.name}</td>
              <td className={`${td} text-right`}>{formatInt(r.requests)}</td>
              <td className={`${td} text-right`}>{formatInt(r.errors)}</td>
              <td className={`${td} text-right`}>{formatInt(r.estimated)}</td>
              <td
                className={`${td} text-right`}
                title={`cache read ${formatInt(r.cacheReadTokens)}, cache write ${formatInt(r.cacheWriteTokens)}`}
              >
                {formatTokens(r.inputTokens + r.cacheReadTokens + r.cacheWriteTokens)} /{" "}
                {formatTokens(r.outputTokens)}
              </td>
              <td className={`${td} text-right`}>
                {formatMicros(r.costMicros, { precise: true })}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export default async function AdminInferencePage({ searchParams }: Props) {
  const { viewer } = await requirePageUser("/admin/inference", { admin: true });
  const sp = await searchParams;
  const creditUser =
    typeof sp.creditUser === "string" ? sp.creditUser.trim().replace(/^@/, "").slice(0, 100) : "";
  const flagFilter = parseFlagFilter(sp, CREDIT_FLAG_KINDS, CREDIT_FLAG_STATUSES);
  const services = await getServices();
  const svc = services.inferenceAdmin;
  const [settings, models, providers, limits, day, week, flags, userCredit] = await Promise.all([
    svc.getSettings(viewer),
    svc.listModels(viewer),
    svc.listProviders(viewer),
    svc.listUserLimits(viewer),
    svc.usageSummary(viewer, { hours: 24 }),
    svc.usageSummary(viewer, { hours: 24 * 7 }),
    services.creditAdmin.listFlags(viewer, {
      status: flagFilter.status === "all" ? undefined : flagFilter.status,
      kind: flagFilter.kind ?? undefined,
      severity: flagFilter.severity ?? undefined,
      limit: FLAG_PAGE,
      offset: flagFilter.offset,
    }),
    creditUser ? loadUserCredit(viewer, creditUser) : null,
  ]);
  /** A page of the flags queue, keeping the credit lookup and the filters. */
  const flagsHref = (flagOffset: number): string =>
    `${hrefWith("/admin/inference", {
      creditUser: creditUser || null,
      flagStatus: flagFilter.status === "open" ? null : flagFilter.status,
      flagKind: flagFilter.kind,
      flagSeverity: flagFilter.severity,
      flagOffset: flagOffset || null,
    })}#flags`;
  const secretsConfigured = Boolean(services.ctx.config.secretBox);
  const providerOptions = providers.map((p) => ({ id: p.id, name: p.name }));
  const providerName = (id: string | null) =>
    id ? (providers.find((p) => p.id === id)?.name ?? id) : "—";
  const modelName = (id: string) => models.find((m) => m.id === id)?.name ?? id;

  return (
    <div className="flex flex-col gap-8 pt-4">
      <nav aria-label="Inference sections" className="flex flex-wrap gap-x-4 gap-y-1 text-sm">
        {SECTIONS.map(([id, label]) => (
          <a key={id} href={`#${id}`} className="text-fg-muted hover:text-fg">
            {label}
          </a>
        ))}
      </nav>
      {!secretsConfigured ? (
        <Callout tone="warn" title="SECRETS_ENCRYPTION_KEY is not set">
          <p>
            Provider API keys can't be added, the gateway can't use stored keys, and manual
            redactions aren't remembered for later uploads.
          </p>
        </Callout>
      ) : null}

      <SettingsSection
        id="settings"
        title="Settings"
        description="Traces Code inference is free for users and paid by traces.host. Budgets are in USD and use the model prices below."
      >
        <InferenceSettingsForm
          settings={{
            enabled: settings.enabled,
            defaultLimit5hMicros: settings.defaultLimit5hMicros,
            defaultLimitWeekMicros: settings.defaultLimitWeekMicros,
            maxConcurrentRequests: settings.maxConcurrentRequests,
            globalLimitHourMicros: settings.globalLimitHourMicros,
            globalLimitDayMicros: settings.globalLimitDayMicros,
            creditMaxBalanceMicros: settings.creditMaxBalanceMicros,
            newAccountMinGithubAgeDays: settings.newAccountMinGithubAgeDays,
            newAccountLimit5hMicros: settings.newAccountLimit5hMicros,
            newAccountLimitWeekMicros: settings.newAccountLimitWeekMicros,
            newAccountCreditEarnPercent: settings.newAccountCreditEarnPercent,
            anthropicBetaAllowlist: settings.anthropicBetaAllowlist,
          }}
        />
        {settings.updatedBy ? (
          <p className="text-xs text-fg-subtle">
            Last changed <TimeAgo date={settings.updatedAt} />.
          </p>
        ) : null}
      </SettingsSection>

      <SettingsSection
        id="models"
        title="Models"
        description="The catalog Traces Code shows. A model is offered when it is enabled, has non-zero input, output and cache read prices, and has an enabled route to an enabled provider. A route to an Anthropic-format provider also needs a cache write price. Enabling a model or a route needs those prices first."
      >
        <div>
          <NewModelButton />
        </div>
        {models.length ? (
          <ul className="flex flex-col gap-3">
            {models.map((m) => (
              <li key={m.id} className="flex flex-col gap-3 rounded-lg border border-border p-4">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="flex min-w-0 flex-col gap-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-medium">{m.name}</span>
                      <code className="font-mono text-xs text-fg-muted">{m.id}</code>
                      {m.enabled ? (
                        <Badge tone="success">Enabled</Badge>
                      ) : (
                        <Badge tone="outline">Disabled</Badge>
                      )}
                      {m.enabled && !isPriced(m) ? (
                        <Badge tone="warn">Unpriced: not served</Badge>
                      ) : null}
                      {m.isDefault ? <Badge tone="accent">Default</Badge> : null}
                      {m.reasoning ? <Badge>Reasoning</Badge> : null}
                      {m.vision ? <Badge>Vision</Badge> : null}
                    </div>
                    <p className="text-xs text-fg-muted tabular-nums">
                      ${m.priceInput} in · ${m.priceOutput} out · ${m.priceCacheRead} cache read · $
                      {m.priceCacheWrite} cache write per 1M · {formatTokens(m.contextWindow)}{" "}
                      context · {formatTokens(m.maxOutputTokens)} max output · order {m.sortOrder}
                    </p>
                    {m.description ? (
                      <p className="text-sm text-fg-muted">{m.description}</p>
                    ) : null}
                  </div>
                  <ModelActions
                    model={{ ...m, routes: m.routes.map((r) => ({ ...r })) }}
                    providers={providerOptions}
                  />
                </div>
                {m.routes.length ? (
                  <ul className="divide-y divide-border rounded-md border border-border">
                    {m.routes.map((r) => (
                      <li
                        key={r.providerId}
                        className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-sm"
                      >
                        <span className="flex min-w-0 flex-wrap items-center gap-2">
                          <span className="font-medium">{r.providerName}</span>
                          <code className="font-mono text-xs text-fg-muted">{r.upstreamModel}</code>
                          <span className="text-xs text-fg-subtle tabular-nums">
                            priority {r.priority} · weight {r.weight}
                          </span>
                          {r.enabled ? null : <Badge tone="outline">Disabled</Badge>}
                        </span>
                        <RouteActions route={r} />
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="text-sm text-warn-text">No routes: this model can't be served.</p>
                )}
              </li>
            ))}
          </ul>
        ) : (
          <Empty>No models yet.</Empty>
        )}
      </SettingsSection>

      <SettingsSection
        id="providers"
        title="Providers"
        description="Upstreams with their API keys. Keys are encrypted at rest; only the last 4 characters are shown. Keys that fail authentication are marked invalid until re-activated."
      >
        <div>
          <NewProviderButton />
        </div>
        {providers.length ? (
          <ul className="flex flex-col gap-3">
            {providers.map((p) => (
              <li key={p.id} className="flex flex-col gap-3 rounded-lg border border-border p-4">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="flex min-w-0 flex-col gap-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-medium">{p.name}</span>
                      <Badge tone="outline">
                        {p.format === "anthropic" ? "Anthropic" : "OpenAI-compatible"}
                      </Badge>
                      {p.enabled ? null : <Badge tone="warn">Disabled</Badge>}
                    </div>
                    <code className="truncate font-mono text-xs text-fg-muted">{p.baseUrl}</code>
                    <p className="text-xs text-fg-subtle">
                      {p.routeCount} route{p.routeCount === 1 ? "" : "s"}
                      {Object.keys(p.headers).length
                        ? ` · extra headers: ${Object.keys(p.headers).join(", ")}`
                        : ""}
                    </p>
                  </div>
                  <ProviderActions
                    provider={{
                      id: p.id,
                      name: p.name,
                      format: p.format,
                      baseUrl: p.baseUrl,
                      headers: p.headers,
                      enabled: p.enabled,
                      routeCount: p.routeCount,
                      keys: p.keys.map((k) => ({
                        id: k.id,
                        label: k.label,
                        last4: k.last4,
                        enabled: k.enabled,
                        status: k.status,
                        lastError: k.lastError,
                        lastUsedAt: k.lastUsedAt?.toISOString() ?? null,
                      })),
                    }}
                  />
                </div>
                {p.keys.length ? (
                  <ul className="divide-y divide-border rounded-md border border-border">
                    {p.keys.map((k) => (
                      <li key={k.id} className="flex flex-wrap items-start gap-2 px-3 py-2 text-sm">
                        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                          <span className="flex flex-wrap items-center gap-2">
                            <code className="font-mono text-xs">…{k.last4}</code>
                            {k.label ? <span className="text-fg-muted">{k.label}</span> : null}
                            {k.status === "invalid" ? (
                              <Badge tone="danger">Invalid</Badge>
                            ) : (
                              <Badge tone="success">Active</Badge>
                            )}
                            {k.enabled ? null : <Badge tone="outline">Disabled</Badge>}
                          </span>
                          <span className="text-xs text-fg-subtle">
                            {k.lastUsedAt ? (
                              <>
                                Last used <TimeAgo date={k.lastUsedAt} />
                              </>
                            ) : (
                              "Never used"
                            )}
                          </span>
                          {k.lastError ? (
                            <span className="text-xs break-words text-danger-text">
                              {k.lastError}
                            </span>
                          ) : null}
                        </div>
                        <KeyActions
                          k={{
                            id: k.id,
                            label: k.label,
                            last4: k.last4,
                            enabled: k.enabled,
                            status: k.status,
                            lastError: k.lastError,
                            lastUsedAt: k.lastUsedAt?.toISOString() ?? null,
                          }}
                        />
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="text-sm text-warn-text">
                    No keys: this provider can't serve requests.
                  </p>
                )}
              </li>
            ))}
          </ul>
        ) : (
          <Empty>No providers yet.</Empty>
        )}
      </SettingsSection>

      <SettingsSection
        id="limits"
        title="Limits"
        description="Per-user overrides of the default budgets, and blocks. Reset windows to start a user's spend from zero."
      >
        <div>
          <NewLimitButton />
        </div>
        {limits.length ? (
          <ul className="divide-y divide-border rounded-lg border border-border">
            {limits.map((l) => (
              <li key={l.userId} className="flex flex-wrap items-start gap-3 px-4 py-3 text-sm">
                <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <span className="flex flex-wrap items-center gap-2">
                    <span className="font-medium">@{l.username}</span>
                    {l.blocked ? <Badge tone="danger">Blocked</Badge> : null}
                  </span>
                  <span className="text-xs text-fg-muted tabular-nums">
                    5 h: {l.limit5hMicros === null ? "default" : formatMicros(l.limit5hMicros)} ·
                    week: {l.limitWeekMicros === null ? "default" : formatMicros(l.limitWeekMicros)}{" "}
                    · updated <TimeAgo date={l.updatedAt} />
                  </span>
                  {l.note ? <span className="text-xs text-fg-subtle">{l.note}</span> : null}
                </div>
                <LimitActions
                  limit={{
                    userId: l.userId,
                    username: l.username,
                    limit5hMicros: l.limit5hMicros,
                    limitWeekMicros: l.limitWeekMicros,
                    blocked: l.blocked,
                    note: l.note,
                  }}
                />
              </li>
            ))}
          </ul>
        ) : (
          <Empty>No per-user overrides. Everyone uses the defaults.</Empty>
        )}
      </SettingsSection>

      <SettingsSection
        id="credit"
        title="Credit"
        description={`Publishing a Traces Code session earns credit, spent before the 5-hour and weekly windows. Each lot expires after ${CREDIT_RULES.expiryDays} days. Owners unpublishing take back ${CREDIT_RULES.clawbackBps.unpublish / 100}% (every time), deleting ${CREDIT_RULES.clawbackBps.delete / 100}%, moderator removal the rest; what the balance can't cover becomes debt, cleared after ${CREDIT_RULES.debtForgivenessDays} unchanged days.`}
      >
        <CreditSettingsForm
          settings={{
            creditInputMicrosPerMtok: settings.creditInputMicrosPerMtok,
            creditOutputMicrosPerMtok: settings.creditOutputMicrosPerMtok,
            creditMaxPerTraceMicros: settings.creditMaxPerTraceMicros,
            creditMaxPerWeekMicros: settings.creditMaxPerWeekMicros,
            creditMaxBalanceMicros: settings.creditMaxBalanceMicros,
          }}
        />
        <search>
          <form action="/admin/inference#credit" method="get" className="flex items-end gap-2">
            {flagFilter.status !== "open" ? (
              <input type="hidden" name="flagStatus" value={flagFilter.status} />
            ) : null}
            {flagFilter.kind ? (
              <input type="hidden" name="flagKind" value={flagFilter.kind} />
            ) : null}
            {flagFilter.severity ? (
              <input type="hidden" name="flagSeverity" value={flagFilter.severity} />
            ) : null}
            <Field label="Look up a user's credit" htmlFor="credit-user" className="flex-1">
              <Input
                id="credit-user"
                type="search"
                name="creditUser"
                defaultValue={creditUser}
                placeholder="Username"
                maxLength={100}
                autoComplete="off"
                spellCheck={false}
              />
            </Field>
            <button type="submit" className={buttonClasses({ variant: "outline" })}>
              Look up
            </button>
          </form>
        </search>
        {userCredit === "missing" ? (
          <Empty>No user named @{creditUser}.</Empty>
        ) : userCredit ? (
          <CreditUserPanel data={userCredit.data} flags={userCredit.flags} />
        ) : null}
      </SettingsSection>

      <SettingsSection
        id="flags"
        title="Credit flags"
        description="Credit behavior worth a look. Flags never act on their own: block inference, revoke credit or clear debt yourself, then mark the flag reviewed. Details are amounts, counts and ids, never trace content."
      >
        <form
          action="/admin/inference#flags"
          method="get"
          aria-label="Filter credit flags"
          className="flex flex-wrap items-end gap-2"
        >
          {creditUser ? <input type="hidden" name="creditUser" value={creditUser} /> : null}
          <Field label="Status" htmlFor="flag-status">
            <Select id="flag-status" name="flagStatus" defaultValue={flagFilter.status}>
              {CREDIT_FLAG_STATUSES.map((s) => (
                <option key={s} value={s}>
                  {CREDIT_FLAG_STATUS_BADGES[s].label}
                </option>
              ))}
              <option value="all">All</option>
            </Select>
          </Field>
          <Field label="Kind" htmlFor="flag-kind">
            <Select id="flag-kind" name="flagKind" defaultValue={flagFilter.kind ?? ""}>
              <option value="">All kinds</option>
              {CREDIT_FLAG_KINDS.map((k) => (
                <option key={k} value={k}>
                  {CREDIT_FLAG_LABELS[k]}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="Severity" htmlFor="flag-severity">
            <Select id="flag-severity" name="flagSeverity" defaultValue={flagFilter.severity ?? ""}>
              <option value="">Any</option>
              <option value="high">High</option>
              <option value="warn">Warn</option>
              <option value="info">Info</option>
            </Select>
          </Field>
          <button type="submit" className={buttonClasses({ variant: "outline" })}>
            Filter
          </button>
        </form>
        {flags.items.length ? (
          <AdminList>
            {flags.items.map((item) => (
              <CreditFlagItem key={item.flag.id} item={item} />
            ))}
          </AdminList>
        ) : (
          <Empty>
            {flagFilter.status === "open" && !flagFilter.kind && !flagFilter.severity
              ? "No open flags."
              : "No flags match these filters."}
          </Empty>
        )}
        <Pager
          newerHref={
            flagFilter.offset > 0 ? flagsHref(Math.max(0, flagFilter.offset - FLAG_PAGE)) : null
          }
          olderHref={flags.nextOffset !== null ? flagsHref(flags.nextOffset) : null}
        />
      </SettingsSection>

      <SettingsSection
        id="usage"
        title="Usage"
        description="Metadata only: token counts and costs. Prompts and responses are never stored."
      >
        {(
          [
            ["Last 24 hours", day],
            ["Last 7 days", week],
          ] as const
        ).map(([label, u]) => (
          <div key={label} className="flex flex-col gap-3">
            <h3 className="text-sm font-medium">
              {label}:{" "}
              <span className="font-normal text-fg-muted tabular-nums">
                {formatMicros(u.totals.costMicros, { precise: true })} ·{" "}
                {formatInt(u.totals.requests)} requests
                {u.totals.errors ? ` (${formatInt(u.totals.errors)} failed)` : ""}
                {u.totals.estimated ? ` · ${formatInt(u.totals.estimated)} estimated` : ""}
                {u.totals.creditMicros
                  ? ` · ${formatMicros(u.totals.creditMicros, { precise: true })} paid by credit`
                  : ""}
              </span>
            </h3>
            {u.totals.requests === 0 ? (
              <Empty>No requests.</Empty>
            ) : (
              <>
                <UsageTable
                  label="Model"
                  rows={u.byModel.map((r) => ({
                    ...r,
                    key: r.modelId,
                    name: modelName(r.modelId),
                  }))}
                />
                <UsageTable
                  label="Provider"
                  rows={u.byProvider.map((r) => ({
                    ...r,
                    key: r.providerId ?? "none",
                    name: providerName(r.providerId),
                  }))}
                />
                <UsageTable
                  label="Top users"
                  rows={u.topUsers.map((r) => ({ ...r, key: r.userId, name: `@${r.username}` }))}
                />
              </>
            )}
          </div>
        ))}
      </SettingsSection>
    </div>
  );
}
