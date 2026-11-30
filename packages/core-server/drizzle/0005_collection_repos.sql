CREATE TABLE "collection_likes" (
	"collection_id" text NOT NULL,
	"user_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "collection_likes_collection_id_user_id_pk" PRIMARY KEY("collection_id","user_id")
);
--> statement-breakpoint
CREATE TABLE "collection_members" (
	"collection_id" text NOT NULL,
	"user_id" text NOT NULL,
	"role" text DEFAULT 'contributor' NOT NULL,
	"added_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "collection_members_collection_id_user_id_pk" PRIMARY KEY("collection_id","user_id"),
	CONSTRAINT "collection_members_role_ck" CHECK ("collection_members"."role" in ('contributor'))
);
--> statement-breakpoint
CREATE TABLE "collection_redirects" (
	"owner_id" text NOT NULL,
	"old_name" text NOT NULL,
	"collection_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "collection_redirects_owner_id_old_name_pk" PRIMARY KEY("owner_id","old_name")
);
--> statement-breakpoint
ALTER TABLE "collection_items" ADD COLUMN "added_by" text;--> statement-breakpoint
ALTER TABLE "collections" ADD COLUMN "name" text;--> statement-breakpoint
ALTER TABLE "collections" ADD COLUMN "readme" text;--> statement-breakpoint
ALTER TABLE "collections" ADD COLUMN "tags" text[] DEFAULT '{}'::text[] NOT NULL;--> statement-breakpoint
ALTER TABLE "collections" ADD COLUMN "like_count" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "collections" ADD COLUMN "download_count" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "collections" ADD COLUMN "hidden_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "collections" ADD COLUMN "hidden_reason" text;--> statement-breakpoint
ALTER TABLE "uploads" ADD COLUMN "collection_id" text;--> statement-breakpoint
-- Backfill repo names from the old (non-unique) slugs. Duplicates within an owner get a
-- suffix from the (unique, alphanumeric) id; empty slugs fall back to the lowercased id.
UPDATE "collections" AS c SET "name" = n.name
FROM (
	SELECT "id",
		CASE
			WHEN coalesce("slug", '') !~ '^[a-z0-9]' THEN lower("id")
			WHEN row_number() OVER (PARTITION BY "owner_id", "slug" ORDER BY "created_at", "id") = 1 THEN left("slug", 64)
			ELSE left("slug", 50) || '-' || lower(right("id", 12))
		END AS name
	FROM "collections"
) AS n
WHERE c."id" = n."id";--> statement-breakpoint
ALTER TABLE "collections" ALTER COLUMN "name" SET NOT NULL;--> statement-breakpoint
UPDATE "collection_items" AS ci SET "added_by" = c."owner_id" FROM "collections" AS c WHERE c."id" = ci."collection_id";--> statement-breakpoint
ALTER TABLE "collections" DROP COLUMN "slug";--> statement-breakpoint
ALTER TABLE "collection_likes" ADD CONSTRAINT "collection_likes_collection_id_collections_id_fk" FOREIGN KEY ("collection_id") REFERENCES "public"."collections"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "collection_likes" ADD CONSTRAINT "collection_likes_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "collection_members" ADD CONSTRAINT "collection_members_collection_id_collections_id_fk" FOREIGN KEY ("collection_id") REFERENCES "public"."collections"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "collection_members" ADD CONSTRAINT "collection_members_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "collection_members" ADD CONSTRAINT "collection_members_added_by_users_id_fk" FOREIGN KEY ("added_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "collection_redirects" ADD CONSTRAINT "collection_redirects_owner_id_users_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "collection_redirects" ADD CONSTRAINT "collection_redirects_collection_id_collections_id_fk" FOREIGN KEY ("collection_id") REFERENCES "public"."collections"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "collection_likes_recent_idx" ON "collection_likes" USING btree ("collection_id","created_at");--> statement-breakpoint
CREATE INDEX "collection_likes_user_idx" ON "collection_likes" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "collection_members_user_idx" ON "collection_members" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "collection_redirects_collection_idx" ON "collection_redirects" USING btree ("collection_id");--> statement-breakpoint
ALTER TABLE "collection_items" ADD CONSTRAINT "collection_items_added_by_users_id_fk" FOREIGN KEY ("added_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "uploads" ADD CONSTRAINT "uploads_collection_id_collections_id_fk" FOREIGN KEY ("collection_id") REFERENCES "public"."collections"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "collections_owner_name_uq" ON "collections" USING btree ("owner_id","name");--> statement-breakpoint
CREATE INDEX "collections_visibility_updated_idx" ON "collections" USING btree ("visibility","updated_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "collections_title_trgm" ON "collections" USING gin ("title" gin_trgm_ops);--> statement-breakpoint
CREATE INDEX "collections_name_trgm" ON "collections" USING gin ("name" gin_trgm_ops);--> statement-breakpoint
CREATE INDEX "collections_tags_gin" ON "collections" USING gin ("tags");--> statement-breakpoint
ALTER TABLE "collections" ADD CONSTRAINT "collections_name_ck" CHECK ("collections"."name" ~ '^[a-z0-9][a-z0-9._-]{0,63}$');