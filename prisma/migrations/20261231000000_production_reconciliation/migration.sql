-- Production Reconciliation & Hardening Migration
-- Idempotently creates any missing enums, tables, columns, constraints, and indexes
-- so `prisma migrate deploy` succeeds on both fresh and existing databases.

-- ── Missing Enums ────────────────────────────────────────────────────────────
DO $$ BEGIN CREATE TYPE "public"."UserRole" AS ENUM ('MENTEE', 'MENTOR', 'ADMIN', 'SUPER_ADMIN'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE "public"."BookingStatus" AS ENUM ('SCHEDULED', 'COMPLETED', 'CANCELLED', 'NO_SHOW'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE "public"."PayoutStatus" AS ENUM ('PENDING', 'PROCESSING', 'PAID', 'REJECTED'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE "public"."DisputeStatus" AS ENUM ('OPEN', 'UNDER_REVIEW', 'RESOLVED_REFUNDED', 'RESOLVED_REJECTED', 'RESOLVED_RESCHEDULED', 'CLOSED'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE "public"."DisputeReason" AS ENUM ('SESSION_NO_SHOW', 'POOR_QUALITY', 'UNAUTHORIZED_CHARGE', 'MENTOR_UNRESPONSIVE', 'SCHEDULING_CONFLICT', 'OTHER'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE "public"."ModerationTargetType" AS ENUM ('MESSAGE', 'USER_PROFILE', 'REVIEW'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE "public"."ModerationStatus" AS ENUM ('PENDING', 'ACTION_TAKEN', 'DISMISSED'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE "public"."NotificationType" AS ENUM ('MESSAGE', 'BOOKING_CONFIRMED', 'BOOKING_CANCELLED', 'BOOKING_COMPLETED', 'BOOKING_NO_SHOW', 'BOOKING_REMINDER', 'PAYMENT_RECEIVED', 'PAYOUT_PROCESSED', 'DISPUTE_UPDATE', 'SYSTEM'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- ── Reconcile Users ──────────────────────────────────────────────────────────
ALTER TABLE "public"."users"
  ADD COLUMN IF NOT EXISTS "role" "public"."UserRole" NOT NULL DEFAULT 'MENTEE',
  ADD COLUMN IF NOT EXISTS "password_reset_otp_hash" VARCHAR(255),
  ADD COLUMN IF NOT EXISTS "password_reset_otp_expires" TIMESTAMPTZ(6),
  ADD COLUMN IF NOT EXISTS "password_reset_otp_attempts" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "invitation_token" VARCHAR(255),
  ADD COLUMN IF NOT EXISTS "invitation_expires" TIMESTAMPTZ(6),
  ADD COLUMN IF NOT EXISTS "token_version" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "deleted_at" TIMESTAMPTZ(6);

CREATE INDEX IF NOT EXISTS "idx_users_email_verification_token" ON "public"."users"("email_verification_token");
CREATE INDEX IF NOT EXISTS "idx_users_invitation_token" ON "public"."users"("invitation_token");
CREATE INDEX IF NOT EXISTS "idx_users_role_active" ON "public"."users"("role", "is_active");

-- ── Reconcile Mentee Profiles ────────────────────────────────────────────────
ALTER TABLE "public"."mentee_profiles"
  ADD COLUMN IF NOT EXISTS "avatar_url" VARCHAR(512),
  ADD COLUMN IF NOT EXISTS "headline" VARCHAR(255),
  ADD COLUMN IF NOT EXISTS "completed_goals" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  ADD COLUMN IF NOT EXISTS "interests" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  ADD COLUMN IF NOT EXISTS "current_role" VARCHAR(255),
  ADD COLUMN IF NOT EXISTS "education_background" TEXT,
  ADD COLUMN IF NOT EXISTS "years_of_experience" INTEGER,
  ADD COLUMN IF NOT EXISTS "experience_level" VARCHAR(32),
  ADD COLUMN IF NOT EXISTS "availability" JSONB,
  ADD COLUMN IF NOT EXISTS "onboarding_completed" BOOLEAN NOT NULL DEFAULT false;

-- Convert mentee_profiles.goals from TEXT to TEXT[] if needed
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'mentee_profiles'
      AND column_name = 'goals' AND data_type = 'text'
  ) THEN
    ALTER TABLE "public"."mentee_profiles"
      ALTER COLUMN "goals" TYPE TEXT[] USING CASE WHEN "goals" IS NULL OR "goals" = '' THEN ARRAY[]::TEXT[] ELSE ARRAY["goals"] END;
    ALTER TABLE "public"."mentee_profiles"
      ALTER COLUMN "goals" SET DEFAULT ARRAY[]::TEXT[],
      ALTER COLUMN "goals" SET NOT NULL;
  END IF;
END $$;

-- ── Reconcile Mentor Profiles ────────────────────────────────────────────────
ALTER TABLE "public"."mentor_profiles"
  ADD COLUMN IF NOT EXISTS "slug" VARCHAR(255),
  ADD COLUMN IF NOT EXISTS "headline" VARCHAR(255),
  ADD COLUMN IF NOT EXISTS "years_of_experience" INTEGER,
  ADD COLUMN IF NOT EXISTS "linkedin_url" VARCHAR(512),
  ADD COLUMN IF NOT EXISTS "github_url" VARCHAR(512),
  ADD COLUMN IF NOT EXISTS "id_document_url" VARCHAR(512),
  ADD COLUMN IF NOT EXISTS "cv_url" VARCHAR(512),
  ADD COLUMN IF NOT EXISTS "rating_avg" DOUBLE PRECISION NOT NULL DEFAULT 0.0,
  ADD COLUMN IF NOT EXISTS "review_count" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "rejection_reason" TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS "mentor_profiles_slug_key" ON "public"."mentor_profiles"("slug");
CREATE INDEX IF NOT EXISTS "idx_mentor_profiles_verified_status" ON "public"."mentor_profiles"("is_verified", "onboarding_status");
CREATE INDEX IF NOT EXISTS "idx_mentor_profiles_rating_avg" ON "public"."mentor_profiles"("rating_avg");

-- ── Reconcile Mentorships ────────────────────────────────────────────────────
ALTER TABLE "public"."mentorships"
  ADD COLUMN IF NOT EXISTS "cancellation_reason" TEXT;

-- ── Reconcile Payments ───────────────────────────────────────────────────────
ALTER TABLE "public"."payments"
  ADD COLUMN IF NOT EXISTS "commission_rate" DOUBLE PRECISION,
  ADD COLUMN IF NOT EXISTS "commission_amount" BIGINT;

CREATE UNIQUE INDEX IF NOT EXISTS "payments_provider_reference_key" ON "public"."payments"("provider_reference") WHERE "provider_reference" IS NOT NULL;
CREATE INDEX IF NOT EXISTS "idx_payments_user_status" ON "public"."payments"("user_id", "status");
CREATE INDEX IF NOT EXISTS "idx_payments_status_created" ON "public"."payments"("status", "created_at");

-- ── Reconcile Reviews ────────────────────────────────────────────────────────
CREATE UNIQUE INDEX IF NOT EXISTS "uq_review_mentorship_reviewer" ON "public"."reviews"("mentorship_id", "reviewer_id");
CREATE INDEX IF NOT EXISTS "idx_reviews_reviewer" ON "public"."reviews"("reviewer_id");

-- ── Missing Tables ───────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS "public"."admin_audit_logs" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "admin_id" UUID NOT NULL,
  "action" VARCHAR(100) NOT NULL,
  "target_id" UUID NOT NULL,
  "details" JSONB,
  "ip_address" VARCHAR(45),
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "admin_audit_logs_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "admin_audit_logs_admin_id_fkey" FOREIGN KEY ("admin_id") REFERENCES "public"."users"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE INDEX IF NOT EXISTS "idx_admin_audit_admin_created" ON "public"."admin_audit_logs"("admin_id", "created_at");
CREATE INDEX IF NOT EXISTS "idx_admin_audit_target" ON "public"."admin_audit_logs"("target_id");
CREATE INDEX IF NOT EXISTS "idx_admin_audit_created" ON "public"."admin_audit_logs"("created_at");

CREATE TABLE IF NOT EXISTS "public"."categories" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "name" VARCHAR(255) NOT NULL,
  "slug" VARCHAR(255) NOT NULL,
  "description" TEXT,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "categories_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "categories_name_key" ON "public"."categories"("name");
CREATE UNIQUE INDEX IF NOT EXISTS "categories_slug_key" ON "public"."categories"("slug");

CREATE TABLE IF NOT EXISTS "public"."mentor_categories" (
  "mentor_profile_id" UUID NOT NULL,
  "category_id" UUID NOT NULL,
  CONSTRAINT "mentor_categories_pkey" PRIMARY KEY ("mentor_profile_id", "category_id"),
  CONSTRAINT "mentor_categories_mentor_profile_id_fkey" FOREIGN KEY ("mentor_profile_id") REFERENCES "public"."mentor_profiles"("id") ON DELETE CASCADE ON UPDATE NO ACTION,
  CONSTRAINT "mentor_categories_category_id_fkey" FOREIGN KEY ("category_id") REFERENCES "public"."categories"("id") ON DELETE CASCADE ON UPDATE NO ACTION
);

CREATE TABLE IF NOT EXISTS "public"."bookings" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "mentorship_id" UUID NOT NULL,
  "mentor_id" UUID NOT NULL,
  "mentee_id" UUID NOT NULL,
  "scheduled_at" TIMESTAMPTZ(6) NOT NULL,
  "duration_minutes" INTEGER NOT NULL DEFAULT 60,
  "status" "public"."BookingStatus" NOT NULL DEFAULT 'SCHEDULED',
  "meeting_link" VARCHAR(512),
  "calendar_event_id" VARCHAR(255),
  "session_notes" TEXT,
  "reminder_sent_at" TIMESTAMPTZ(6),
  "cancellation_reason" TEXT,
  "cancelled_by" VARCHAR(32),
  "cancelled_at" TIMESTAMPTZ(6),
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "bookings_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "bookings_mentorship_id_fkey" FOREIGN KEY ("mentorship_id") REFERENCES "public"."mentorships"("id") ON DELETE CASCADE ON UPDATE NO ACTION,
  CONSTRAINT "bookings_mentee_id_fkey" FOREIGN KEY ("mentee_id") REFERENCES "public"."users"("id") ON DELETE RESTRICT ON UPDATE NO ACTION,
  CONSTRAINT "bookings_mentor_id_fkey" FOREIGN KEY ("mentor_id") REFERENCES "public"."mentor_profiles"("id") ON DELETE RESTRICT ON UPDATE NO ACTION
);
ALTER TABLE "public"."bookings"
  ADD COLUMN IF NOT EXISTS "calendar_event_id" VARCHAR(255),
  ADD COLUMN IF NOT EXISTS "session_notes" TEXT,
  ADD COLUMN IF NOT EXISTS "reminder_sent_at" TIMESTAMPTZ(6);
CREATE INDEX IF NOT EXISTS "idx_bookings_mentor_scheduled" ON "public"."bookings"("mentor_id", "scheduled_at");
CREATE INDEX IF NOT EXISTS "idx_bookings_mentee_scheduled" ON "public"."bookings"("mentee_id", "scheduled_at");
CREATE INDEX IF NOT EXISTS "idx_bookings_mentorship" ON "public"."bookings"("mentorship_id");
CREATE INDEX IF NOT EXISTS "idx_bookings_status_scheduled" ON "public"."bookings"("status", "scheduled_at");

CREATE TABLE IF NOT EXISTS "public"."blackout_dates" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "mentor_profile_id" UUID NOT NULL,
  "date" DATE NOT NULL,
  "reason" VARCHAR(255),
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "blackout_dates_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "blackout_dates_mentor_profile_id_fkey" FOREIGN KEY ("mentor_profile_id") REFERENCES "public"."mentor_profiles"("id") ON DELETE CASCADE ON UPDATE NO ACTION
);
CREATE UNIQUE INDEX IF NOT EXISTS "uq_blackout_mentor_date" ON "public"."blackout_dates"("mentor_profile_id", "date");
CREATE INDEX IF NOT EXISTS "idx_blackouts_mentor" ON "public"."blackout_dates"("mentor_profile_id");

CREATE TABLE IF NOT EXISTS "public"."webhook_deliveries" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "provider" VARCHAR(32) NOT NULL,
  "delivery_id" VARCHAR(255) NOT NULL,
  "event" VARCHAR(100) NOT NULL,
  "processed_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "webhook_deliveries_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "webhook_deliveries_delivery_id_key" ON "public"."webhook_deliveries"("delivery_id");
CREATE INDEX IF NOT EXISTS "idx_webhook_deliveries_provider" ON "public"."webhook_deliveries"("provider", "processed_at");

CREATE TABLE IF NOT EXISTS "public"."conversations" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "mentorship_id" UUID,
  "participant1_id" UUID NOT NULL,
  "participant2_id" UUID NOT NULL,
  "last_message_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "conversations_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "conversations_mentorship_id_fkey" FOREIGN KEY ("mentorship_id") REFERENCES "public"."mentorships"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT "conversations_participant1_id_fkey" FOREIGN KEY ("participant1_id") REFERENCES "public"."users"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "conversations_participant2_id_fkey" FOREIGN KEY ("participant2_id") REFERENCES "public"."users"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS "conversations_mentorship_id_key" ON "public"."conversations"("mentorship_id");
CREATE UNIQUE INDEX IF NOT EXISTS "uq_conversation_participants" ON "public"."conversations"("participant1_id", "participant2_id");
CREATE INDEX IF NOT EXISTS "conversations_participant1_id_idx" ON "public"."conversations"("participant1_id");
CREATE INDEX IF NOT EXISTS "conversations_participant2_id_idx" ON "public"."conversations"("participant2_id");

CREATE TABLE IF NOT EXISTS "public"."messages" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "conversation_id" UUID NOT NULL,
  "sender_id" UUID NOT NULL,
  "content" TEXT NOT NULL,
  "is_read" BOOLEAN NOT NULL DEFAULT false,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "messages_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "messages_conversation_id_fkey" FOREIGN KEY ("conversation_id") REFERENCES "public"."conversations"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "messages_sender_id_fkey" FOREIGN KEY ("sender_id") REFERENCES "public"."users"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE INDEX IF NOT EXISTS "messages_conversation_id_created_at_idx" ON "public"."messages"("conversation_id", "created_at");
CREATE INDEX IF NOT EXISTS "messages_sender_id_idx" ON "public"."messages"("sender_id");

CREATE TABLE IF NOT EXISTS "public"."message_attachments" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "message_id" UUID,
  "uploaded_by_id" UUID,
  "file_name" VARCHAR(255) NOT NULL,
  "file_url" VARCHAR(512) NOT NULL,
  "file_type" VARCHAR(100) NOT NULL,
  "file_size" INTEGER NOT NULL,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "message_attachments_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "message_attachments_message_id_fkey" FOREIGN KEY ("message_id") REFERENCES "public"."messages"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
ALTER TABLE "public"."message_attachments"
  ADD COLUMN IF NOT EXISTS "uploaded_by_id" UUID;
CREATE INDEX IF NOT EXISTS "message_attachments_message_id_idx" ON "public"."message_attachments"("message_id");
CREATE INDEX IF NOT EXISTS "message_attachments_uploaded_by_id_idx" ON "public"."message_attachments"("uploaded_by_id");

CREATE TABLE IF NOT EXISTS "public"."payouts" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "mentor_id" UUID NOT NULL,
  "amount" BIGINT NOT NULL,
  "currency" VARCHAR(10) NOT NULL DEFAULT 'XAF',
  "provider" VARCHAR(32) NOT NULL,
  "account_number" VARCHAR(100) NOT NULL,
  "account_name" VARCHAR(255),
  "status" "public"."PayoutStatus" NOT NULL DEFAULT 'PENDING',
  "transaction_ref" VARCHAR(255),
  "rejection_reason" TEXT,
  "processed_at" TIMESTAMPTZ(6),
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "payouts_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "payouts_mentor_id_fkey" FOREIGN KEY ("mentor_id") REFERENCES "public"."mentor_profiles"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS "payouts_transaction_ref_key" ON "public"."payouts"("transaction_ref") WHERE "transaction_ref" IS NOT NULL;
CREATE INDEX IF NOT EXISTS "payouts_mentor_id_idx" ON "public"."payouts"("mentor_id");
CREATE INDEX IF NOT EXISTS "payouts_status_idx" ON "public"."payouts"("status");

CREATE TABLE IF NOT EXISTS "public"."disputes" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "mentorship_id" UUID,
  "booking_id" UUID,
  "raised_by_id" UUID NOT NULL,
  "target_user_id" UUID,
  "reason" "public"."DisputeReason" NOT NULL DEFAULT 'OTHER',
  "title" VARCHAR(255) NOT NULL,
  "description" TEXT NOT NULL,
  "status" "public"."DisputeStatus" NOT NULL DEFAULT 'OPEN',
  "resolution_notes" TEXT,
  "resolved_at" TIMESTAMPTZ(6),
  "refund_amount" BIGINT,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "disputes_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "disputes_raised_by_id_fkey" FOREIGN KEY ("raised_by_id") REFERENCES "public"."users"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "disputes_target_user_id_fkey" FOREIGN KEY ("target_user_id") REFERENCES "public"."users"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT "disputes_mentorship_id_fkey" FOREIGN KEY ("mentorship_id") REFERENCES "public"."mentorships"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT "disputes_booking_id_fkey" FOREIGN KEY ("booking_id") REFERENCES "public"."bookings"("id") ON DELETE SET NULL ON UPDATE CASCADE
);
CREATE INDEX IF NOT EXISTS "disputes_raised_by_id_idx" ON "public"."disputes"("raised_by_id");
CREATE INDEX IF NOT EXISTS "disputes_target_user_id_idx" ON "public"."disputes"("target_user_id");
CREATE INDEX IF NOT EXISTS "disputes_mentorship_id_idx" ON "public"."disputes"("mentorship_id");
CREATE INDEX IF NOT EXISTS "disputes_booking_id_idx" ON "public"."disputes"("booking_id");
CREATE INDEX IF NOT EXISTS "disputes_status_idx" ON "public"."disputes"("status");

CREATE TABLE IF NOT EXISTS "public"."moderation_reports" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "reporter_id" UUID NOT NULL,
  "target_type" "public"."ModerationTargetType" NOT NULL,
  "target_id" UUID NOT NULL,
  "reason" VARCHAR(255) NOT NULL,
  "details" TEXT,
  "status" "public"."ModerationStatus" NOT NULL DEFAULT 'PENDING',
  "action_taken" VARCHAR(100),
  "notes" TEXT,
  "resolved_at" TIMESTAMPTZ(6),
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "moderation_reports_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "moderation_reports_reporter_id_fkey" FOREIGN KEY ("reporter_id") REFERENCES "public"."users"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE INDEX IF NOT EXISTS "moderation_reports_reporter_id_idx" ON "public"."moderation_reports"("reporter_id");
CREATE INDEX IF NOT EXISTS "moderation_reports_status_idx" ON "public"."moderation_reports"("status");
CREATE INDEX IF NOT EXISTS "moderation_reports_target_type_idx" ON "public"."moderation_reports"("target_type");

CREATE TABLE IF NOT EXISTS "public"."platform_settings" (
  "key" VARCHAR(100) NOT NULL,
  "value" TEXT NOT NULL,
  "description" VARCHAR(255),
  "updated_by" UUID,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "platform_settings_pkey" PRIMARY KEY ("key")
);

CREATE TABLE IF NOT EXISTS "public"."notifications" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "user_id" UUID NOT NULL,
  "type" "public"."NotificationType" NOT NULL DEFAULT 'SYSTEM',
  "title" VARCHAR(255) NOT NULL,
  "message" TEXT NOT NULL,
  "data" JSONB,
  "is_read" BOOLEAN NOT NULL DEFAULT false,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "notifications_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "notifications_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX IF NOT EXISTS "notifications_user_id_is_read_idx" ON "public"."notifications"("user_id", "is_read");
CREATE INDEX IF NOT EXISTS "notifications_user_id_created_at_idx" ON "public"."notifications"("user_id", "created_at");
