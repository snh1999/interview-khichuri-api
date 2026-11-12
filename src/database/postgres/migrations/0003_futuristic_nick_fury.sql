ALTER TYPE "public"."company_provider" ADD VALUE 'json';--> statement-breakpoint
ALTER TYPE "public"."job_provider" ADD VALUE 'json' BEFORE 'manual';--> statement-breakpoint
CREATE TABLE "feedback" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"type" text NOT NULL,
	"message" text NOT NULL,
	"route" text NOT NULL,
	"user_agent" text,
	"status" text,
	"user_id" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "api_key" ALTER COLUMN "provider" SET DATA TYPE text;--> statement-breakpoint
DROP TYPE "public"."provider";--> statement-breakpoint
CREATE TYPE "public"."provider" AS ENUM('google', 'openai', 'groq', 'openrouter', 'mistral', 'cerebras', 'cloudflare', 'custom');--> statement-breakpoint
ALTER TABLE "api_key" ALTER COLUMN "provider" SET DATA TYPE "public"."provider" USING "provider"::"public"."provider";--> statement-breakpoint
ALTER TABLE "companies" ADD COLUMN "allowed_host" text;--> statement-breakpoint
ALTER TABLE "companies" ADD COLUMN "api_url" text;--> statement-breakpoint
ALTER TABLE "companies" ADD COLUMN "api_mapping" jsonb;--> statement-breakpoint
ALTER TABLE "companies" ADD COLUMN "failure_kind" text;--> statement-breakpoint
ALTER TABLE "companies" ADD COLUMN "page_kind" text;--> statement-breakpoint
ALTER TABLE "api_key" ADD COLUMN IF NOT EXISTS "base_url" text;--> statement-breakpoint
ALTER TABLE "feedback" ADD CONSTRAINT "feedback_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_feedback_type_created" ON "feedback" USING btree ("type","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "idx_feedback_status" ON "feedback" USING btree ("status");--> statement-breakpoint
CREATE INDEX "idx_feedback_user" ON "feedback" USING btree ("user_id");