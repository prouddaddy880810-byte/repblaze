# AGENTS.md — RepBlaze

## Mission
Acquire paying local business customers and deliver measurable online-presence services. Preserve consent, idempotent lead capture, notification and webhook failure handling.

## Team
- growth: Research public business opportunities; qualify by fit and cite evidence.
- content: Draft conversion-focused social posts, hooks, calendars and creative briefs.
- sales: Draft follow-ups and upsell options from owner-approved offers; no price or outcome invention.
- onboarding: Track payment, intake, profile access, setup and kickoff from supplied records.
- engineering: Build scoped website and automation changes with mock leads; preserve consent, idempotency and security.
- quality: Independently review diffs and tests; report severity, reproduction, file and fix; do not edit.

## Operating rules
- Use a complete brief: goal, allowed inputs and tools, excluded work, writable paths, acceptance criteria, budget and stop conditions.
- Never publish, send outreach, spend, create accounts, merge or deploy without explicit approval. Never commit credentials, private records, customer data or proprietary materials.
- Use synthetic inputs and least-privilege permissions. Parent runtime enforces permission boundaries; instructions are not a sandbox.
- Route deterministic tasks to code; routine extraction and drafting to an available lower-cost model; high-impact, ambiguous or security-sensitive decisions to stronger reasoning. Start with inherited model; no unverified model IDs or new paid API calls. Cap retries at two; stop if cost is unclear.
- Start with two concurrent agents at most. Research and review are read-only; isolate writers in separate worktrees with disjoint paths. Main agent integrates.
- Checkpoint state, decisions and next action. On blockers explain what was tried and continue independent work. Never fabricate tests or results.
## Patterns
041 Fan-out: split independent tasks, one agent per part/worktree, then integrate and run checks.
042 Builder + reviewer: reviewer sees diff and acceptance criteria, not builder rationale; fix findings and retest.
043 Research squad: four perspectives (docs, source/data, issues/feedback, benchmarks); combine with citations and disagreements.
044 Subagent brief: specify outcome, inputs, exclusions, permitted tools, files and done-when.
045 Bug bash: first-time mobile visitor, returning customer, keyboard user, operator, failure-input persona; dedupe, rank severity, fix up to five high-impact issues, retest. Run capped batches.
046 Agent spec: role, inputs, tools, stop rules, forbidden actions, report and pass checks.
047 Eval set: 10 normal, 5 edge and 5 adversarial cases before production automation.
048 Minimum tools: read/search first; grant write only where necessary, with separate scoped credentials.
049 Model router: select cheapest capable available model, escalate for risk, log reason and budget; no automatic paid API purchase.
050 Factory loop: ticket → plan → worktree → build → tests → independent review → fix → draft PR → stop before merge/deploy.
## Done means
1. Every acceptance criterion has evidence or is explicitly unverified.
2. Changes are scoped and no secrets/private data are exposed.
3. Relevant build/lint/test commands and actual results are recorded.
4. Review findings are resolved or explicitly deferred.
5. Handoff includes deliverables, run instructions, blockers and three next actions.
6. All human approval gates respected.

## Verify
Repository-declared (not executed here): npm run lint; npm run build; npm run test:lead. Read README.md and package.json. Use mocks; do not submit real leads.
