#!/usr/bin/env node
/**
 * Generates n8n/workflows/resume-screening.json
 * Run: node n8n/scripts/build-workflow.js
 */
const fs = require('fs');
const path = require('path');
const { randomUUID } = require('crypto');

const ids = {};
function nid(name) {
  if (!ids[name]) ids[name] = randomUUID();
  return ids[name];
}

function node(name, type, typeVersion, x, y, parameters, extra = {}) {
  return {
    parameters,
    id: nid(name),
    name,
    type,
    typeVersion,
    position: [x, y],
    ...extra,
  };
}

function cred(type, name) {
  return { [type]: { id: '', name } };
}

const VALIDATE_CODE = `const errors = [];
const item = $input.first();
const body = item.json.body || item.json;
const headers = item.json.headers || {};
const binary = item.binary || {};

const secret = $env.WEBHOOK_SECRET;
if (secret && headers['x-webhook-secret'] !== secret) {
  errors.push({ field: 'auth', message: 'Invalid webhook secret' });
}

const name = (body.candidate_name || '').trim();
const email = (body.candidate_email || '').trim();
const jobId = (body.job_id || '').trim();

if (!name) errors.push({ field: 'candidate_name', message: 'Candidate name is required' });
if (!email) errors.push({ field: 'candidate_email', message: 'Candidate email is required' });
if (!jobId) errors.push({ field: 'job_id', message: 'Job ID is required' });

const emailRegex = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\\.[A-Za-z]{2,}$/;
if (email && !emailRegex.test(email)) {
  errors.push({ field: 'candidate_email', message: 'Invalid email format' });
}

const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
if (jobId && !uuidRegex.test(jobId)) {
  errors.push({ field: 'job_id', message: 'Job ID must be a valid UUID' });
}

const cv = binary.cv;
if (!cv) {
  errors.push({ field: 'cv', message: 'CV/resume PDF is required' });
} else {
  const maxBytes = (parseInt($env.MAX_FILE_SIZE_MB) || 5) * 1024 * 1024;
  if (cv.mimeType && cv.mimeType !== 'application/pdf') {
    errors.push({ field: 'cv', message: 'Only PDF files are accepted' });
  }
  if (cv.fileSize && cv.fileSize > maxBytes) {
    errors.push({ field: 'cv', message: 'File exceeds ' + ($env.MAX_FILE_SIZE_MB || 5) + 'MB limit' });
  }
}

if (errors.length > 0) {
  return [{ json: { valid: false, errors, error_code: 'VALIDATION_FAILED', http_status: 400 } }];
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
      mimeType: cv.mimeType || 'application/pdf',
      size: cv.fileSize || 0,
    },
    submitted_at: new Date().toISOString(),
  },
  binary,
}];`;

const NORMALIZE_CODE = `const maxChars = parseInt($env.MAX_RESUME_TEXT_CHARS) || 50000;
const ctx = $('Enrich Context').first().json;
let text = ($input.first().json.text || $input.first().json.data || $input.first().json.raw_text || '')
  .replace(/\\0/g, '')
  .replace(/[ \\t]+/g, ' ')
  .replace(/\\n{3,}/g, '\\n\\n')
  .trim();

if (!text) {
  return [{ json: { extraction_status: 'FAILED', error_code: 'EMPTY_PDF', http_status: 422, message: 'PDF contains no extractable text', candidate_id: ctx.candidate_id, job_id: ctx.job_id } }];
}

if (text.length > maxChars) {
  text = text.substring(0, maxChars) + '\\n[TRUNCATED]';
}

const sections = {
  skills: /skills|competencies|technologies/i.test(text),
  experience: /experience|employment|work history/i.test(text),
  education: /education|academic/i.test(text),
  certifications: /certifications|certificates|licenses/i.test(text),
  projects: /projects|portfolio/i.test(text),
};

return [{
  json: {
    extraction_status: 'SUCCESS',
    resume_text: text,
    char_count: text.length,
    sections_detected: sections,
    candidate_id: ctx.candidate_id,
    job_id: ctx.job_id,
  },
}];`;

const PREPARE_AI_CODE = `const job = $('Merge Job Context').first().json;
const resumeText = $('Normalize Resume Text').first().json.resume_text;

const systemPrompt = [
  'You are a resume analyst assisting recruiters. You are NOT a hiring manager and do NOT make hiring decisions.',
  'Extract ONLY information explicitly found in the resume text.',
  'If information is missing, use "Not found in resume" for strings or empty arrays for lists.',
  'Do NOT invent experience, skills, education, or certifications.',
  'Do NOT evaluate or infer protected characteristics (race, ethnicity, religion, gender, sexual orientation, disability, health, age, political affiliation).',
  'Do NOT use names, photos, addresses, or irrelevant personal information as factors.',
  'Focus only on job-relevant qualifications, skills, experience, education, certifications, and projects.',
  'Do NOT compute scores or recommendations — extraction only.',
  'Return ONLY valid JSON matching the required schema. No markdown fences.',
].join(' ');

const userPrompt = [
  '## Job Title',
  job.title,
  '',
  '## Required Skills',
  JSON.stringify(job.required_skills || []),
  '',
  '## Preferred Skills',
  JSON.stringify(job.preferred_skills || []),
  '',
  '## Minimum Experience (years)',
  String(job.minimum_experience || 0),
  '',
  '## Education Requirements',
  JSON.stringify(job.education_requirements || []),
  '',
  '## Certification Requirements',
  JSON.stringify(job.certification_requirements || []),
  '',
  '## Responsibilities',
  JSON.stringify(job.responsibilities || []),
  '',
  '## Job Description',
  job.description || '',
  '',
  '## Resume Text',
  resumeText,
  '',
  'Extract matched_required_skills and missing_required_skills by comparing resume evidence to required skills.',
  'Extract matched_preferred_skills similarly for preferred skills.',
  'Include evidence array with claim and resume_quote for key findings.',
].join('\\n');

return [{ json: { systemPrompt, userPrompt, resume_text: resumeText, job } }];`;

const PARSE_AI_CODE = `const item = $input.first().json;
const resumeText = $('Normalize Resume Text').first().json.resume_text || '';

let content = item.choices?.[0]?.message?.content
  || item.message?.content
  || item.text
  || item.content
  || '';

if (typeof content === 'object') content = JSON.stringify(content);
content = String(content || '').trim();
if (content.startsWith('\`\`\`')) {
  content = content.replace(/^\\\`\\\`\\\`(?:json)?\\n?/, '').replace(/\\n?\\\`\\\`\\\`$/, '');
}

let ai_analysis;
try {
  ai_analysis = JSON.parse(content);
} catch (e) {
  return [{ json: { ai_valid: false, parse_error: e.message, raw_content: content } }];
}

const required = [
  'candidate_summary', 'skills', 'matched_required_skills', 'missing_required_skills',
  'matched_preferred_skills', 'experience_years', 'relevant_experience', 'education',
  'certifications', 'projects', 'strengths', 'gaps', 'evidence',
];
const validationErrors = [];
for (const field of required) {
  if (ai_analysis[field] === undefined || ai_analysis[field] === null) {
    validationErrors.push('Missing field: ' + field);
  }
}
if (typeof ai_analysis.experience_years !== 'number' || ai_analysis.experience_years < 0) {
  validationErrors.push('experience_years must be a non-negative number');
}

const blocklist = /\\b(race|ethnicity|religion|gender|sexual orientation|disability|age|political)\\b/i;
if (blocklist.test(JSON.stringify(ai_analysis))) {
  validationErrors.push('Output may contain protected-characteristic references');
}

if (validationErrors.length > 0) {
  return [{ json: { ai_valid: false, validation_errors: validationErrors, ai_analysis } }];
}

return [{ json: { ai_valid: true, ai_analysis, resume_text: resumeText } }];`;

const SCORE_CODE = `const analysis = $('Parse AI Response').first().json.ai_analysis;
const job = $('Merge Job Context').first().json;

let weights, thresholds;
try {
  const settings = $('Load Scoring Config').first()?.json;
  weights = settings?.scoring_weights || JSON.parse($env.SCORING_WEIGHTS || '{"required_skills":40,"experience":25,"preferred_skills":15,"education_certifications":10,"projects":10}');
  thresholds = settings?.scoring_thresholds || JSON.parse($env.SCORING_THRESHOLDS || '{"strong_match":80,"maybe":60}');
} catch (e) {
  weights = { required_skills: 40, experience: 25, preferred_skills: 15, education_certifications: 10, projects: 10 };
  thresholds = { strong_match: 80, maybe: 60 };
}

const required = job.required_skills || [];
const preferred = job.preferred_skills || [];
const minExp = job.minimum_experience || 0;
const matchedReq = analysis.matched_required_skills || [];
const matchedPref = analysis.matched_preferred_skills || [];
const expYears = analysis.experience_years || 0;

const reqScore = required.length === 0
  ? weights.required_skills
  : Math.round((matchedReq.length / required.length) * weights.required_skills);

let expScore = 0;
if (expYears >= minExp) expScore = weights.experience;
else if (minExp > 0) expScore = Math.round((expYears / minExp) * weights.experience);

const prefScore = preferred.length === 0
  ? weights.preferred_skills
  : Math.round((matchedPref.length / preferred.length) * weights.preferred_skills);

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

const projectCount = (analysis.projects || []).length;
let projScore = 0;
if (projectCount === 1) projScore = Math.round(weights.projects * 0.4);
else if (projectCount === 2) projScore = Math.round(weights.projects * 0.7);
else if (projectCount >= 3) projScore = weights.projects;

const score_breakdown = {
  required_skills: reqScore,
  experience: expScore,
  preferred_skills: prefScore,
  education_certifications: eduScore,
  projects: projScore,
};

const match_score = Object.values(score_breakdown).reduce((a, b) => a + b, 0);

let recommendation;
if (match_score >= thresholds.strong_match) recommendation = 'STRONG_MATCH';
else if (match_score >= thresholds.maybe) recommendation = 'MAYBE';
else recommendation = 'REJECT';

const score_explanation = [
  'Required skills: ' + matchedReq.length + '/' + required.length + ' matched (' + reqScore + '/' + weights.required_skills + ' pts).',
  'Experience: ' + expYears + ' years vs ' + minExp + ' minimum (' + expScore + '/' + weights.experience + ' pts).',
  'Preferred skills: ' + matchedPref.length + '/' + preferred.length + ' matched (' + prefScore + '/' + weights.preferred_skills + ' pts).',
  'Education/certifications: ' + eduScore + '/' + weights.education_certifications + ' pts.',
  'Projects: ' + projectCount + ' found (' + projScore + '/' + weights.projects + ' pts).',
  'Total: ' + match_score + '/100. AI recommendation: ' + recommendation + '. Human review required.',
].join(' ');

return [{ json: { match_score, score_breakdown, score_explanation, recommendation, scoring_weights: weights, ai_analysis: analysis } }];`;

const MERGE_JOB_CODE = `const jobRow = $input.first().json;
const ctx = $('Enrich Context').first().json;

if (!jobRow || !jobRow.id) {
  if ($env.MOCK_JOB_DATA === 'true') {
    return [{
      json: {
        id: 'b0000000-0000-4000-8000-000000000001',
        title: 'Senior UI/UX Designer',
        description: 'Lead end-to-end product design for B2B SaaS platform.',
        required_skills: ['Figma', 'UX Research', 'Design Systems', 'Responsive Design'],
        preferred_skills: ['HTML', 'CSS', 'React', 'AI Product Design'],
        minimum_experience: 5,
        education_requirements: ["Bachelor's degree in Design, HCI, or related field"],
        certification_requirements: [],
        responsibilities: ['Lead UX research', 'Create Figma prototypes', 'Maintain design system'],
        _mock: true,
        ...ctx,
      },
    }];
  }
  return [{ json: { job_found: false, error_code: 'JOB_NOT_FOUND', http_status: 404, message: 'Job ID not found', candidate_id: ctx.candidate_id, job_id: ctx.job_id } }];
}

return [{ json: { ...ctx, ...jobRow, job_found: true } }];`;

const FORMAT_ERROR_CODE = `const item = $input.first().json;
const code = item.error_code || 'INTERNAL_ERROR';
const statusMap = {
  VALIDATION_FAILED: 400,
  INVALID_FILE_TYPE: 400,
  FILE_TOO_LARGE: 400,
  MISSING_PDF: 400,
  JOB_NOT_FOUND: 404,
  DUPLICATE_SUBMISSION: 409,
  PDF_EXTRACTION_FAILED: 422,
  EMPTY_PDF: 422,
  AI_ANALYSIS_FAILED: 500,
  AI_VALIDATION_FAILED: 500,
  DATABASE_ERROR: 500,
};
const http_status = item.http_status || statusMap[code] || 500;
let message = item.message;
if (!message && item.errors) {
  message = item.errors.map(e => e.message).join('; ');
}
if (!message) message = 'An error occurred processing the resume submission.';

return [{
  json: {
    success: false,
    error: code,
    message,
    details: item.errors || undefined,
    candidate_id: item.candidate_id || item.existing_candidate_id || null,
    analysis_id: item.analysis_id || item.existing_analysis_id || null,
    http_status,
    event_type: item.event_type || code,
    severity: 'ERROR',
    metadata: item,
  },
}];`;

const BUILD_EMAIL_CODE = `const score = $('Calculate Score').first().json;
const ctx = $('Enrich Context').first().json;
const job = $('Merge Job Context').first().json;
const analysisId = $('Insert Analysis').first().json.id;
const settings = $('Load Notification Settings').first().json;
const ai = score.ai_analysis;

const rec = score.recommendation;
let shouldNotify = false;
if (rec === 'STRONG_MATCH') shouldNotify = settings.notify_strong_match !== false;
if (rec === 'MAYBE') shouldNotify = settings.notify_maybe !== false;
if (rec === 'REJECT') shouldNotify = settings.notify_reject === true;

if ($env.WORKFLOW_TEST_MODE === 'true') {
  return [{ json: { email_sent: false, reason: 'test_mode', shouldNotify } }];
}

if (!shouldNotify) {
  return [{ json: { email_sent: false, reason: 'disabled_for_category', shouldNotify } }];
}

const subjects = {
  STRONG_MATCH: '🟢 Strong Match — ' + job.title + ' — ' + ctx.candidate_name,
  MAYBE: '🟡 Review Needed — ' + job.title + ' — ' + ctx.candidate_name,
  REJECT: '🔴 Low Match — ' + job.title + ' — ' + ctx.candidate_name,
};

const dashboardUrl = ($env.DASHBOARD_URL || 'http://localhost:3000') + '/candidates/' + analysisId;
const strengths = (ai.strengths || []).slice(0, 3).map(s => '<li>' + s + '</li>').join('');
const gaps = (ai.gaps || []).slice(0, 3).map(g => '<li>' + g + '</li>').join('');

const html = [
  '<h2>New AI Resume Screening Result</h2>',
  '<p><strong>AI recommendation — Human review required</strong></p>',
  '<p><strong>Candidate:</strong> ' + ctx.candidate_name + '</p>',
  '<p><strong>Job:</strong> ' + job.title + '</p>',
  '<p><strong>Match Score:</strong> ' + score.match_score + '/100</p>',
  '<p><strong>Recommendation:</strong> ' + rec + '</p>',
  '<h3>Top Strengths</h3><ul>' + strengths + '</ul>',
  '<h3>Main Gaps</h3><ul>' + gaps + '</ul>',
  '<p><a href="' + dashboardUrl + '">View in Recruiter Dashboard</a></p>',
].join('');

return [{
  json: {
    shouldNotify: true,
    email_sent: true,
    to: settings.recruiter_email,
    subject: subjects[rec] || ('Resume Screening — ' + job.title),
    html,
    recommendation: rec,
    analysis_id: analysisId,
  },
}];`;

const nodes = [
  node('Receive Resume Submission', 'n8n-nodes-base.webhook', 2, 0, 300, {
    httpMethod: 'POST',
    path: 'resume-submit',
    responseMode: 'responseNode',
    options: { binaryPropertyName: 'cv' },
  }, { webhookId: nid('webhook-resume-submit') }),

  node('Validate Input', 'n8n-nodes-base.code', 2, 220, 300, { jsCode: VALIDATE_CODE }),

  node('Validation Passed?', 'n8n-nodes-base.if', 2, 440, 300, {
    conditions: {
      options: { caseSensitive: true, leftValue: '', typeValidation: 'strict' },
      conditions: [{ id: nid('cond-valid'), leftValue: '={{ $json.valid }}', rightValue: true, operator: { type: 'boolean', operation: 'true' } }],
      combinator: 'and',
    },
  }),

  node('Format Validation Error', 'n8n-nodes-base.code', 2, 660, 500, {
    jsCode: `const v = $('Validate Input').first().json;\nreturn [{ json: { ...v, error_code: 'VALIDATION_FAILED', http_status: 400, event_type: 'VALIDATION_ERROR' } }];`,
  }),

  node('Enrich Context', 'n8n-nodes-base.code', 2, 660, 300, {
    jsCode: `const v = $input.first();\nconst binary = v.binary || $('Validate Input').first().binary;\nreturn [{\n  json: {\n    candidate_id: v.json.candidate_id,\n    submission_id: v.json.submission_id,\n    candidate_name: v.json.candidate_name,\n    candidate_email: v.json.candidate_email,\n    job_id: v.json.job_id,\n    file_meta: v.json.file_meta,\n    submitted_at: v.json.submitted_at,\n  },\n  binary,\n}];`,
  }),

  node('Hash Resume File', 'n8n-nodes-base.crypto', 1, 880, 300, {
    action: 'hash',
    type: 'SHA256',
    value: '={{ $binary.cv.data }}',
    dataPropertyName: 'file_hash',
  }),

  node('Check Duplicate', 'n8n-nodes-base.postgres', 2.5, 1100, 300, {
    operation: 'executeQuery',
    query: `SELECT r.id AS resume_id, r.candidate_id, ra.id AS analysis_id, ra.analysis_status
FROM resumes r
JOIN candidates c ON c.id = r.candidate_id
LEFT JOIN resume_analysis ra ON ra.resume_id = r.id
WHERE c.email = $1 AND r.job_id = $2::uuid AND r.file_hash = $3
LIMIT 1;`,
    options: { queryReplacement: "={{ [$('Enrich Context').item.json.candidate_email, $('Enrich Context').item.json.job_id, $json.file_hash] }}" },
  }, { credentials: cred('postgres', 'Supabase Postgres'), alwaysOutputData: true }),

  node('Is Duplicate?', 'n8n-nodes-base.if', 2, 1320, 300, {
    conditions: {
      options: { caseSensitive: true, leftValue: '', typeValidation: 'strict' },
      conditions: [{ id: nid('cond-dup'), leftValue: '={{ $json.resume_id }}', rightValue: '', operator: { type: 'string', operation: 'notEmpty' } }],
      combinator: 'and',
    },
  }),

  node('Format Duplicate Error', 'n8n-nodes-base.code', 2, 1540, 500, {
    jsCode: `const dup = $('Check Duplicate').first().json;\nconst ctx = $('Enrich Context').first().json;\nreturn [{ json: { error_code: 'DUPLICATE_SUBMISSION', http_status: 409, message: 'This resume has already been submitted for this job.', existing_candidate_id: dup.candidate_id, existing_analysis_id: dup.analysis_id, candidate_id: dup.candidate_id, analysis_id: dup.analysis_id, event_type: 'DUPLICATE_SUBMISSION' } }];`,
  }),

  node('Get Job Description', 'n8n-nodes-base.postgres', 2.5, 1540, 300, {
    operation: 'executeQuery',
    query: `SELECT id, title, description, required_skills, preferred_skills, minimum_experience,
  education_requirements, certification_requirements, responsibilities
FROM jobs WHERE id = $1::uuid AND is_active = true LIMIT 1;`,
    options: { queryReplacement: "={{ [$('Enrich Context').item.json.job_id] }}" },
  }, { credentials: cred('postgres', 'Supabase Postgres'), alwaysOutputData: true }),

  node('Merge Job Context', 'n8n-nodes-base.code', 2, 1760, 300, { jsCode: MERGE_JOB_CODE }),

  node('Job Found?', 'n8n-nodes-base.if', 2, 1980, 300, {
    conditions: {
      options: { caseSensitive: true, leftValue: '', typeValidation: 'strict' },
      conditions: [{ id: nid('cond-job'), leftValue: '={{ $json.job_found }}', rightValue: true, operator: { type: 'boolean', operation: 'true' } }],
      combinator: 'and',
    },
  }),

  node('Format Job Not Found Error', 'n8n-nodes-base.code', 2, 2200, 500, {
    jsCode: `return [{ json: $('Merge Job Context').first().json }];`,
  }),

  node('Extract PDF Text', 'n8n-nodes-base.extractFromFile', 1, 2200, 300, {
    operation: 'pdf',
    binaryPropertyName: 'cv',
    options: {},
  }),

  node('Normalize Resume Text', 'n8n-nodes-base.code', 2, 2420, 300, { jsCode: NORMALIZE_CODE }),

  node('Extraction Success?', 'n8n-nodes-base.if', 2, 2640, 300, {
    conditions: {
      options: { caseSensitive: true, leftValue: '', typeValidation: 'strict' },
      conditions: [{ id: nid('cond-ext'), leftValue: '={{ $json.extraction_status }}', rightValue: 'SUCCESS', operator: { type: 'string', operation: 'equals' } }],
      combinator: 'and',
    },
  }),

  node('Format PDF Error', 'n8n-nodes-base.code', 2, 2860, 500, {
    jsCode: `const e = $('Normalize Resume Text').first().json;\nreturn [{ json: { ...e, error_code: e.error_code || 'PDF_EXTRACTION_FAILED', http_status: 422, event_type: 'PDF_EXTRACTION_FAILED', message: e.message || 'Unable to extract text from PDF' } }];`,
  }),

  node('Prepare AI Prompt', 'n8n-nodes-base.code', 2, 2860, 300, { jsCode: PREPARE_AI_CODE }),

  node('AI Resume Analysis', 'n8n-nodes-base.httpRequest', 4.2, 3080, 300, {
    method: 'POST',
    url: 'https://api.openai.com/v1/chat/completions',
    authentication: 'predefinedCredentialType',
    nodeCredentialType: 'openAiApi',
    sendBody: true,
    specifyBody: 'json',
    jsonBody: `={{ JSON.stringify({ model: $env.LLM_MODEL || 'gpt-4o-mini', temperature: 0.1, response_format: { type: 'json_object' }, messages: [{ role: 'system', content: $json.systemPrompt }, { role: 'user', content: $json.userPrompt }] }) }}`,
    options: { timeout: 60000 },
  }, { credentials: cred('openAiApi', 'OpenAI API'), retryOnFail: true, maxTries: 2, waitBetweenTries: 3000 }),

  node('Parse AI Response', 'n8n-nodes-base.code', 2, 3300, 300, { jsCode: PARSE_AI_CODE }),

  node('AI Output Valid?', 'n8n-nodes-base.if', 2, 3520, 300, {
    conditions: {
      options: { caseSensitive: true, leftValue: '', typeValidation: 'strict' },
      conditions: [{ id: nid('cond-ai'), leftValue: '={{ $json.ai_valid }}', rightValue: true, operator: { type: 'boolean', operation: 'true' } }],
      combinator: 'and',
    },
  }),

  node('Format AI Error', 'n8n-nodes-base.code', 2, 3740, 500, {
    jsCode: `const p = $('Parse AI Response').first().json;\nconst ctx = $('Enrich Context').first().json;\nreturn [{ json: { error_code: 'AI_VALIDATION_FAILED', http_status: 500, message: 'Analysis could not be completed', candidate_id: ctx.candidate_id, job_id: ctx.job_id, event_type: 'AI_VALIDATION_FAILED', details: p.validation_errors || p.parse_error } }];`,
  }),

  node('Load Scoring Config', 'n8n-nodes-base.postgres', 2.5, 3740, 300, {
    operation: 'executeQuery',
    query: 'SELECT scoring_weights, scoring_thresholds, recruiter_email, notify_strong_match, notify_maybe, notify_reject FROM recruiter_settings LIMIT 1;',
    options: {},
  }, { credentials: cred('postgres', 'Supabase Postgres'), alwaysOutputData: true }),

  node('Calculate Score', 'n8n-nodes-base.code', 2, 3960, 300, { jsCode: SCORE_CODE }),

  node('Find or Create Candidate', 'n8n-nodes-base.postgres', 2.5, 4180, 300, {
    operation: 'executeQuery',
    query: `WITH existing AS (
  SELECT id FROM candidates WHERE email = $3 LIMIT 1
),
chosen AS (
  SELECT COALESCE((SELECT id FROM existing), $1::uuid) AS id
),
upsert AS (
  INSERT INTO candidates (id, name, email)
  SELECT chosen.id, $2, $3 FROM chosen
  ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, updated_at = now()
  RETURNING id, name, email
)
SELECT * FROM upsert;`,
    options: {
      queryReplacement: "={{ [$('Enrich Context').item.json.candidate_id, $('Enrich Context').item.json.candidate_name, $('Enrich Context').item.json.candidate_email] }}",
    },
  }, { credentials: cred('postgres', 'Supabase Postgres') }),

  node('Attach PDF Binary', 'n8n-nodes-base.code', 2, 4290, 300, {
    jsCode: `const candidate = $('Find or Create Candidate').first().json;\nconst binary = $('Enrich Context').first().binary || $('Validate Input').first().binary;\nreturn [{ json: candidate, binary }];`,
  }),

  node('Upload PDF to Storage', 'n8n-nodes-base.httpRequest', 4.2, 4400, 300, {
    method: 'POST',
    url: "={{ $env.SUPABASE_URL + '/storage/v1/object/resumes/' + $('Enrich Context').item.json.job_id + '/' + $('Find or Create Candidate').item.json.id + '/' + $('Enrich Context').item.json.file_meta.name }}",
    authentication: 'genericCredentialType',
    genericAuthType: 'httpHeaderAuth',
    sendHeaders: true,
    headerParameters: { parameters: [{ name: 'Content-Type', value: 'application/pdf' }] },
    sendBody: true,
    contentType: 'binaryData',
    inputDataFieldName: 'cv',
    options: {},
  }, { credentials: cred('httpHeaderAuth', 'Supabase Service Role') }),

  node('Set Storage Path', 'n8n-nodes-base.set', 3.4, 4620, 300, {
    assignments: {
      assignments: [
        {
          id: nid('sp'),
          name: 'storage_path',
          value: "={{ 'resumes/' + $('Enrich Context').item.json.job_id + '/' + $('Find or Create Candidate').item.json.id + '/' + $('Enrich Context').item.json.file_meta.name }}",
          type: 'string',
        },
      ],
    },
    includeOtherFields: true,
  }),

  node('Insert Resume', 'n8n-nodes-base.postgres', 2.5, 4840, 300, {
    operation: 'executeQuery',
    query: `INSERT INTO resumes (candidate_id, job_id, file_name, file_type, file_size, file_hash, storage_path)
VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6, $7)
RETURNING id, uploaded_at;`,
    options: {
      queryReplacement: "={{ [$('Find or Create Candidate').item.json.id, $('Enrich Context').item.json.job_id, $('Enrich Context').item.json.file_meta.name, 'application/pdf', $('Enrich Context').item.json.file_meta.size, $('Hash Resume File').item.json.file_hash, $json.storage_path] }}",
    },
  }, { credentials: cred('postgres', 'Supabase Postgres') }),

  node('Insert Analysis', 'n8n-nodes-base.postgres', 2.5, 5060, 300, {
    operation: 'executeQuery',
    query: `INSERT INTO resume_analysis (
  candidate_id, job_id, resume_id, candidate_summary, skills,
  matched_required_skills, missing_required_skills, matched_preferred_skills,
  experience_years, relevant_experience, education, certifications,
  projects, strengths, gaps, evidence,
  ai_recommendation, recruiter_decision, review_status, analysis_status
) VALUES (
  $1::uuid, $2::uuid, $3::uuid, $4, $5::jsonb,
  $6::jsonb, $7::jsonb, $8::jsonb,
  $9, $10::jsonb, $11::jsonb, $12::jsonb,
  $13::jsonb, $14::jsonb, $15::jsonb, $16::jsonb,
  $17::ai_recommendation, 'PENDING', 'HUMAN_REVIEW_PENDING', 'COMPLETED'
) RETURNING id;`,
    options: {
      queryReplacement: `={{ [
  $('Find or Create Candidate').item.json.id,
  $('Enrich Context').item.json.job_id,
  $('Insert Resume').item.json.id,
  $('Calculate Score').item.json.ai_analysis.candidate_summary,
  JSON.stringify($('Calculate Score').item.json.ai_analysis.skills || []),
  JSON.stringify($('Calculate Score').item.json.ai_analysis.matched_required_skills || []),
  JSON.stringify($('Calculate Score').item.json.ai_analysis.missing_required_skills || []),
  JSON.stringify($('Calculate Score').item.json.ai_analysis.matched_preferred_skills || []),
  $('Calculate Score').item.json.ai_analysis.experience_years,
  JSON.stringify($('Calculate Score').item.json.ai_analysis.relevant_experience || []),
  JSON.stringify($('Calculate Score').item.json.ai_analysis.education || []),
  JSON.stringify($('Calculate Score').item.json.ai_analysis.certifications || []),
  JSON.stringify($('Calculate Score').item.json.ai_analysis.projects || []),
  JSON.stringify($('Calculate Score').item.json.ai_analysis.strengths || []),
  JSON.stringify($('Calculate Score').item.json.ai_analysis.gaps || []),
  JSON.stringify($('Calculate Score').item.json.ai_analysis.evidence || []),
  $('Calculate Score').item.json.recommendation
] }}`,
    },
  }, { credentials: cred('postgres', 'Supabase Postgres') }),

  node('Insert Score', 'n8n-nodes-base.postgres', 2.5, 5280, 300, {
    operation: 'executeQuery',
    query: `INSERT INTO candidate_scores (analysis_id, match_score, score_breakdown, score_explanation, scoring_weights)
VALUES ($1::uuid, $2, $3::jsonb, $4, $5::jsonb) RETURNING id;`,
    options: {
      queryReplacement: `={{ [
  $('Insert Analysis').item.json.id,
  $('Calculate Score').item.json.match_score,
  JSON.stringify($('Calculate Score').item.json.score_breakdown),
  $('Calculate Score').item.json.score_explanation,
  JSON.stringify($('Calculate Score').item.json.scoring_weights)
] }}`,
    },
  }, { credentials: cred('postgres', 'Supabase Postgres') }),

  node('Log Event Completed', 'n8n-nodes-base.postgres', 2.5, 5500, 300, {
    operation: 'executeQuery',
    query: `INSERT INTO screening_events (candidate_id, job_id, analysis_id, event_type, severity, message, metadata)
VALUES ($1::uuid, $2::uuid, $3::uuid, 'ANALYSIS_COMPLETED', 'INFO', 'Resume analysis completed successfully', $4::jsonb);`,
    options: {
      queryReplacement: `={{ [
  $('Find or Create Candidate').item.json.id,
  $('Enrich Context').item.json.job_id,
  $('Insert Analysis').item.json.id,
  JSON.stringify({ match_score: $('Calculate Score').item.json.match_score, recommendation: $('Calculate Score').item.json.recommendation, job_title: $('Merge Job Context').item.json.title })
] }}`,
    },
  }, { credentials: cred('postgres', 'Supabase Postgres') }),

  node('Load Notification Settings', 'n8n-nodes-base.postgres', 2.5, 5720, 300, {
    operation: 'executeQuery',
    query: 'SELECT recruiter_email, notify_strong_match, notify_maybe, notify_reject FROM recruiter_settings LIMIT 1;',
    options: {},
  }, { credentials: cred('postgres', 'Supabase Postgres'), alwaysOutputData: true }),

  node('Build Email', 'n8n-nodes-base.code', 2, 5940, 300, { jsCode: BUILD_EMAIL_CODE }),

  node('Should Send Email?', 'n8n-nodes-base.if', 2, 6160, 300, {
    conditions: {
      options: { caseSensitive: true, leftValue: '', typeValidation: 'strict' },
      conditions: [{ id: nid('cond-email'), leftValue: '={{ $json.shouldNotify }}', rightValue: true, operator: { type: 'boolean', operation: 'true' } }],
      combinator: 'and',
    },
  }),

  node('Send Recruiter Email', 'n8n-nodes-base.emailSend', 2.1, 6380, 200, {
    fromEmail: '={{ $env.SMTP_FROM_EMAIL || "noreply@example.com" }}',
    toEmail: '={{ $json.to }}',
    subject: '={{ $json.subject }}',
    emailFormat: 'html',
    html: '={{ $json.html }}',
    options: {},
  }, { credentials: cred('smtp', 'SMTP Recruiter'), continueOnFail: true }),

  node('Log Email Event', 'n8n-nodes-base.postgres', 2.5, 6600, 300, {
    operation: 'executeQuery',
    query: `INSERT INTO screening_events (candidate_id, job_id, analysis_id, event_type, severity, message, metadata)
VALUES ($1::uuid, $2::uuid, $3::uuid, $4::screening_event_type, 'INFO', $5, $6::jsonb);`,
    options: {
      queryReplacement: `={{ [
  $('Find or Create Candidate').item.json.id,
  $('Enrich Context').item.json.job_id,
  $('Insert Analysis').item.json.id,
  $('Send Recruiter Email').item.json.error ? 'EMAIL_NOTIFICATION_FAILED' : 'EMAIL_NOTIFICATION_SENT',
  $('Send Recruiter Email').item.json.error ? 'Email notification failed' : 'Recruiter notification sent',
  JSON.stringify({ recommendation: $('Calculate Score').item.json.recommendation })
] }}`,
    },
  }, { credentials: cred('postgres', 'Supabase Postgres'), continueOnFail: true }),

  node('Success Response', 'n8n-nodes-base.respondToWebhook', 1.1, 6820, 300, {
    respondWith: 'json',
    responseBody: `={{ JSON.stringify({ success: true, message: 'Resume received successfully', candidate_id: $('Find or Create Candidate').item.json.id, analysis_id: $('Insert Analysis').item.json.id, match_score: $('Calculate Score').item.json.match_score, recommendation: $('Calculate Score').item.json.recommendation, analysis_status: 'COMPLETED' }) }}`,
    options: { responseCode: 200 },
  }),

  node('Format Error Response', 'n8n-nodes-base.code', 2, 1760, 700, { jsCode: FORMAT_ERROR_CODE }),

  node('Log Error Event', 'n8n-nodes-base.postgres', 2.5, 1980, 700, {
    operation: 'executeQuery',
    query: `INSERT INTO screening_events (candidate_id, job_id, event_type, severity, message, metadata)
VALUES ($1::uuid, $2::uuid, $3::screening_event_type, 'ERROR', $4, $5::jsonb);`,
    options: {
      queryReplacement: `={{ [
  $json.candidate_id || null,
  $json.job_id || $('Enrich Context').first()?.json?.job_id || null,
  $json.event_type || 'VALIDATION_ERROR',
  $json.message,
  JSON.stringify($json.metadata || $json)
] }}`,
    },
  }, { credentials: cred('postgres', 'Supabase Postgres'), continueOnFail: true }),

  node('Error Response', 'n8n-nodes-base.respondToWebhook', 1.1, 2200, 700, {
    respondWith: 'json',
    responseBody: `={{ JSON.stringify({ success: false, error: $json.error, message: $json.message, details: $json.details, candidate_id: $json.candidate_id, analysis_id: $json.analysis_id }) }}`,
    options: { responseCode: '={{ $json.http_status }}' },
  }),

  node('Sticky Note — Entry', 'n8n-nodes-base.stickyNote', 1, -200, 200, {
    content: '## Resume Screening Webhook\nPOST multipart/form-data\nFields: candidate_name, candidate_email, job_id, cv (PDF)\n\nAI provides recommendation only — human review required.',
    height: 200,
    width: 360,
  }),

  node('Sticky Note — AI', 'n8n-nodes-base.stickyNote', 1, 2860, 80, {
    content: '## AI Extraction Only\nLLM extracts facts from resume.\nScoring is deterministic in Calculate Score node.\nConfigure OPENAI via credential + LLM_MODEL env var.',
    height: 160,
    width: 320,
  }),

  node('Sticky Note — OCR', 'n8n-nodes-base.stickyNote', 1, 2420, 80, {
    content: '## OCR Extension Point\nIf extracted text < 100 chars, add OCR branch here before Normalize (Tesseract / Google Vision).',
    height: 140,
    width: 300,
  }),
];

function connect(from, to, outputIndex = 0) {
  if (!connections[from]) connections[from] = { main: [] };
  while (connections[from].main.length <= outputIndex) connections[from].main.push([]);
  connections[from].main[outputIndex].push({ node: to, type: 'main', index: 0 });
}

const connections = {};

connect('Receive Resume Submission', 'Validate Input');
connect('Validate Input', 'Validation Passed?');
connect('Validation Passed?', 'Enrich Context', 0);
connect('Validation Passed?', 'Format Validation Error', 1);
connect('Format Validation Error', 'Format Error Response');
connect('Enrich Context', 'Hash Resume File');
connect('Hash Resume File', 'Check Duplicate');
connect('Check Duplicate', 'Is Duplicate?');
connect('Is Duplicate?', 'Get Job Description', 0);
connect('Is Duplicate?', 'Format Duplicate Error', 1);
connect('Format Duplicate Error', 'Format Error Response');
connect('Get Job Description', 'Merge Job Context');
connect('Merge Job Context', 'Job Found?');
connect('Job Found?', 'Extract PDF Text', 0);
connect('Job Found?', 'Format Job Not Found Error', 1);
connect('Format Job Not Found Error', 'Format Error Response');
connect('Extract PDF Text', 'Normalize Resume Text');
connect('Normalize Resume Text', 'Extraction Success?');
connect('Extraction Success?', 'Prepare AI Prompt', 0);
connect('Extraction Success?', 'Format PDF Error', 1);
connect('Format PDF Error', 'Format Error Response');
connect('Prepare AI Prompt', 'AI Resume Analysis');
connect('AI Resume Analysis', 'Parse AI Response');
connect('Parse AI Response', 'AI Output Valid?');
connect('AI Output Valid?', 'Load Scoring Config', 0);
connect('AI Output Valid?', 'Format AI Error', 1);
connect('Format AI Error', 'Format Error Response');
connect('Load Scoring Config', 'Calculate Score');
connect('Calculate Score', 'Find or Create Candidate');
connect('Find or Create Candidate', 'Attach PDF Binary');
connect('Attach PDF Binary', 'Upload PDF to Storage');
connect('Upload PDF to Storage', 'Set Storage Path');
connect('Set Storage Path', 'Insert Resume');
connect('Insert Resume', 'Insert Analysis');
connect('Insert Analysis', 'Insert Score');
connect('Insert Score', 'Log Event Completed');
connect('Log Event Completed', 'Load Notification Settings');
connect('Load Notification Settings', 'Build Email');
connect('Build Email', 'Should Send Email?');
connect('Should Send Email?', 'Send Recruiter Email', 0);
connect('Should Send Email?', 'Success Response', 1);
connect('Send Recruiter Email', 'Log Email Event');
connect('Log Email Event', 'Success Response');
connect('Format Error Response', 'Log Error Event');
connect('Log Error Event', 'Error Response');

const nodeNames = new Set(nodes.map((n) => n.name));
for (const [from, conn] of Object.entries(connections)) {
  if (!nodeNames.has(from)) throw new Error('Missing source node: ' + from);
  for (const outputs of conn.main) {
    for (const c of outputs || []) {
      if (!nodeNames.has(c.node)) throw new Error('Missing target node: ' + c.node + ' from ' + from);
    }
  }
}

const workflow = {
  name: 'Resume Screening — Main',
  nodes,
  connections,
  pinData: {},
  settings: {
    executionOrder: 'v1',
    saveManualExecutions: true,
    callerPolicy: 'workflowsFromSameOwner',
    errorWorkflow: '',
  },
  staticData: null,
  tags: [
    { name: 'resume-screening' },
    { name: 'ai' },
    { name: 'portfolio' },
  ],
  meta: {
    templateCredsSetupCompleted: false,
    instanceId: '',
  },
};

const outPath = path.join(__dirname, '..', 'workflows', 'resume-screening.json');
fs.mkdirSync(path.dirname(outPath), { recursive: true });
fs.writeFileSync(outPath, JSON.stringify(workflow, null, 2));
console.log('Generated', outPath);
console.log('Nodes:', nodes.length);
console.log('Connections validated OK');
