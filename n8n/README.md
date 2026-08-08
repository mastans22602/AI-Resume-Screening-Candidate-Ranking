# n8n Workflows

Importable n8n workflow for the AI Resume Screening & Candidate Ranking System.

## Files

| File | Description |
|------|-------------|
| `workflows/resume-screening.json` | **Main workflow** — import this into n8n |
| `scripts/build-workflow.js` | Generator script to rebuild JSON from source |

## Design Documentation

Full node-by-node specification: **[docs/workflow.md](../docs/workflow.md)**

---

## Import Instructions

### 1. Prerequisites

- n8n instance (self-hosted or n8n Cloud)
- Supabase project with schema applied (`database/schema.sql` + `database/seed.sql`)
- OpenAI API key
- SMTP credentials for recruiter email notifications
- Supabase Storage bucket `resumes` (private)

### 2. Import Workflow

1. Open n8n → **Workflows** → **Import from File**
2. Select `n8n/workflows/resume-screening.json`
3. n8n will prompt you to map credentials — configure all five:

| Credential Name | Type | Notes |
|-----------------|------|-------|
| `Supabase Postgres` | Postgres | Use Supabase `DATABASE_URL` connection string |
| `OpenAI API` | OpenAI API | For HTTP Request to OpenAI chat completions |
| `Supabase Service Role` | Header Auth | Header: `Authorization`, Value: `Bearer <SUPABASE_SERVICE_ROLE_KEY>` |
| `SMTP Recruiter` | SMTP | Recruiter notification email |

### 3. Set Environment Variables

In n8n **Settings → Variables** (or your deployment env):

```bash
SUPABASE_URL=https://your-project.supabase.co
LLM_MODEL=gpt-4o-mini
DASHBOARD_URL=http://localhost:3000
MAX_FILE_SIZE_MB=5
MAX_RESUME_TEXT_CHARS=50000
SCORING_WEIGHTS={"required_skills":40,"experience":25,"preferred_skills":15,"education_certifications":10,"projects":10}
SCORING_THRESHOLDS={"strong_match":80,"maybe":60}
SMTP_FROM_EMAIL=noreply@yourcompany.com
# Optional:
WEBHOOK_SECRET=your-secret
MOCK_JOB_DATA=false
WORKFLOW_TEST_MODE=false
```

### 4. Activate Workflow

1. Open the imported workflow
2. Click **Test workflow** with a sample PDF (see `sample-data/` in Stage 5)
3. Verify database rows are created in Supabase
4. Toggle **Active** to enable the production webhook

### 5. Webhook URL

After activation, copy the webhook URL from the **Receive Resume Submission** node:

```
POST https://your-n8n.example.com/webhook/resume-submit
Content-Type: multipart/form-data
```

**Form fields:**

| Field | Required |
|-------|----------|
| `candidate_name` | yes |
| `candidate_email` | yes |
| `job_id` | yes (UUID) |
| `cv` | yes (PDF file) |
| `job_description` | no |

**Example curl:**

```bash
curl -X POST "https://your-n8n.example.com/webhook/resume-submit" \
  -F "candidate_name=Alex Chen" \
  -F "candidate_email=alex.chen@example.com" \
  -F "job_id=b0000000-0000-4000-8000-000000000001" \
  -F "cv=@./resume.pdf;type=application/pdf"
```

---

## Workflow Structure (44 nodes)

```
Webhook → Validate → [error] → Respond 400
       → Enrich → Hash → Duplicate check → [error] → Respond 409
       → Get Job → [error] → Respond 404
       → Extract PDF → Normalize → [error] → Respond 422
       → Prepare Prompt → OpenAI → Parse → [error] → Respond 500
       → Load Scoring Config → Calculate Score
       → Save Candidate → Upload Storage → Save Resume
       → Save Analysis → Save Score → Log Event
       → Build Email → [optional] Send Email → Respond 200
```

### Key design notes

- **AI extracts facts only** — scoring is deterministic in the `Calculate Score` Code node
- **Human review required** — `ai_recommendation` ≠ `recruiter_decision`
- **Email failure is non-blocking** — `Send Recruiter Email` has `continueOnFail: true`
- **OCR extension point** — see Sticky Note before `Normalize Resume Text`

---

## Rebuilding the Workflow JSON

If you modify `scripts/build-workflow.js`:

```bash
node n8n/scripts/build-workflow.js
```

This regenerates `workflows/resume-screening.json` and validates all node connections.

---

## Manual Configuration Notes

These settings may need adjustment depending on your n8n version:

| Node | Setting | Notes |
|------|---------|-------|
| `AI Resume Analysis` | HTTP Request auth | Uses OpenAI API credential type |
| `Upload PDF to Storage` | Header Auth credential | Bearer service role key |
| `Extract PDF Text` | Operation: PDF | Requires binary field `cv` on input item |
| `Postgres` nodes | Query parameters | Uses `queryReplacement` for parameterized queries |
| `Error Response` | Dynamic status code | Expression: `={{ $json.http_status }}` |

---

## Troubleshooting

| Issue | Fix |
|-------|-----|
| Binary PDF not found | Ensure webhook sends field name `cv` and `binaryPropertyName` is set |
| Job not found | Run `database/seed.sql`; verify `job_id` UUID |
| OpenAI 401 | Re-link OpenAI API credential |
| Postgres connection refused | Use Supabase pooler URL (port 6543) for serverless |
| Storage upload 403 | Check service role key in Header Auth credential |
| Empty PDF text | Scanned PDF — add OCR branch (see Sticky Note) |
