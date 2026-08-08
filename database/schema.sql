-- =============================================================================
-- AI Resume Screening & Candidate Ranking System
-- Database Schema (PostgreSQL / Supabase)
-- =============================================================================
-- Run this file in the Supabase SQL Editor or via psql against your database.
-- Requires: PostgreSQL 14+ (Supabase compatible)
-- =============================================================================

-- Extensions
CREATE EXTENSION IF NOT EXISTS "pgcrypto";

-- =============================================================================
-- ENUM TYPES
-- =============================================================================

CREATE TYPE ai_recommendation AS ENUM (
  'STRONG_MATCH',
  'MAYBE',
  'REJECT'
);

CREATE TYPE recruiter_decision AS ENUM (
  'PENDING',
  'SHORTLISTED',
  'INTERVIEW',
  'REJECTED',
  'HIRED'
);

CREATE TYPE review_status AS ENUM (
  'AI_REVIEWED',
  'HUMAN_REVIEW_PENDING',
  'SHORTLISTED',
  'INTERVIEW',
  'REJECTED',
  'HIRED'
);

CREATE TYPE analysis_status AS ENUM (
  'PENDING',
  'PROCESSING',
  'COMPLETED',
  'ERROR'
);

CREATE TYPE event_severity AS ENUM (
  'INFO',
  'WARN',
  'ERROR'
);

CREATE TYPE screening_event_type AS ENUM (
  'SUBMISSION_RECEIVED',
  'VALIDATION_ERROR',
  'DUPLICATE_SUBMISSION',
  'JOB_LOOKUP_FAILED',
  'PDF_EXTRACTION_FAILED',
  'AI_ANALYSIS_STARTED',
  'AI_ANALYSIS_FAILED',
  'AI_VALIDATION_FAILED',
  'ANALYSIS_COMPLETED',
  'DATABASE_ERROR',
  'EMAIL_NOTIFICATION_SENT',
  'EMAIL_NOTIFICATION_FAILED',
  'RECRUITER_DECISION_UPDATED',
  'RECRUITER_NOTE_ADDED'
);

-- =============================================================================
-- TABLES
-- =============================================================================

-- Jobs: open positions with structured requirements
CREATE TABLE jobs (
  id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  title                 TEXT NOT NULL,
  description           TEXT NOT NULL,
  required_skills       JSONB NOT NULL DEFAULT '[]'::jsonb,
  preferred_skills      JSONB NOT NULL DEFAULT '[]'::jsonb,
  minimum_experience    INTEGER NOT NULL DEFAULT 0 CHECK (minimum_experience >= 0),
  education_requirements JSONB NOT NULL DEFAULT '[]'::jsonb,
  certification_requirements JSONB NOT NULL DEFAULT '[]'::jsonb,
  responsibilities      JSONB NOT NULL DEFAULT '[]'::jsonb,
  is_active             BOOLEAN NOT NULL DEFAULT true,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT now()
);

COMMENT ON TABLE jobs IS 'Job postings with structured requirements used for AI resume matching.';
COMMENT ON COLUMN jobs.required_skills IS 'JSON array of required skill strings, e.g. ["Figma", "UX Research"].';
COMMENT ON COLUMN jobs.preferred_skills IS 'JSON array of preferred (nice-to-have) skill strings.';
COMMENT ON COLUMN jobs.education_requirements IS 'JSON array of education requirements, e.g. ["Bachelor in Design"].';
COMMENT ON COLUMN jobs.certification_requirements IS 'JSON array of certification requirements when relevant.';
COMMENT ON COLUMN jobs.responsibilities IS 'JSON array of responsibility strings from the job description.';

-- Candidates: minimal PII — only what is needed for recruitment workflow
CREATE TABLE candidates (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name        TEXT NOT NULL,
  email       TEXT NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),

  CONSTRAINT candidates_email_format CHECK (
    email ~* '^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$'
  )
);

COMMENT ON TABLE candidates IS 'Candidate records. Stores only name and email required for recruitment contact.';
COMMENT ON COLUMN candidates.email IS 'Used for duplicate detection per job submission. Not used in AI scoring.';

-- Resumes: file metadata and storage reference (binary stored in Supabase Storage)
CREATE TABLE resumes (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  candidate_id  UUID NOT NULL REFERENCES candidates(id) ON DELETE CASCADE,
  job_id        UUID NOT NULL REFERENCES jobs(id) ON DELETE RESTRICT,
  file_name     TEXT NOT NULL,
  file_type     TEXT NOT NULL DEFAULT 'application/pdf',
  file_size     INTEGER CHECK (file_size IS NULL OR file_size > 0),
  file_hash     TEXT NOT NULL,
  storage_path  TEXT NOT NULL,
  uploaded_at   TIMESTAMPTZ NOT NULL DEFAULT now(),

  CONSTRAINT resumes_file_type_pdf CHECK (file_type = 'application/pdf'),
  CONSTRAINT resumes_unique_submission UNIQUE (candidate_id, job_id, file_hash)
);

COMMENT ON TABLE resumes IS 'Resume upload metadata. PDF binary stored in private Supabase Storage bucket.';
COMMENT ON COLUMN resumes.file_hash IS 'SHA-256 hash of the PDF file for duplicate detection.';
COMMENT ON COLUMN resumes.storage_path IS 'Private storage path, e.g. resumes/{job_id}/{candidate_id}/{filename}.';

-- Resume analysis: AI extraction results and recruiter review state
CREATE TABLE resume_analysis (
  id                      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  candidate_id            UUID NOT NULL REFERENCES candidates(id) ON DELETE CASCADE,
  job_id                  UUID NOT NULL REFERENCES jobs(id) ON DELETE RESTRICT,
  resume_id               UUID NOT NULL REFERENCES resumes(id) ON DELETE CASCADE,
  candidate_summary       TEXT,
  skills                  JSONB NOT NULL DEFAULT '[]'::jsonb,
  matched_required_skills JSONB NOT NULL DEFAULT '[]'::jsonb,
  missing_required_skills JSONB NOT NULL DEFAULT '[]'::jsonb,
  matched_preferred_skills JSONB NOT NULL DEFAULT '[]'::jsonb,
  experience_years        NUMERIC(4,1) CHECK (experience_years IS NULL OR experience_years >= 0),
  relevant_experience     JSONB NOT NULL DEFAULT '[]'::jsonb,
  education               JSONB NOT NULL DEFAULT '[]'::jsonb,
  certifications          JSONB NOT NULL DEFAULT '[]'::jsonb,
  projects                JSONB NOT NULL DEFAULT '[]'::jsonb,
  strengths               JSONB NOT NULL DEFAULT '[]'::jsonb,
  gaps                    JSONB NOT NULL DEFAULT '[]'::jsonb,
  evidence                JSONB NOT NULL DEFAULT '[]'::jsonb,
  ai_recommendation       ai_recommendation,
  recruiter_decision      recruiter_decision NOT NULL DEFAULT 'PENDING',
  review_status           review_status NOT NULL DEFAULT 'HUMAN_REVIEW_PENDING',
  analysis_status         analysis_status NOT NULL DEFAULT 'PENDING',
  error_message           TEXT,
  created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
  reviewed_at             TIMESTAMPTZ,

  CONSTRAINT resume_analysis_one_per_resume UNIQUE (resume_id)
);

COMMENT ON TABLE resume_analysis IS 'AI-generated resume analysis. ai_recommendation is advisory; recruiter_decision is authoritative.';
COMMENT ON COLUMN resume_analysis.ai_recommendation IS 'AI advisory recommendation based on match score thresholds.';
COMMENT ON COLUMN resume_analysis.recruiter_decision IS 'Human recruiter hiring decision — separate from AI recommendation.';
COMMENT ON COLUMN resume_analysis.review_status IS 'Current stage in the human-in-the-loop review workflow.';
COMMENT ON COLUMN resume_analysis.evidence IS 'Array of {claim, resume_quote} objects supporting AI findings.';

-- Candidate scores: transparent, explainable scoring breakdown
CREATE TABLE candidate_scores (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  analysis_id       UUID NOT NULL REFERENCES resume_analysis(id) ON DELETE CASCADE,
  match_score       INTEGER NOT NULL CHECK (match_score >= 0 AND match_score <= 100),
  score_breakdown   JSONB NOT NULL DEFAULT '{}'::jsonb,
  score_explanation TEXT NOT NULL DEFAULT '',
  scoring_weights   JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),

  CONSTRAINT candidate_scores_one_per_analysis UNIQUE (analysis_id),
  CONSTRAINT candidate_scores_breakdown_keys CHECK (
    score_breakdown ? 'required_skills'
    AND score_breakdown ? 'experience'
    AND score_breakdown ? 'preferred_skills'
    AND score_breakdown ? 'education_certifications'
    AND score_breakdown ? 'projects'
  )
);

COMMENT ON TABLE candidate_scores IS 'Deterministic match scores computed by n8n workflow, not by the LLM.';
COMMENT ON COLUMN candidate_scores.score_breakdown IS 'Points per category: required_skills, experience, preferred_skills, education_certifications, projects.';
COMMENT ON COLUMN candidate_scores.scoring_weights IS 'Snapshot of weights used at scoring time for auditability.';

-- Screening events: audit log for workflow events and errors
CREATE TABLE screening_events (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  candidate_id  UUID REFERENCES candidates(id) ON DELETE SET NULL,
  job_id        UUID REFERENCES jobs(id) ON DELETE SET NULL,
  analysis_id   UUID REFERENCES resume_analysis(id) ON DELETE SET NULL,
  event_type    screening_event_type NOT NULL,
  severity      event_severity NOT NULL DEFAULT 'INFO',
  message       TEXT,
  metadata      JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

COMMENT ON TABLE screening_events IS 'Central audit log for submissions, errors, notifications, and recruiter actions.';

-- Recruiter settings: notification preferences and scoring configuration
CREATE TABLE recruiter_settings (
  id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  recruiter_email       TEXT NOT NULL,
  notify_strong_match   BOOLEAN NOT NULL DEFAULT true,
  notify_maybe          BOOLEAN NOT NULL DEFAULT true,
  notify_reject         BOOLEAN NOT NULL DEFAULT false,
  scoring_weights       JSONB NOT NULL DEFAULT '{
    "required_skills": 40,
    "experience": 25,
    "preferred_skills": 15,
    "education_certifications": 10,
    "projects": 10
  }'::jsonb,
  scoring_thresholds    JSONB NOT NULL DEFAULT '{
    "strong_match": 80,
    "maybe": 60
  }'::jsonb,
  max_file_size_mb      INTEGER NOT NULL DEFAULT 5 CHECK (max_file_size_mb > 0),
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT now(),

  CONSTRAINT recruiter_settings_email_format CHECK (
    recruiter_email ~* '^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$'
  ),
  CONSTRAINT recruiter_settings_weights_sum CHECK (
    (
      (scoring_weights->>'required_skills')::integer
      + (scoring_weights->>'experience')::integer
      + (scoring_weights->>'preferred_skills')::integer
      + (scoring_weights->>'education_certifications')::integer
      + (scoring_weights->>'projects')::integer
    ) = 100
  )
);

COMMENT ON TABLE recruiter_settings IS 'Singleton-style config for notifications and scoring. Dashboard reads/writes this table.';

-- Recruiter notes: human annotations on candidate reviews
CREATE TABLE recruiter_notes (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  candidate_id  UUID NOT NULL REFERENCES candidates(id) ON DELETE CASCADE,
  analysis_id   UUID REFERENCES resume_analysis(id) ON DELETE SET NULL,
  note          TEXT NOT NULL,
  author        TEXT NOT NULL DEFAULT 'recruiter',
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

COMMENT ON TABLE recruiter_notes IS 'Free-text notes added by recruiters during human review.';

-- =============================================================================
-- INDEXES
-- =============================================================================

CREATE INDEX idx_candidates_email ON candidates (email);
CREATE INDEX idx_candidates_created_at ON candidates (created_at DESC);

CREATE INDEX idx_jobs_is_active ON jobs (is_active) WHERE is_active = true;
CREATE INDEX idx_jobs_created_at ON jobs (created_at DESC);

CREATE INDEX idx_resumes_candidate_id ON resumes (candidate_id);
CREATE INDEX idx_resumes_job_id ON resumes (job_id);
CREATE INDEX idx_resumes_file_hash ON resumes (file_hash);
CREATE INDEX idx_resumes_uploaded_at ON resumes (uploaded_at DESC);

CREATE INDEX idx_resume_analysis_candidate_id ON resume_analysis (candidate_id);
CREATE INDEX idx_resume_analysis_job_id ON resume_analysis (job_id);
CREATE INDEX idx_resume_analysis_ai_recommendation ON resume_analysis (ai_recommendation);
CREATE INDEX idx_resume_analysis_review_status ON resume_analysis (review_status);
CREATE INDEX idx_resume_analysis_analysis_status ON resume_analysis (analysis_status);
CREATE INDEX idx_resume_analysis_created_at ON resume_analysis (created_at DESC);
CREATE INDEX idx_resume_analysis_job_recommendation ON resume_analysis (job_id, ai_recommendation);

CREATE INDEX idx_candidate_scores_match_score ON candidate_scores (match_score DESC);
CREATE INDEX idx_candidate_scores_analysis_id ON candidate_scores (analysis_id);

CREATE INDEX idx_screening_events_candidate_id ON screening_events (candidate_id, created_at DESC);
CREATE INDEX idx_screening_events_job_id ON screening_events (job_id, created_at DESC);
CREATE INDEX idx_screening_events_event_type ON screening_events (event_type);
CREATE INDEX idx_screening_events_severity ON screening_events (severity) WHERE severity = 'ERROR';
CREATE INDEX idx_screening_events_created_at ON screening_events (created_at DESC);

CREATE INDEX idx_recruiter_notes_candidate_id ON recruiter_notes (candidate_id, created_at DESC);
CREATE INDEX idx_recruiter_notes_analysis_id ON recruiter_notes (analysis_id);

-- Composite index for duplicate detection lookup (email + job)
CREATE INDEX idx_duplicate_check ON resumes (job_id)
  INCLUDE (candidate_id, file_hash);

-- =============================================================================
-- TRIGGERS: auto-update updated_at
-- =============================================================================

CREATE OR REPLACE FUNCTION set_updated_at()
RETURNS TRIGGER AS $$
BEGIN
  NEW.updated_at = now();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_jobs_updated_at
  BEFORE UPDATE ON jobs
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TRIGGER trg_candidates_updated_at
  BEFORE UPDATE ON candidates
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TRIGGER trg_resume_analysis_updated_at
  BEFORE UPDATE ON resume_analysis
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TRIGGER trg_recruiter_settings_updated_at
  BEFORE UPDATE ON recruiter_settings
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- =============================================================================
-- HELPER VIEWS (for dashboard queries)
-- =============================================================================

CREATE OR REPLACE VIEW candidate_dashboard AS
SELECT
  c.id                          AS candidate_id,
  c.name                        AS candidate_name,
  c.email                       AS candidate_email,
  c.created_at                  AS candidate_created_at,
  j.id                          AS job_id,
  j.title                       AS job_title,
  ra.id                         AS analysis_id,
  ra.ai_recommendation,
  ra.recruiter_decision,
  ra.review_status,
  ra.analysis_status,
  ra.candidate_summary,
  ra.skills,
  ra.matched_required_skills,
  ra.missing_required_skills,
  ra.matched_preferred_skills,
  ra.experience_years,
  ra.strengths,
  ra.gaps,
  ra.created_at                 AS analysis_created_at,
  ra.reviewed_at,
  cs.match_score,
  cs.score_breakdown,
  cs.score_explanation,
  r.file_name,
  r.uploaded_at                 AS resume_uploaded_at
FROM candidates c
JOIN resume_analysis ra ON ra.candidate_id = c.id
JOIN jobs j ON j.id = ra.job_id
JOIN resumes r ON r.id = ra.resume_id
LEFT JOIN candidate_scores cs ON cs.analysis_id = ra.id;

COMMENT ON VIEW candidate_dashboard IS 'Denormalized view for recruiter dashboard list and detail pages.';

CREATE OR REPLACE VIEW dashboard_stats AS
SELECT
  COUNT(*)                                                          AS total_candidates,
  COUNT(*) FILTER (WHERE ra.ai_recommendation = 'STRONG_MATCH')    AS strong_matches,
  COUNT(*) FILTER (WHERE ra.ai_recommendation = 'MAYBE')           AS maybe_matches,
  COUNT(*) FILTER (WHERE ra.ai_recommendation = 'REJECT')          AS reject_matches,
  COUNT(*) FILTER (WHERE ra.analysis_status = 'PENDING')           AS pending_analysis,
  COUNT(*) FILTER (WHERE ra.analysis_status = 'PROCESSING')        AS processing_analysis,
  COUNT(*) FILTER (WHERE ra.analysis_status = 'ERROR')             AS failed_analysis,
  COUNT(*) FILTER (WHERE ra.review_status = 'HUMAN_REVIEW_PENDING') AS awaiting_human_review
FROM resume_analysis ra;

COMMENT ON VIEW dashboard_stats IS 'Aggregate KPIs for the recruiter dashboard home page.';

-- =============================================================================
-- ROW LEVEL SECURITY (Supabase)
-- =============================================================================

ALTER TABLE jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE candidates ENABLE ROW LEVEL SECURITY;
ALTER TABLE resumes ENABLE ROW LEVEL SECURITY;
ALTER TABLE resume_analysis ENABLE ROW LEVEL SECURITY;
ALTER TABLE candidate_scores ENABLE ROW LEVEL SECURITY;
ALTER TABLE screening_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE recruiter_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE recruiter_notes ENABLE ROW LEVEL SECURITY;

-- Authenticated recruiters can read all recruitment data
CREATE POLICY "Recruiters can read jobs"
  ON jobs FOR SELECT
  TO authenticated
  USING (true);

CREATE POLICY "Recruiters can manage jobs"
  ON jobs FOR ALL
  TO authenticated
  USING (true)
  WITH CHECK (true);

CREATE POLICY "Recruiters can read candidates"
  ON candidates FOR SELECT
  TO authenticated
  USING (true);

CREATE POLICY "Recruiters can read resumes metadata"
  ON resumes FOR SELECT
  TO authenticated
  USING (true);

CREATE POLICY "Recruiters can read resume analysis"
  ON resume_analysis FOR SELECT
  TO authenticated
  USING (true);

CREATE POLICY "Recruiters can update resume analysis"
  ON resume_analysis FOR UPDATE
  TO authenticated
  USING (true)
  WITH CHECK (true);

CREATE POLICY "Recruiters can read candidate scores"
  ON candidate_scores FOR SELECT
  TO authenticated
  USING (true);

CREATE POLICY "Recruiters can read screening events"
  ON screening_events FOR SELECT
  TO authenticated
  USING (true);

CREATE POLICY "Recruiters can read settings"
  ON recruiter_settings FOR SELECT
  TO authenticated
  USING (true);

CREATE POLICY "Recruiters can update settings"
  ON recruiter_settings FOR UPDATE
  TO authenticated
  USING (true)
  WITH CHECK (true);

CREATE POLICY "Recruiters can read notes"
  ON recruiter_notes FOR SELECT
  TO authenticated
  USING (true);

CREATE POLICY "Recruiters can create notes"
  ON recruiter_notes FOR INSERT
  TO authenticated
  WITH CHECK (true);

-- Service role (n8n workflow) bypasses RLS by default in Supabase.
-- No public/anon insert policies — webhook writes go through service role only.

-- =============================================================================
-- STORAGE BUCKET (run in Supabase Dashboard or via API)
-- =============================================================================
-- Bucket name: resumes
-- Public: false
-- Allowed MIME types: application/pdf
-- Max file size: 5MB (enforced in n8n validation + bucket policy)
--
-- Example storage policy (apply via Supabase Storage policies):
--   SELECT: authenticated users only
--   INSERT: service_role only (n8n uploads)
-- =============================================================================
