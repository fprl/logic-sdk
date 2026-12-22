CREATE TABLE "bookings" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"account_id" text NOT NULL,
	"property_id" uuid NOT NULL,
	"enquiry_id" uuid,
	"guest_email" text NOT NULL,
	"check_in" date NOT NULL,
	"check_out" date NOT NULL,
	"total" integer NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"reminded_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "logic_cron_runs" (
	"id" text PRIMARY KEY,
	"ran_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "enquiries" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"account_id" text NOT NULL,
	"property_id" uuid NOT NULL,
	"guest_email" text NOT NULL,
	"message" text NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "availability_holds" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"property_id" uuid NOT NULL,
	"from" date NOT NULL,
	"to" date NOT NULL,
	"reason" text NOT NULL,
	"source_id" text NOT NULL,
	CONSTRAINT "availability_holds_date_range" CHECK ("from" < "to")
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
CREATE TABLE "properties" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"account_id" text NOT NULL,
	"name" text NOT NULL,
	"nightly_rate" integer NOT NULL,
	"cleaning_fee" integer NOT NULL,
	"min_nights" integer DEFAULT 1 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "tasks" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"account_id" text NOT NULL,
	"title" text NOT NULL,
	"booking_id" uuid,
	"status" text DEFAULT 'todo' NOT NULL
);
--> statement-breakpoint
CREATE TABLE "logic_workflow_inbox" (
	"workflow" text,
	"run_id" text,
	"seq" integer,
	"wait" text NOT NULL,
	"value" jsonb NOT NULL,
	CONSTRAINT "logic_workflow_inbox_pkey" PRIMARY KEY("workflow","run_id","seq")
);
--> statement-breakpoint
CREATE TABLE "logic_workflow_runs" (
	"workflow" text,
	"run_id" text,
	"status" text NOT NULL,
	"input" jsonb,
	"output" jsonb,
	"error" jsonb,
	"scope" jsonb NOT NULL,
	"depth" integer NOT NULL,
	"waiting_for" text,
	"wait_step" text,
	"deadline" timestamp with time zone,
	"available_at" timestamp with time zone,
	"receipt" text,
	"claimed_at" timestamp with time zone,
	"created_at" timestamp with time zone NOT NULL,
	"finished_at" timestamp with time zone,
	CONSTRAINT "logic_workflow_runs_pkey" PRIMARY KEY("workflow","run_id")
);
--> statement-breakpoint
CREATE TABLE "logic_workflow_steps" (
	"workflow" text,
	"run_id" text,
	"step" text,
	"kind" text NOT NULL,
	"fn" text,
	"wait" text,
	"input_hash" text,
	"status" text NOT NULL,
	"attempts" integer NOT NULL,
	"max_attempts" integer NOT NULL,
	"result" jsonb,
	"error" jsonb,
	"step_id" text,
	"reservation_receipt" text,
	"created_at" timestamp with time zone NOT NULL,
	"finished_at" timestamp with time zone,
	CONSTRAINT "logic_workflow_steps_pkey" PRIMARY KEY("workflow","run_id","step")
);
--> statement-breakpoint
CREATE INDEX "logic_cron_runs_ran_at" ON "logic_cron_runs" ("ran_at");--> statement-breakpoint
CREATE INDEX "logic_jobs_due" ON "logic_jobs" ("available_at") WHERE "status" = 'pending';--> statement-breakpoint
CREATE UNIQUE INDEX "logic_jobs_unique" ON "logic_jobs" ("unique_key") WHERE status = 'pending' and attempts = 0;--> statement-breakpoint
CREATE INDEX "logic_jobs_order" ON "logic_jobs" ("order_key","seq") WHERE status = 'pending';--> statement-breakpoint
CREATE UNIQUE INDEX "logic_jobs_order_started" ON "logic_jobs" ("order_key") WHERE status = 'pending' AND attempts > 0;--> statement-breakpoint
CREATE INDEX "logic_jobs_failed" ON "logic_jobs" ("failed_at","id") WHERE status = 'failed';--> statement-breakpoint
CREATE INDEX "logic_workflow_runs_due" ON "logic_workflow_runs" ("available_at","created_at","workflow","run_id") WHERE status IN ('waiting', 'running') AND available_at IS NOT NULL;--> statement-breakpoint
-- Added by hand: Drizzle can't describe an exclusion constraint. No two holds of a property overlap, even in a race.
CREATE EXTENSION IF NOT EXISTS btree_gist;--> statement-breakpoint
ALTER TABLE "availability_holds" ADD CONSTRAINT "availability_holds_no_overlap" EXCLUDE USING gist ("property_id" WITH =, daterange("from", "to") WITH &&);
