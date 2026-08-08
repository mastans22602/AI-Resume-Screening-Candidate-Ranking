# n8n Workflow Design — AI Resume Screening & Candidate Ranking

> **Stage 3 deliverable.** This document specifies the complete n8n workflow architecture, node-by-node configuration, data contracts, error routing, and sub-workflow boundaries. **No workflow JSON is included here** — that is Stage 4.

---

## Table of Contents

1. [Workflow Inventory](#1-workflow-inventory)
2. [Environment & Configuration](#2-environment--configuration)
3. [Main Workflow: Resume Screening](#3-main-workflow-resume-screening)
4. [Sub-Workflow: Validate Input](#4-sub-workflow-validate-input)
5. [Sub-Workflow: Extract & Normalize PDF](#5-sub-workflow-extract--normalize-pdf)
6. [Sub-Workflow: AI Resume Analysis](#6-sub-workflow-ai-resume-analysis)
7. [Sub-Workflow: Calculate Score](#7-sub-workflow-calculate-score)
8. [Sub-Workflow: Error Handler](#8-sub-workflow-error-handler)
9. [Sub-Workflow: Send Notification](#9-sub-workflow-send-notification)
10. [Data Contracts](#10-data-contracts)
11. [Database Write Sequence](#11-database-write-sequence)
12. [Error Routing Matrix](#12-error-routing-matrix)
13. [Connection Map](#13-connection-map)
14. [Manual Configuration Checklist](#14-manual-configuration-checklist)
15. [OCR Extension Point](#15-ocr-extension-point)
16. [Testing Hooks](#16-testing-hooks)

---

## 1. Workflow Inventory

| Workflow Name | Type | Trigger | Purpose |
|---------------|------|---------|---------|
| `Resume Screening — Main` | Main | Webhook `POST /resume-submit` | End-to-end orchestration |
| `Resume Screening — Validate Input` | Sub | Execute Workflow | Field + file validation |
| `Resume Screening — Extract PDF` | Sub | Execute Workflow | PDF text extraction + normalization |
| `Resume Screening — AI Analysis` | Sub | Execute Workflow | LLM call, parse, validate JSON |
| `Resume Screening — Calculate Score` | Sub | Execute Workflow | Deterministic scoring + categorization |
| `Resume Screening — Error Handler` | Sub | Execute Workflow | Centralized logging + response shaping |
| `Resume Screening — Send Notification` | Sub | Execute Workflow | Category-aware recruiter email |
| `Resume Screening — Global Errors` | Error | Error Trigger (optional) | Catch unhandled workflow errors |

**Design principle:** The main workflow is a linear pipeline with explicit IF/Switch branches. Expensive or reusable logic lives in sub-workflows. Every failure path calls the Error Handler before responding.

---

## 2. Environment & Configuration

### 2.1 n8n Environment Variables

| Variable | Used By | Default | Description |
|----------|---------|---------|-------------|
| `SUPABASE_URL` | HTTP Request nodes | — | Supabase project URL |
| `DATABASE_URL` | Postgres nodes | — | Direct Postgres connection string |
| `MOCK_JOB_DATA` | Get Job Description | `false` | Use mock job when DB unavailable |
| `MAX_FILE_SIZE_MB` | Validate Input | `5` | Max PDF upload size |
| `MAX_RESUME_TEXT_CHARS` | Normalize Text | `50000` | Truncate resume text before AI |
| `LLM_PROVIDER` | AI Analysis | `openai` | `openai` or `anthropic` |
| `LLM_MODEL` | AI Analysis | `gpt-4o-mini` | Model identifier |
| `SCORING_WEIGHTS` | Calculate Score | see below | JSON string of category weights |
| `SCORING_THRESHOLDS` | Calculate Score | `{"strong_match":80,"maybe":60}` | JSON thresholds |
| `DASHBOARD_URL` | Send Notification | — | Base URL for recruiter dashboard links |
| `WEBHOOK_SECRET` | Validate Input | — | Optional `X-Webhook-Secret` header value |
| `AI_RETRY_MAX` | AI Analysis | `1` | Max retry attempts on invalid JSON |

**Default `SCORING_WEIGHTS`:**
```json
{"required_skills":40,"experience":25,"preferred_skills":15,"education_certifications":10,"projects":10}
```

### 2.2 n8n Credentials (no hardcoding)

| Credential Name | Type | Used In |
|-----------------|------|---------|
| `Supabase Postgres` | Postgres | All DB nodes |
| `OpenAI API` | OpenAI | AI Analysis (if `LLM_PROVIDER=openai`) |
| `Anthropic API` | Anthropic | AI Analysis (if `LLM_PROVIDER=anthropic`) |
| `SMTP Recruiter` | SMTP | Send Notification |
| `Supabase Service` | Header Auth | Storage upload (HTTP Request) |

### 2.3 Webhook Configuration

| Setting | Value |
|---------|-------|
| HTTP Method | `POST` |
| Path | `resume-submit` |
| Authentication | None (optional header secret) |
| Response Mode | **Respond to Webhook** node at end (not "Immediately") |
| Binary Property | `cv` |
| Content-Type | `multipart/form-data` |

**Expected form fields:**

| Field | Type | Required |
|-------|------|----------|
| `candidate_name` | string | yes |
| `candidate_email` | string | yes |
| `job_id` | UUID string | yes |
| `job_description` | string | no (override; prefer DB lookup) |
| `cv` | binary (PDF) | yes |

---

## 3. Main Workflow: Resume Screening

### Flow Diagram

```
[1 Webhook]
    ↓
[2 Execute: Validate Input]
    ↓ valid?
   IF ──no──→ [Error Handler: VALIDATION_FAILED] → [Respond 400]
    ↓ yes
[3 Set: Enrich Context]
    ↓
[4 Crypto: Hash PDF]
    ↓
[5 Postgres: Check Duplicate]
    ↓ duplicate?
   IF ──yes──→ [Error Handler: DUPLICATE] → [Respond 409]
    ↓ no
[6 Postgres: Get Job Description]  (or Mock fallback)
    ↓ found?
   IF ──no──→ [Error Handler: JOB_NOT_FOUND] → [Respond 404]
    ↓ yes
[7 Execute: Extract PDF]
    ↓ success?
   IF ──no──→ [Error Handler: PDF_FAILED] → [Respond 422]
    ↓ yes
[8 Execute: AI Analysis]
    ↓ success?
   IF ──no──→ [Error Handler: AI_FAILED] → [Respond 500]
    ↓ yes
[9 Execute: Calculate Score]
    ↓
[10 Postgres: Upsert Candidate]
    ↓
[11 HTTP: Upload PDF to Storage]
    ↓
[12 Postgres: Insert Resume]
    ↓
[13 Postgres: Insert Analysis + Score]
    ↓
[14 Postgres: Insert Screening Event — COMPLETED]
    ↓
[15 Switch: By Recommendation]
    ├─ STRONG_MATCH → [16a Execute: Send Notification]
    ├─ MAYBE         → [16b Execute: Send Notification]
    └─ REJECT        → [16c Execute: Send Notification (optional)]
    ↓
[17 Respond to Webhook: 200 Success]
```

---

### Node 1 — Webhook: `Receive Resume Submission`

| | |
|---|---|
| **Type** | Webhook |
| **Method** | POST |
| **Path** | `resume-submit` |
| **Response** | Via "Respond to Webhook" node |

**Output:**
```json
{
  "headers": { "content-type": "multipart/form-data; boundary=..." },
  "body": {
    "candidate_name": "Alex Chen",
    "candidate_email": "alex.chen@example.com",
    "job_id": "b0000000-0000-4000-8000-000000000001"
  },
  "binary": {
    "cv": {
      "data": "<base64>",
      "mimeType": "application/pdf",
      "fileName": "resume.pdf",
      "fileSize": 245000
    }
  }
}
```

---

### Node 2 — Execute Workflow: `Validate Input`

Calls sub-workflow [§4](#4-sub-workflow-validate-input).

**Input mapping:**
```javascript
{
  "headers": "={{ $json.headers }}",
  "body": "={{ $json.body }}",
  "binary": "={{ $json.binary }}"
}
```

**On error:** Route to Error Handler → Respond 400.

---

### Node 3 — Set: `Enrich Context`

| Field | Expression |
|-------|------------|
| `candidate_id` | `={{ $json.candidate_id }}` (from validator) |
| `submission_id` | `={{ $json.submission_id }}` |
| `candidate_name` | `={{ $json.candidate_name }}` |
| `candidate_email` | `={{ $json.candidate_email }}` |
| `job_id` | `={{ $json.job_id }}` |
| `file_meta` | `={{ $json.file_meta }}` |
| `submitted_at` | `={{ $json.submitted_at }}` |
| `binary` | Pass through from webhook |

**Output:** Single enriched item carrying all context forward.

---

### Node 4 — Crypto: `Hash Resume File`

| Setting | Value |
|---------|-------|
| Action | Hash |
| Type | SHA256 |
| Value | `={{ $binary.cv.data }}` |
| Property Name | `file_hash` |

**Output adds:** `file_hash: "a3f8c2..."`

---

### Node 5 — Postgres: `Check Duplicate`

**Query:**
```sql
SELECT
  r.id AS resume_id,
  r.candidate_id,
  ra.id AS analysis_id,
  ra.analysis_status
FROM resumes r
JOIN candidates c ON c.id = r.candidate_id
LEFT JOIN resume_analysis ra ON ra.resume_id = r.id
WHERE c.email = $1
  AND r.job_id = $2::uuid
  AND r.file_hash = $3
LIMIT 1;
```

**Parameters:** `={{ [$json.candidate_email, $json.job_id, $json.file_hash] }}`

**IF node — Is Duplicate?**
```javascript
={{ $json.length > 0 }}
```

**On duplicate — Respond 409:**
```json
{
  "success": false,
  "error": "DUPLICATE_SUBMISSION",
  "message": "This resume has already been submitted for this job.",
  "candidate_id": "={{ $('Check Duplicate').item.json.candidate_id }}",
  "analysis_id": "={{ $('Check Duplicate').item.json.analysis_id }}"
}
```

Also log `screening_events` event_type = `DUPLICATE_SUBMISSION`.

---

### Node 6 — Postgres: `Get Job Description`

**Query:**
```sql
SELECT
  id, title, description,
  required_skills, preferred_skills,
  minimum_experience,
  education_requirements,
  certification_requirements,
  responsibilities
FROM jobs
WHERE id = $1::uuid AND is_active = true;
```

**Parameter:** `={{ [$('Enrich Context').item.json.job_id] }}`

**IF — Job Found?**
```javascript
={{ $json.id !== undefined }}
```

**Mock Fallback (IF `MOCK_JOB_DATA=true` or DB error):**

Code node `Mock Job Data` — clearly flagged:
```javascript
if ($env.MOCK_JOB_DATA !== 'true') throw new Error('Job not found');
return [{
  json: {
    id: 'b0000000-0000-4000-8000-000000000001',
    title: 'Senior UI/UX Designer',
    description: '...',
    required_skills: ['Figma','UX Research','Design Systems','Responsive Design'],
    preferred_skills: ['HTML','CSS','React','AI Product Design'],
    minimum_experience: 5,
    education_requirements: ["Bachelor's degree in Design, HCI, or related field"],
    certification_requirements: [],
    responsibilities: ['...'],
    _mock: true
  }
}];
```

**Merge:** Combine job data with candidate context via Set node `Merge Job + Candidate`.

---

### Node 7 — Execute Workflow: `Extract PDF`

Calls sub-workflow [§5](#5-sub-workflow-extract--normalize-pdf).

**Input:**
```javascript
{
  "binary": "={{ $('Enrich Context').item.binary }}",
  "candidate_id": "={{ $('Enrich Context').item.json.candidate_id }}",
  "job_id": "={{ $('Enrich Context').item.json.job_id }}"
}
```

**IF — Extraction Success?**
```javascript
={{ $json.extraction_status === 'SUCCESS' }}
```

---

### Node 8 — Execute Workflow: `AI Analysis`

Calls sub-workflow [§6](#6-sub-workflow-ai-resume-analysis).

**Input:**
```javascript
{
  "resume_text": "={{ $json.resume_text }}",
  "job": "={{ $('Merge Job + Candidate').item.json.job }}",
  "candidate_id": "={{ $('Enrich Context').item.json.candidate_id }}",
  "job_id": "={{ $('Enrich Context').item.json.job_id }}"
}
```

---

### Node 9 — Execute Workflow: `Calculate Score`

Calls sub-workflow [§7](#7-sub-workflow-calculate-score).

**Input:**
```javascript
{
  "ai_analysis": "={{ $json.ai_analysis }}",
  "job": "={{ $('Merge Job + Candidate').item.json.job }}",
  "scoring_weights": "={{ $json.scoring_weights }}"
}
```

**Output adds:** `match_score`, `score_breakdown`, `score_explanation`, `recommendation`

---

### Node 10 — Postgres: `Upsert Candidate`

**Query:**
```sql
INSERT INTO candidates (id, name, email)
VALUES ($1::uuid, $2, $3)
ON CONFLICT (id) DO UPDATE SET
  name = EXCLUDED.name,
  updated_at = now()
RETURNING id, name, email, created_at;
```

**Parameters:**
```javascript
[
  $('Enrich Context').item.json.candidate_id,
  $('Enrich Context').item.json.candidate_name,
  $('Enrich Context').item.json.candidate_email
]
```

> **Note:** `candidates` table has no unique on email alone (same person may apply to multiple jobs). `candidate_id` is generated per submission in validation. If you prefer one candidate per email globally, add a lookup-before-insert step in Stage 4.

**Revised approach (recommended):** Lookup existing candidate by email first; reuse `candidate_id` if found:

```sql
-- Step 10a: Find or create candidate
INSERT INTO candidates (name, email)
VALUES ($1, $2)
ON CONFLICT DO NOTHING  -- requires unique index on email if desired
RETURNING id;
-- OR separate SELECT then INSERT
```

**For this design:** Generate `candidate_id` in validation, but before insert check if email exists:

```sql
SELECT id FROM candidates WHERE email = $1 LIMIT 1;
```
If found → reuse `id`, update name. If not → insert with generated UUID.

---

### Node 11 — HTTP Request: `Upload PDF to Storage`

| Setting | Value |
|---------|-------|
| Method | POST |
| URL | `={{ $env.SUPABASE_URL }}/storage/v1/object/resumes/{{ job_id }}/{{ candidate_id }}/{{ fileName }}` |
| Auth | Supabase Service (Bearer service role key) |
| Body | Binary `cv` |
| Headers | `Content-Type: application/pdf` |

**Output:** `storage_path: "resumes/{job_id}/{candidate_id}/resume.pdf"`

---

### Node 12 — Postgres: `Insert Resume`

```sql
INSERT INTO resumes (
  candidate_id, job_id, file_name, file_type,
  file_size, file_hash, storage_path
) VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6, $7)
RETURNING id, uploaded_at;
```

---

### Node 13 — Postgres: `Insert Analysis + Score`

**Two queries (or transaction):**

**13a — Insert `resume_analysis`:**
```sql
INSERT INTO resume_analysis (
  candidate_id, job_id, resume_id,
  candidate_summary, skills,
  matched_required_skills, missing_required_skills, matched_preferred_skills,
  experience_years, relevant_experience, education, certifications,
  projects, strengths, gaps, evidence,
  ai_recommendation, recruiter_decision, review_status, analysis_status
) VALUES (
  $1, $2, $3,
  $4, $5::jsonb,
  $6::jsonb, $7::jsonb, $8::jsonb,
  $9, $10::jsonb, $11::jsonb, $12::jsonb,
  $13::jsonb, $14::jsonb, $15::jsonb, $16::jsonb,
  $17::ai_recommendation, 'PENDING', 'HUMAN_REVIEW_PENDING', 'COMPLETED'
)
RETURNING id;
```

**13b — Insert `candidate_scores`:**
```sql
INSERT INTO candidate_scores (
  analysis_id, match_score, score_breakdown,
  score_explanation, scoring_weights
) VALUES ($1::uuid, $2, $3::jsonb, $4, $5::jsonb)
RETURNING id;
```

---

### Node 14 — Postgres: `Log Event — Analysis Completed`

```sql
INSERT INTO screening_events (
  candidate_id, job_id, analysis_id,
  event_type, severity, message, metadata
) VALUES (
  $1::uuid, $2::uuid, $3::uuid,
  'ANALYSIS_COMPLETED', 'INFO',
  'Resume analysis completed successfully',
  $4::jsonb
);
```

**Metadata:**
```json
{
  "match_score": 87,
  "recommendation": "STRONG_MATCH",
  "job_title": "Senior UI/UX Designer"
}
```

---

### Node 15 — Switch: `Route by Recommendation`

| Output | Condition |
|--------|-----------|
| `STRONG_MATCH` | `={{ $json.recommendation === 'STRONG_MATCH' }}` |
| `MAYBE` | `={{ $json.recommendation === 'MAYBE' }}` |
| `REJECT` | `={{ $json.recommendation === 'REJECT' }}` |

All three outputs merge before Node 17 (notification failure is non-blocking).

---

### Node 16 — Execute Workflow: `Send Notification`

Called from each Switch branch. See [§9](#9-sub-workflow-send-notification).

**Input:**
```javascript
{
  "recommendation": "={{ $json.recommendation }}",
  "match_score": "={{ $json.match_score }}",
  "candidate_name": "={{ $('Enrich Context').item.json.candidate_name }}",
  "job_title": "={{ $('Merge Job + Candidate').item.json.job.title }}",
  "analysis_id": "={{ $('Insert Analysis').item.json.id }}",
  "strengths": "={{ $('AI Analysis').item.json.ai_analysis.strengths }}",
  "gaps": "={{ $('AI Analysis').item.json.ai_analysis.gaps }}"
}
```

---

### Node 17 — Respond to Webhook: `Success Response`

**Status Code:** 200

**Body:**
```json
{
  "success": true,
  "message": "Resume received successfully",
  "candidate_id": "={{ $('Upsert Candidate').item.json.id }}",
  "analysis_id": "={{ $('Insert Analysis').item.json.id }}",
  "match_score": "={{ $('Calculate Score').item.json.match_score }}",
  "recommendation": "={{ $('Calculate Score').item.json.recommendation }}",
  "analysis_status": "COMPLETED"
}
```

---

## 4. Sub-Workflow: Validate Input

### Node V1 — Code: `Validate Fields`

```javascript
const errors = [];
const body = $input.first().json.body || $input.first().json;
const headers = $input.first().json.headers || {};
const binary = $input.first().binary || {};

// Optional webhook secret
const secret = $env.WEBHOOK_SECRET;
if (secret && headers['x-webhook-secret'] !== secret) {
  errors.push({ field: 'auth', message: 'Invalid webhook secret' });
}

// Required fields
const name = (body.candidate_name || '').trim();
const email = (body.candidate_email || '').trim();
const jobId = (body.job_id || '').trim();

if (!name) errors.push({ field: 'candidate_name', message: 'Candidate name is required' });
if (!email) errors.push({ field: 'candidate_email', message: 'Candidate email is required' });
if (!jobId) errors.push({ field: 'job_id', message: 'Job ID is required' });

// Email format
const emailRegex = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/;
if (email && !emailRegex.test(email)) {
  errors.push({ field: 'candidate_email', message: 'Invalid email format' });
}

// UUID format for job_id
const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
if (jobId && !uuidRegex.test(jobId)) {
  errors.push({ field: 'job_id', message: 'Job ID must be a valid UUID' });
}

// PDF binary
const cv = binary.cv;
if (!cv) {
  errors.push({ field: 'cv', message: 'CV/resume PDF is required' });
} else {
  const maxBytes = (parseInt($env.MAX_FILE_SIZE_MB) || 5) * 1024 * 1024;
  if (cv.mimeType !== 'application/pdf') {
    errors.push({ field: 'cv', message: 'Only PDF files are accepted' });
  }
  if (cv.fileSize && cv.fileSize > maxBytes) {
    errors.push({ field: 'cv', message: `File exceeds ${$env.MAX_FILE_SIZE_MB || 5}MB limit` });
  }
}

if (errors.length > 0) {
  return [{ json: { valid: false, errors } }];
}

const { randomUUID } = require('crypto');
return [{
  json: {
    valid: true,
    candidate_id: randomUUID(),
    submission_id: randomUUID(),
    candidate_name: name,
    candidate_email: email,
    job_id: jobId,
    job_description_override: body.job_description || null,
    file_meta: {
      name: cv.fileName || 'resume.pdf',
      mimeType: cv.mimeType,
      size: cv.fileSize
    },
    submitted_at: new Date().toISOString()
  },
  binary: $input.first().binary
}];
```

### Node V2 — IF: `Is Valid?`

- **True** → return to main workflow
- **False** → throw error or return `{ valid: false, errors }` for Error Handler

**Output (success):**
```json
{
  "valid": true,
  "candidate_id": "uuid",
  "submission_id": "uuid",
  "candidate_name": "Alex Chen",
  "candidate_email": "alex.chen@example.com",
  "job_id": "b0000000-0000-4000-8000-000000000001",
  "file_meta": { "name": "resume.pdf", "mimeType": "application/pdf", "size": 245000 },
  "submitted_at": "2026-08-08T16:00:00.000Z"
}
```

---

## 5. Sub-Workflow: Extract & Normalize PDF

### Node E1 — Extract From File: `Extract PDF Text`

| Setting | Value |
|---------|-------|
| Operation | Extract From PDF |
| Input Binary Field | `cv` |
| Output Property | `raw_text` |

### Node E2 — IF: `Extraction Produced Text?`

```javascript
={{ ($json.raw_text || '').trim().length > 0 }}
```

**False →** return `{ extraction_status: 'FAILED', error_code: 'EMPTY_PDF' }`

### Node E3 — Code: `Normalize Resume Text`

```javascript
const maxChars = parseInt($env.MAX_RESUME_TEXT_CHARS) || 50000;
let text = ($input.first().json.raw_text || '')
  .replace(/\0/g, '')                    // strip null bytes
  .replace(/[ \t]+/g, ' ')              // collapse horizontal whitespace
  .replace(/\n{3,}/g, '\n\n')           // max double newline
  .trim();

if (text.length > maxChars) {
  text = text.substring(0, maxChars) + '\n[TRUNCATED]';
}

// Detect sections (heuristic — not required for AI, aids debugging)
const sections = {
  skills: /skills|competencies|technologies/i.test(text),
  experience: /experience|employment|work history/i.test(text),
  education: /education|academic/i.test(text),
  certifications: /certifications|certificates|licenses/i.test(text),
  projects: /projects|portfolio/i.test(text)
};

return [{
  json: {
    extraction_status: 'SUCCESS',
    resume_text: text,
    char_count: text.length,
    sections_detected: sections
  }
}];
```

**Output:**
```json
{
  "extraction_status": "SUCCESS",
  "resume_text": "Alex Chen\nSenior UI/UX Designer\n...",
  "char_count": 4521,
  "sections_detected": {
    "skills": true,
    "experience": true,
    "education": true,
    "certifications": false,
    "projects": true
  }
}
```

---

## 6. Sub-Workflow: AI Resume Analysis

### Node A1 — Code: `Prepare AI Prompt`

Builds `system_prompt`, `user_prompt`, and `json_schema`.

**System prompt (summary):**
- You are a resume analyst, not a hiring manager
- Extract only information found in the resume
- Use "Not found in resume" when information is absent
- Do NOT evaluate protected characteristics
- Do NOT score or recommend — extraction only
- Return strict JSON matching the schema

**User prompt includes:**
- Job title, required/preferred skills, min experience, education, certifications, responsibilities
- Full `resume_text`

**JSON Schema (extraction only — no score, no recommendation):**
```json
{
  "type": "object",
  "required": [
    "candidate_summary", "skills",
    "matched_required_skills", "missing_required_skills", "matched_preferred_skills",
    "experience_years", "relevant_experience", "education", "certifications",
    "projects", "strengths", "gaps", "evidence"
  ],
  "properties": {
    "candidate_summary": { "type": "string" },
    "skills": { "type": "array", "items": { "type": "string" } },
    "matched_required_skills": { "type": "array", "items": { "type": "string" } },
    "missing_required_skills": { "type": "array", "items": { "type": "string" } },
    "matched_preferred_skills": { "type": "array", "items": { "type": "string" } },
    "experience_years": { "type": "number" },
    "relevant_experience": {
      "type": "array",
      "items": {
        "type": "object",
        "properties": {
          "role": { "type": "string" },
          "company": { "type": "string" },
          "duration": { "type": "string" },
          "relevance": { "type": "string" }
        }
      }
    },
    "education": { "type": "array", "items": { "type": "object" } },
    "certifications": { "type": "array", "items": { "type": "string" } },
    "projects": { "type": "array", "items": { "type": "object" } },
    "strengths": { "type": "array", "items": { "type": "string" } },
    "gaps": { "type": "array", "items": { "type": "string" } },
    "evidence": {
      "type": "array",
      "items": {
        "type": "object",
        "properties": {
          "claim": { "type": "string" },
          "resume_quote": { "type": "string" }
        }
      }
    }
  },
  "additionalProperties": false
}
```

### Node A2 — OpenAI / Anthropic: `LLM Extract Analysis`

| Setting | Value |
|---------|-------|
| Model | `={{ $env.LLM_MODEL }}` |
| Temperature | `0.1` |
| Max Tokens | `4096` |
| Timeout | `60000` ms |
| Response Format | `json_schema` (OpenAI) or Tool Use (Anthropic) |

### Node A3 — Code: `Parse JSON Response`

```javascript
const raw = $input.first().json;
let content = raw.message?.content || raw.text || raw.output || raw;
if (typeof content !== 'string') content = JSON.stringify(content);

let parsed;
try {
  parsed = JSON.parse(content);
} catch (e) {
  return [{ json: { parse_success: false, error: e.message, raw: content } }];
}
return [{ json: { parse_success: true, ai_analysis: parsed } }];
```

### Node A4 — Code: `Validate AI Output Schema`

Validates:
- All required fields present
- Arrays are arrays
- `experience_years` is a number ≥ 0
- No protected-characteristic keywords in output (blocklist check)
- Evidence quotes have minimum length

Returns `{ validation_success: true/false, errors: [] }`

### Node A5 — Code: `Verify Evidence Quotes`

Fuzzy-check that each `evidence[].resume_quote` appears (or closely matches) in `resume_text`. Flag unverified claims as warnings (do not fail, but add to metadata).

### Node A6 — IF: `Validation Passed?`

- **False + retries remaining** → Node A7 (Repair Retry)
- **False + no retries** → return `{ analysis_status: 'ERROR', error_code: 'AI_VALIDATION_FAILED' }`

### Node A7 — OpenAI: `Retry with Repair Prompt`

```
Your previous response was invalid: {{ $json.errors }}.
Return ONLY valid JSON matching the schema. Do not include markdown fences.
```

Max retries: `={{ $env.AI_RETRY_MAX || 1 }}`

**Output (success):**
```json
{
  "analysis_status": "SUCCESS",
  "ai_analysis": { "...": "..." }
}
```

---

## 7. Sub-Workflow: Calculate Score

### Node S1 — Postgres: `Load Scoring Config` (optional)

```sql
SELECT scoring_weights, scoring_thresholds
FROM recruiter_settings
LIMIT 1;
```

Falls back to `$env.SCORING_WEIGHTS` and `$env.SCORING_THRESHOLDS` if no row.

### Node S2 — Code: `Calculate Match Score`

```javascript
const analysis = $input.first().json.ai_analysis;
const job = $input.first().json.job;
const weights = $input.first().json.scoring_weights || JSON.parse($env.SCORING_WEIGHTS);
const thresholds = $input.first().json.scoring_thresholds || JSON.parse($env.SCORING_THRESHOLDS);

const required = job.required_skills || [];
const preferred = job.preferred_skills || [];
const minExp = job.minimum_experience || 0;

// Required skills (40 pts default)
const matchedReq = analysis.matched_required_skills || [];
const reqScore = required.length === 0
  ? weights.required_skills
  : Math.round((matchedReq.length / required.length) * weights.required_skills);

// Experience (25 pts default)
const expYears = analysis.experience_years || 0;
let expScore = 0;
if (expYears >= minExp) expScore = weights.experience;
else if (minExp > 0) expScore = Math.round((expYears / minExp) * weights.experience);

// Preferred skills (15 pts default)
const matchedPref = analysis.matched_preferred_skills || [];
const prefScore = preferred.length === 0
  ? weights.preferred_skills
  : Math.round((matchedPref.length / preferred.length) * weights.preferred_skills);

// Education & certifications (10 pts default)
let eduScore = 0;
const eduReqs = job.education_requirements || [];
const certReqs = job.certification_requirements || [];
const hasEdu = (analysis.education || []).length > 0;
const hasCerts = (analysis.certifications || []).length > 0;
if (eduReqs.length === 0 && certReqs.length === 0) {
  eduScore = weights.education_certifications;
} else {
  if (hasEdu) eduScore += Math.round(weights.education_certifications * 0.6);
  if (hasCerts || certReqs.length === 0) eduScore += Math.round(weights.education_certifications * 0.4);
  eduScore = Math.min(eduScore, weights.education_certifications);
}

// Projects (10 pts default)
const projectCount = (analysis.projects || []).length;
let projScore = 0;
if (projectCount === 0) projScore = 0;
else if (projectCount === 1) projScore = Math.round(weights.projects * 0.4);
else if (projectCount === 2) projScore = Math.round(weights.projects * 0.7);
else projScore = weights.projects;

const breakdown = {
  required_skills: reqScore,
  experience: expScore,
  preferred_skills: prefScore,
  education_certifications: eduScore,
  projects: projScore
};

const matchScore = Object.values(breakdown).reduce((a, b) => a + b, 0);

let recommendation;
if (matchScore >= thresholds.strong_match) recommendation = 'STRONG_MATCH';
else if (matchScore >= thresholds.maybe) recommendation = 'MAYBE';
else recommendation = 'REJECT';

const explanation = [
  `Required skills: ${matchedReq.length}/${required.length} matched (${reqScore}/${weights.required_skills} pts).`,
  `Experience: ${expYears} years vs ${minExp} minimum (${expScore}/${weights.experience} pts).`,
  `Preferred skills: ${matchedPref.length}/${preferred.length} matched (${prefScore}/${weights.preferred_skills} pts).`,
  `Education/certifications: ${eduScore}/${weights.education_certifications} pts.`,
  `Projects: ${projectCount} found (${projScore}/${weights.projects} pts).`,
  `Total: ${matchScore}/100. AI recommendation: ${recommendation}. Human review required.`
].join(' ');

return [{
  json: {
    match_score: matchScore,
    score_breakdown: breakdown,
    score_explanation: explanation,
    recommendation,
    scoring_weights: weights
  }
}];
```

### Node S3 — Code: `Validate Score Output`

- `match_score` is 0–100
- Breakdown values sum to `match_score`
- `recommendation` matches threshold rules
- All breakdown keys present

---

## 8. Sub-Workflow: Error Handler

### Node ERR1 — Code: `Format Error Response`

**Input:** `{ error_code, http_status, message, candidate_id?, job_id?, metadata? }`

**Actions:**
1. Insert `screening_events` row
2. If `analysis_id` exists, update `resume_analysis.analysis_status = 'ERROR'`
3. Return formatted error for Respond to Webhook node

**Output:**
```json
{
  "success": false,
  "error": "PDF_EXTRACTION_FAILED",
  "message": "Unable to extract text from the uploaded PDF.",
  "candidate_id": "uuid-or-null",
  "http_status": 422
}
```

### Error Code → HTTP Status Mapping

| error_code | http_status | event_type |
|------------|-------------|------------|
| `VALIDATION_FAILED` | 400 | `VALIDATION_ERROR` |
| `INVALID_FILE_TYPE` | 400 | `VALIDATION_ERROR` |
| `FILE_TOO_LARGE` | 400 | `VALIDATION_ERROR` |
| `MISSING_PDF` | 400 | `VALIDATION_ERROR` |
| `JOB_NOT_FOUND` | 404 | `JOB_LOOKUP_FAILED` |
| `DUPLICATE_SUBMISSION` | 409 | `DUPLICATE_SUBMISSION` |
| `PDF_EXTRACTION_FAILED` | 422 | `PDF_EXTRACTION_FAILED` |
| `EMPTY_PDF` | 422 | `PDF_EXTRACTION_FAILED` |
| `AI_TIMEOUT` | 500 | `AI_ANALYSIS_FAILED` |
| `AI_VALIDATION_FAILED` | 500 | `AI_VALIDATION_FAILED` |
| `DATABASE_ERROR` | 500 | `DATABASE_ERROR` |

---

## 9. Sub-Workflow: Send Notification

### Node N1 — Postgres: `Load Notification Settings`

```sql
SELECT recruiter_email, notify_strong_match, notify_maybe, notify_reject
FROM recruiter_settings LIMIT 1;
```

### Node N2 — IF: `Should Notify?`

```javascript
const rec = $json.recommendation;
const settings = $('Load Notification Settings').item.json;
if (rec === 'STRONG_MATCH') return settings.notify_strong_match;
if (rec === 'MAYBE') return settings.notify_maybe;
if (rec === 'REJECT') return settings.notify_reject;
return false;
```

**False** → skip email, return `{ email_sent: false, reason: 'disabled_for_category' }`

### Node N3 — Code: `Build Email Content`

**Subject by category:**

| Recommendation | Subject |
|----------------|---------|
| `STRONG_MATCH` | `🟢 Strong Match — {{ job_title }} — {{ candidate_name }}` |
| `MAYBE` | `🟡 Review Needed — {{ job_title }} — {{ candidate_name }}` |
| `REJECT` | `🔴 Low Match — {{ job_title }} — {{ candidate_name }}` |

**Body (HTML, no sensitive PII beyond name):**
- Candidate name
- Job title
- Match score / 100
- AI recommendation (with disclaimer: "Human review required")
- Top 3 strengths
- Top 3 gaps
- Link: `{{ $env.DASHBOARD_URL }}/candidates/{{ analysis_id }}`

### Node N4 — Send Email: `Notify Recruiter`

| Setting | Value |
|---------|-------|
| From | SMTP credential |
| To | `={{ $('Load Notification Settings').item.json.recruiter_email }}` |
| Subject | From N3 |
| HTML | From N3 |

### Node N5 — Postgres: `Log Email Event`

On success: `EMAIL_NOTIFICATION_SENT`
On failure: `EMAIL_NOTIFICATION_FAILED` (non-blocking — workflow continues)

---

## 10. Data Contracts

### Webhook Success Response (200)

```json
{
  "success": true,
  "message": "Resume received successfully",
  "candidate_id": "uuid",
  "analysis_id": "uuid",
  "match_score": 87,
  "recommendation": "STRONG_MATCH",
  "analysis_status": "COMPLETED"
}
```

### Webhook Error Response (4xx/5xx)

```json
{
  "success": false,
  "error": "VALIDATION_FAILED",
  "message": "Human-readable error description",
  "details": [{ "field": "candidate_email", "message": "Invalid email format" }],
  "candidate_id": null
}
```

### Internal Pipeline Object (after scoring)

```json
{
  "candidate_id": "uuid",
  "candidate_name": "Alex Chen",
  "candidate_email": "alex.chen@example.com",
  "job_id": "uuid",
  "resume_id": "uuid",
  "analysis_id": "uuid",
  "ai_analysis": { },
  "match_score": 87,
  "score_breakdown": {
    "required_skills": 36,
    "experience": 22,
    "preferred_skills": 13,
    "education_certifications": 8,
    "projects": 8
  },
  "score_explanation": "...",
  "recommendation": "STRONG_MATCH",
  "analysis_status": "COMPLETED"
}
```

---

## 11. Database Write Sequence

Order matters for foreign key integrity:

```
1. candidates          (upsert by email or insert with generated id)
2. storage upload      (Supabase Storage — resumes bucket)
3. resumes             (references candidate_id, job_id)
4. resume_analysis     (references candidate_id, job_id, resume_id)
5. candidate_scores    (references analysis_id)
6. screening_events    (references candidate_id, job_id, analysis_id)
```

**On partial failure after step 3:** Mark `resume_analysis.analysis_status = 'ERROR'`, log event, do not insert score.

**Transaction recommendation:** Wrap steps 4–5 in a Postgres transaction node if your n8n version supports it; otherwise use a single SQL block with CTEs in Stage 4.

---

## 12. Error Routing Matrix

| Failure Point | Block AI? | Block DB? | HTTP | Continue? |
|---------------|-----------|-----------|------|-----------|
| Validation | yes | yes | 400 | no |
| Duplicate | yes | yes | 409 | no |
| Job not found | yes | yes | 404 | no |
| PDF extraction | yes | yes | 422 | no |
| Empty PDF | yes | yes | 422 | no |
| AI timeout | yes | partial | 500 | no |
| AI invalid JSON (after retry) | yes | partial | 500 | no |
| DB insert failure | — | — | 500 | no |
| Email failure | no | no | 200 | **yes** |
| Storage upload failure | yes | yes | 500 | no |

---

## 13. Connection Map

### Main Workflow Connections

| From | To | Condition |
|------|----|-----------|
| Webhook | Validate Input | always |
| Validate Input | Enrich Context | valid |
| Validate Input | Error Handler | invalid |
| Enrich Context | Hash PDF | always |
| Hash PDF | Check Duplicate | always |
| Check Duplicate | Get Job Description | not duplicate |
| Check Duplicate | Error Handler | duplicate |
| Get Job Description | Merge Job + Candidate | found |
| Get Job Description | Error Handler | not found |
| Merge Job + Candidate | Extract PDF | always |
| Extract PDF | AI Analysis | success |
| Extract PDF | Error Handler | failure |
| AI Analysis | Calculate Score | success |
| AI Analysis | Error Handler | failure |
| Calculate Score | Upsert Candidate | always |
| Upsert Candidate | Upload Storage | always |
| Upload Storage | Insert Resume | always |
| Insert Resume | Insert Analysis + Score | always |
| Insert Analysis | Log Event | always |
| Log Event | Switch Recommendation | always |
| Switch STRONG_MATCH | Send Notification | always |
| Switch MAYBE | Send Notification | always |
| Switch REJECT | Send Notification | always |
| Send Notification (all) | Respond Success | always |
| Error Handler | Respond Error | always |

### Sub-Workflow Invocation Map

| Main Node | Sub-Workflow | Workflow ID placeholder |
|-----------|--------------|------------------------|
| Validate Input | Validate Input | `{{ $workflow.id.validate }}` |
| Extract PDF | Extract PDF | `{{ $workflow.id.extract }}` |
| AI Analysis | AI Analysis | `{{ $workflow.id.ai }}` |
| Calculate Score | Calculate Score | `{{ $workflow.id.score }}` |
| Error Handler | Error Handler | `{{ $workflow.id.error }}` |
| Send Notification | Send Notification | `{{ $workflow.id.notify }}` |

> In Stage 4 JSON, replace with actual n8n workflow IDs after sub-workflows are created and linked.

---

## 14. Manual Configuration Checklist

Before activating the workflow in production:

- [ ] Create all 7 sub-workflows and note their IDs
- [ ] Link Execute Workflow nodes to correct sub-workflow IDs
- [ ] Configure Postgres credential with Supabase `DATABASE_URL`
- [ ] Configure OpenAI or Anthropic credential
- [ ] Configure SMTP credential
- [ ] Set all environment variables in n8n Settings → Variables
- [ ] Create Supabase Storage bucket `resumes` (private)
- [ ] Run `database/schema.sql` and `database/seed.sql`
- [ ] Test webhook with sample PDF via Postman/curl
- [ ] Verify `Respond to Webhook` is set to "Last Node" mode
- [ ] Activate workflow only after end-to-end test passes
- [ ] Set `MOCK_JOB_DATA=false` in production

---

## 15. OCR Extension Point

Insert between **Extract PDF Text** and **Normalize Resume Text**:

```
[Extract PDF Text]
    ↓
[IF: char_count < 100]
    ├─ true  → [FUTURE: OCR Node] → [Normalize Resume Text]
    └─ false → [Normalize Resume Text]
```

The OCR branch is a stub in Stage 4 JSON (disabled IF branch with Sticky Note). No OCR node is added until Tesseract or Google Vision is configured.

---

## 16. Testing Hooks

### Sticky Notes in Workflow Canvas

Add Sticky Notes at these points for portfolio documentation:
1. **Webhook** — "Entry point: multipart/form-data with PDF binary"
2. **Validate** — "Reject early: email, UUID, PDF type/size"
3. **AI Analysis** — "Extraction only — no scoring, no hiring decisions"
4. **Calculate Score** — "Deterministic scoring — weights from recruiter_settings"
5. **Switch** — "AI recommendation ≠ recruiter decision"
6. **Respond** — "Human review required for all candidates"

### Test Mode Flag

Optional env var `WORKFLOW_TEST_MODE=true`:
- Skips email sending
- Prefixes screening_events with `test: true` in metadata
- Returns full `score_breakdown` in webhook response

---

## Stage 3 Summary

| Deliverable | Status |
|-------------|--------|
| Main workflow node sequence (17 nodes) | Specified |
| Sub-workflows (6) | Specified |
| Input/output contracts per node | Specified |
| SQL queries for all DB operations | Specified |
| AI prompt + JSON schema | Specified |
| Scoring algorithm (Code node) | Specified |
| Error routing matrix | Specified |
| Connection map | Specified |
| Manual config checklist | Specified |
| OCR extension point | Specified |

**Next stage:** Stage 4 — Generate importable `n8n/workflows/resume-screening.json` implementing this design.
