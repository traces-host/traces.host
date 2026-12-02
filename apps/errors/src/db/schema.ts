/**
 * The error tracker's own database (docs/plans/BETA_READINESS_PLAN.md I3). Separate from the
 * main app's Postgres: a flood of errors can't slow traces.host, and the main app's database
 * outage is exactly when the tracker must keep working.
 */

import type { EventContext, ExceptionInfo } from "@traces-host/core-server/errors";
import { sql } from "drizzle-orm";
import {
  bigint,
  bigserial,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";

export const ISSUE_STATUSES = ["unresolved", "resolved", "ignored"] as const;
export type IssueStatus = (typeof ISSUE_STATUSES)[number];

const ts = (name: string) => timestamp(name, { withTimezone: true, mode: "date" });

export const issues = pgTable(
  "issues",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    fingerprint: text("fingerprint").notNull(),
    service: text("service").notNull(),
    type: text("type").notNull(),
    title: text("title").notNull(),
    /** Top in-app frame, e.g. `handler (apps/web/src/server/http.ts)`. */
    culprit: text("culprit"),
    status: text("status").$type<IssueStatus>().notNull().default("unresolved"),
    firstSeen: ts("first_seen").notNull(),
    lastSeen: ts("last_seen").notNull(),
    eventCount: integer("event_count").notNull().default(0),
    lastRelease: text("last_release"),
    resolvedAt: ts("resolved_at"),
    resolvedInRelease: text("resolved_in_release"),
  },
  (t) => [
    uniqueIndex("issues_fingerprint_key").on(t.fingerprint),
    index("issues_status_last_seen_idx").on(t.status, t.lastSeen.desc()),
    index("issues_last_seen_idx").on(t.lastSeen.desc()),
    check("issues_status_check", sql`${t.status} in ('unresolved', 'resolved', 'ignored')`),
  ],
);

export const events = pgTable(
  "events",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    issueId: bigint("issue_id", { mode: "number" })
      .notNull()
      .references(() => issues.id, { onDelete: "cascade" }),
    receivedAt: ts("received_at").notNull(),
    service: text("service").notNull(),
    environment: text("environment"),
    release: text("release"),
    level: text("level").notNull(),
    message: text("message").notNull(),
    exception: jsonb("exception").$type<ExceptionInfo>(),
    context: jsonb("context").$type<EventContext & { occurredAt?: string }>(),
  },
  (t) => [
    index("events_issue_received_idx").on(t.issueId, t.receivedAt.desc()),
    index("events_received_idx").on(t.receivedAt),
  ],
);

/** One row per alert posted, so each new issue or regression alerts once. */
export const alertsSent = pgTable(
  "alerts_sent",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    issueId: bigint("issue_id", { mode: "number" })
      .notNull()
      .references(() => issues.id, { onDelete: "cascade" }),
    kind: text("kind").$type<"new" | "regression">().notNull(),
    sentAt: ts("sent_at").notNull(),
  },
  (t) => [index("alerts_sent_issue_idx").on(t.issueId, t.sentAt.desc())],
);

export type IssueRow = typeof issues.$inferSelect;
export type EventRow = typeof events.$inferSelect;
