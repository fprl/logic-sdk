CREATE TABLE "logic_cron_runs" (
	"id" text PRIMARY KEY,
	"ran_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "logic_jobs" (
	"id" text PRIMARY KEY,
	"job" jsonb NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"available_at" timestamp with time zone DEFAULT now() NOT NULL,
	"receipt" text,
	"claimed_at" timestamp with time zone,
	"last_error" text,
	"failed_at" timestamp with time zone,
	"unique_key" text,
	"order_key" text,
	"seq" bigserial,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "orders" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"customer_id" text NOT NULL,
	"status" text DEFAULT 'placed' NOT NULL,
	"items" jsonb NOT NULL,
	"total" integer NOT NULL,
	"created_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "products" (
	"sku" text PRIMARY KEY,
	"name" text NOT NULL,
	"price" integer NOT NULL,
	"stock" integer NOT NULL,
	CONSTRAINT "products_stock_nonnegative" CHECK ("stock" >= 0)
);
--> statement-breakpoint
CREATE INDEX "logic_cron_runs_ran_at" ON "logic_cron_runs" ("ran_at");--> statement-breakpoint
CREATE INDEX "logic_jobs_due" ON "logic_jobs" ("available_at") WHERE "status" = 'pending';--> statement-breakpoint
CREATE UNIQUE INDEX "logic_jobs_unique" ON "logic_jobs" ("unique_key") WHERE status = 'pending' and attempts = 0;--> statement-breakpoint
CREATE INDEX "logic_jobs_order" ON "logic_jobs" ("order_key","seq") WHERE status = 'pending';--> statement-breakpoint
CREATE UNIQUE INDEX "logic_jobs_order_started" ON "logic_jobs" ("order_key") WHERE status = 'pending' AND attempts > 0;--> statement-breakpoint
CREATE INDEX "logic_jobs_failed" ON "logic_jobs" ("failed_at","id") WHERE status = 'failed';