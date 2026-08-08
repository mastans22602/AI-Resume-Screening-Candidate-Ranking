# n8n Workflows

This directory will contain importable n8n workflow JSON files.

| File | Status | Description |
|------|--------|-------------|
| `workflows/resume-screening.json` | Stage 4 (pending) | Main resume screening workflow |

## Design Documentation

The complete node-by-node workflow specification is in:

**[docs/workflow.md](../docs/workflow.md)**

This covers:
- Main workflow (17 nodes) and 6 sub-workflows
- Input/output contracts per node
- SQL queries, AI prompts, scoring logic
- Error routing and connection map
- Manual configuration checklist

## Quick Start (after Stage 4)

1. Import `workflows/resume-screening.json` into n8n
2. Create and link sub-workflow IDs in Execute Workflow nodes
3. Configure credentials (Postgres, OpenAI/Anthropic, SMTP)
4. Set environment variables (see `docs/workflow.md` §2.1)
5. Activate the workflow and test with sample payloads from `sample-data/` (Stage 5)
