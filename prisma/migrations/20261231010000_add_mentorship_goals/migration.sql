-- Create mentorship_goals table for mentor-assigned learning goals scoped per mentorship/mentor
CREATE TABLE IF NOT EXISTS "public"."mentorship_goals" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "mentorship_id" UUID NOT NULL,
  "mentor_id" UUID NOT NULL,
  "mentee_id" UUID NOT NULL,
  "title" VARCHAR(255) NOT NULL,
  "description" TEXT,
  "is_completed" BOOLEAN NOT NULL DEFAULT false,
  "completed_at" TIMESTAMPTZ(6),
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "mentorship_goals_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "mentorship_goals_mentorship_id_fkey" FOREIGN KEY ("mentorship_id") REFERENCES "public"."mentorships"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "mentorship_goals_mentor_id_fkey" FOREIGN KEY ("mentor_id") REFERENCES "public"."mentor_profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "mentorship_goals_mentee_id_fkey" FOREIGN KEY ("mentee_id") REFERENCES "public"."users"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX IF NOT EXISTS "idx_mentorship_goals_mentorship" ON "public"."mentorship_goals"("mentorship_id");
CREATE INDEX IF NOT EXISTS "idx_mentorship_goals_mentee" ON "public"."mentorship_goals"("mentee_id");
CREATE INDEX IF NOT EXISTS "idx_mentorship_goals_mentor" ON "public"."mentorship_goals"("mentor_id");
