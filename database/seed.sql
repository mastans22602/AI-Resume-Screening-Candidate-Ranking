-- =============================================================================
-- AI Resume Screening & Candidate Ranking System
-- Seed Data
-- =============================================================================
-- Run AFTER schema.sql.
-- Provides default recruiter settings and the sample Senior UI/UX Designer job
-- used for development and testing (Stages 5+).
-- =============================================================================

-- -----------------------------------------------------------------------------
-- Recruiter settings (singleton row)
-- -----------------------------------------------------------------------------

INSERT INTO recruiter_settings (
  id,
  recruiter_email,
  notify_strong_match,
  notify_maybe,
  notify_reject,
  scoring_weights,
  scoring_thresholds,
  max_file_size_mb
) VALUES (
  'a0000000-0000-4000-8000-000000000001',
  'recruiter@example.com',
  true,
  true,
  false,
  '{
    "required_skills": 40,
    "experience": 25,
    "preferred_skills": 15,
    "education_certifications": 10,
    "projects": 10
  }'::jsonb,
  '{
    "strong_match": 80,
    "maybe": 60
  }'::jsonb,
  5
);

-- -----------------------------------------------------------------------------
-- Sample job: Senior UI/UX Designer
-- Fixed UUID for predictable testing with job_id in webhook payloads
-- -----------------------------------------------------------------------------

INSERT INTO jobs (
  id,
  title,
  description,
  required_skills,
  preferred_skills,
  minimum_experience,
  education_requirements,
  certification_requirements,
  responsibilities,
  is_active
) VALUES (
  'b0000000-0000-4000-8000-000000000001',
  'Senior UI/UX Designer',
  'We are looking for a Senior UI/UX Designer to lead end-to-end product design for our B2B SaaS platform. You will own user research, interaction design, and design system evolution while collaborating closely with product and engineering teams.',
  '["Figma", "UX Research", "Design Systems", "Responsive Design"]'::jsonb,
  '["HTML", "CSS", "React", "AI Product Design"]'::jsonb,
  5,
  '["Bachelor''s degree in Design, HCI, or related field"]'::jsonb,
  '[]'::jsonb,
  '[
    "Lead UX research including user interviews, usability testing, and journey mapping",
    "Create high-fidelity prototypes and interactive designs in Figma",
    "Maintain and evolve the company design system and component library",
    "Design responsive interfaces for web and mobile applications",
    "Collaborate with product managers and engineers on feature specifications",
    "Present design rationale and iterate based on stakeholder feedback",
    "Ensure accessibility standards (WCAG 2.1 AA) are met across all designs"
  ]'::jsonb,
  true
);

-- -----------------------------------------------------------------------------
-- Additional sample jobs (optional — for multi-job dashboard testing)
-- -----------------------------------------------------------------------------

INSERT INTO jobs (
  id,
  title,
  description,
  required_skills,
  preferred_skills,
  minimum_experience,
  education_requirements,
  certification_requirements,
  responsibilities,
  is_active
) VALUES (
  'b0000000-0000-4000-8000-000000000002',
  'Frontend Engineer',
  'Join our engineering team to build performant, accessible React applications. You will implement designs from our design system and collaborate with UX designers on component APIs.',
  '["JavaScript", "TypeScript", "React", "CSS"]'::jsonb,
  '["Next.js", "Tailwind CSS", "Testing Library", "Figma"]'::jsonb,
  3,
  '["Bachelor''s degree in Computer Science or equivalent experience"]'::jsonb,
  '[]'::jsonb,
  '[
    "Build and maintain React components using TypeScript",
    "Implement responsive layouts from Figma designs",
    "Write unit and integration tests",
    "Participate in code reviews and technical design discussions",
    "Optimize frontend performance and accessibility"
  ]'::jsonb,
  true
),
(
  'b0000000-0000-4000-8000-000000000003',
  'Product Manager',
  'Lead product strategy and roadmap for our AI-powered recruitment tools. Work cross-functionally with design, engineering, and go-to-market teams.',
  '["Product Strategy", "Roadmapping", "User Research", "Agile"]'::jsonb,
  '["AI/ML Products", "B2B SaaS", "SQL", "Figma"]'::jsonb,
  4,
  '["Bachelor''s degree in Business, Engineering, or related field"]'::jsonb,
  '[]'::jsonb,
  '[
    "Define product vision and quarterly roadmap",
    "Gather and prioritize requirements from customers and stakeholders",
    "Write PRDs and user stories for engineering teams",
    "Analyze product metrics and run experiments",
    "Coordinate launches with marketing and customer success"
  ]'::jsonb,
  true
);

-- =============================================================================
-- NOTE: Fictional test candidates (Strong Match, Maybe, Reject) are created
-- in sample-data/ during Stage 5 and inserted by the n8n workflow during
-- end-to-end testing — not pre-seeded here to avoid stale analysis data.
-- =============================================================================

-- Verify seed
SELECT 'recruiter_settings' AS table_name, COUNT(*) AS row_count FROM recruiter_settings
UNION ALL
SELECT 'jobs', COUNT(*) FROM jobs;
