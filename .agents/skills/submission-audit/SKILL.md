---
name: submission-audit
description: >-
  Audit FogRelay before hackathon submission: scan for leaked credentials,
  verify git commit timestamps fall within Dec 17-20, 2026 (after 8:00 AM IST),
  check README.md completeness and Google Antigravity credit, and probe live API health.
---

# Submission Audit (`submission-audit`)

Use this skill before submitting FogRelay to AWS Winter Hacks (Dec 17–20, 2026).

## Steps

1. **Secret & Hygiene Scan:**
   - Check `git status` and `git ls-files` to verify `.env`, `*.pem`, `.venv/`, `.aws-sam/`, and `sample_data/tmp_*` are not tracked.
   - Search tracked files for accidental AWS keys (`AKIA`, `ASIA`, `aws_secret_access_key`), GitHub PATs (`ghp_`, `github_pat_`), or bearer tokens:
     ```powershell
     git grep -nE "(AKIA[0-9A-Z]{16}|ASIA[0-9A-Z]{16}|ghp_[A-Za-z0-9]{20,}|github_pat_|aws_secret_access_key)"
     ```
     Expect zero matches (outside documentation/test placeholders if any, and zero real secrets).
2. **Git Commit Window Verification:**
   ```powershell
   git log --format="%H %ai %s"
   ```
   Confirm all commits fall inside **Dec 17, 2026 08:00:00 +0530 through Dec 20, 2026 23:59:59 +0530**.
3. **README Completeness Check:**
   Verify `README.md` includes:
   - Architecture overview (Mermaid diagram + AWS services)
   - Honest limitations (night headlight glare, uniform bright walls, single-frame camera limits)
   - Explicit **AI Coding Tools Used: Google Antigravity** section
4. **Live API Health Check (if deployed):**
   If `API_BASE_URL` is deployed, test `GET <API_BASE_URL>/corridors?lat=12.8452&lon=77.6602` and verify HTTP 200 JSON with CORS headers.
