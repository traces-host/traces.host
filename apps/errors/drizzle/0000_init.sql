CREATE TABLE "alerts_sent" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"issue_id" bigint NOT NULL,
	"kind" text NOT NULL,
	"sent_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "events" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"issue_id" bigint NOT NULL,
	"received_at" timestamp with time zone NOT NULL,
	"service" text NOT NULL,
	"environment" text,
	"release" text,
	"level" text NOT NULL,
	"message" text NOT NULL,
	"exception" jsonb,
	"context" jsonb
);
--> statement-breakpoint
CREATE TABLE "issues" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"fingerprint" text NOT NULL,
	"service" text NOT NULL,
	"type" text NOT NULL,
	"title" text NOT NULL,
	"culprit" text,
	"status" text DEFAULT 'unresolved' NOT NULL,
	"first_seen" timestamp with time zone NOT NULL,
	"last_seen" timestamp with time zone NOT NULL,
	"event_count" integer DEFAULT 0 NOT NULL,
	"last_release" text,
	"resolved_at" timestamp with time zone,
	"resolved_in_release" text,
	CONSTRAINT "issues_status_check" CHECK ("issues"."status" in ('unresolved', 'resolved', 'ignored'))
);
--> statement-breakpoint
ALTER TABLE "alerts_sent" ADD CONSTRAINT "alerts_sent_issue_id_issues_id_fk" FOREIGN KEY ("issue_id") REFERENCES "public"."issues"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "events" ADD CONSTRAINT "events_issue_id_issues_id_fk" FOREIGN KEY ("issue_id") REFERENCES "public"."issues"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "alerts_sent_issue_idx" ON "alerts_sent" USING btree ("issue_id","sent_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "events_issue_received_idx" ON "events" USING btree ("issue_id","received_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "events_received_idx" ON "events" USING btree ("received_at");--> statement-breakpoint
CREATE UNIQUE INDEX "issues_fingerprint_key" ON "issues" USING btree ("fingerprint");--> statement-breakpoint
CREATE INDEX "issues_status_last_seen_idx" ON "issues" USING btree ("status","last_seen" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "issues_last_seen_idx" ON "issues" USING btree ("last_seen" DESC NULLS LAST);