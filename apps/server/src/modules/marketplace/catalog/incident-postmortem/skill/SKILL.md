---
name: incident-postmortem
description: Draft a blameless incident postmortem from incident chat logs, alerts and notes, using the bundled template. Use after an outage or incident when asked for a postmortem, incident review, RCA or after-action report.
---

# Draft a postmortem

Fill in `postmortem-template.md`. The goal is learning, not blame: describe what systems and processes allowed the incident, never who "caused" it.

## 1. Build the timeline first

- Extract every timestamped event from the material: first symptom, alerts firing, first human notice, escalations, each mitigation attempt, recovery, all-clear.
- Convert all times to UTC and say so. If a source's timezone is unknown, keep the original and mark it `(tz?)`.
- Mark the four key moments: **start of impact**, **detection**, **mitigation**, **resolution**. Compute time to detect and time to mitigate.
- If the material contradicts itself on a time, keep both with their sources.

## 2. Impact

State who was affected and how, using the numbers in the material: error rates, requests failed, customers affected, revenue or SLA impact. Never estimate a number that was not given; write `[needs data: ...]` instead.

## 3. Causes

- **Trigger**: the change or event that started it (a deploy, a config change, a traffic spike).
- **Contributing factors**: conditions that made it possible or worse (missing alert, untested rollback, a single point of failure, unclear runbook). Expect several.
- Use "the deploy pipeline allowed..." rather than "Alex deployed...". People are named only in the timeline, by role where possible.
- Ask "why was this possible?" at least three levels deep for the trigger.

## 4. What went well, what was hard

Include both. Good detection, a fast rollback or clear communication are worth keeping.

## 5. Follow-up actions

Each action must be:
- specific ("Add an alert when queue depth > 10k for 5 min"), not vague ("improve monitoring");
- tied to a contributing factor;
- labelled `prevent`, `detect` or `mitigate`;
- given an owner placeholder `[owner]` and priority unless the material names them.

Prefer a few strong actions over many weak ones.

## 6. Final check

- No blame language ("failed to", "should have", "careless").
- Every timeline entry has a source.
- Every gap is marked `[needs data: ...]`.
