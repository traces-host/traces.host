-- Extensions must exist before the tables/indexes that use them (gin_trgm_ops, unaccent()).
-- On Railway, verify availability first: SELECT * FROM pg_available_extensions;
CREATE EXTENSION IF NOT EXISTS pg_trgm;--> statement-breakpoint
CREATE EXTENSION IF NOT EXISTS unaccent;
