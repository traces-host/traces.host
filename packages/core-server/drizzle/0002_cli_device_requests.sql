CREATE TABLE "cli_device_requests" (
	"id" text PRIMARY KEY NOT NULL,
	"device_code_hash" text NOT NULL,
	"user_code" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"user_id" text,
	"client_info" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"interval_sec" integer DEFAULT 5 NOT NULL,
	"last_polled_at" timestamp with time zone,
	"api_key_id" text,
	"expires_at" timestamp with time zone NOT NULL,
	"decided_at" timestamp with time zone,
	"consumed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "cli_device_requests_status_ck" CHECK ("cli_device_requests"."status" in ('pending', 'approved', 'denied', 'expired', 'consumed'))
);
--> statement-breakpoint
ALTER TABLE "cli_device_requests" ADD CONSTRAINT "cli_device_requests_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "cli_device_requests_device_code_hash_uq" ON "cli_device_requests" USING btree ("device_code_hash");--> statement-breakpoint
CREATE UNIQUE INDEX "cli_device_requests_user_code_uq" ON "cli_device_requests" USING btree ("user_code");--> statement-breakpoint
CREATE INDEX "cli_device_requests_expires_idx" ON "cli_device_requests" USING btree ("expires_at");