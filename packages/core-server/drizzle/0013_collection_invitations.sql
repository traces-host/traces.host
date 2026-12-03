ALTER TABLE "collection_members" ADD COLUMN "status" text DEFAULT 'active' NOT NULL;--> statement-breakpoint
ALTER TABLE "collection_members" ADD COLUMN "accepted_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "collection_members" ADD CONSTRAINT "collection_members_status_ck" CHECK ("collection_members"."status" in ('invited', 'active'));