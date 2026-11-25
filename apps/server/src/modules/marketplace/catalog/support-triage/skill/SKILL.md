---
name: support-triage
description: Triage a customer support ticket - classify it, rate severity with the bundled rubric, suggest an owner, list missing information and draft a first reply. Use when a new ticket, bug report or customer email arrives.
---

# Triage a support ticket

Read `severity-rubric.md` before rating severity. Apply it literally; do not invent new levels.

## Steps

1. **Read the whole ticket**, including quoted earlier messages and attachments' names. Note the customer's words for the problem; you will reuse them.
2. **Separate facts from guesses.** Facts: error messages, steps, timestamps, account or plan, environment. Guesses: the customer's theory of the cause. Keep both, labelled.
3. **Classify** into one category: `bug`, `outage`, `billing`, `account-access`, `how-to`, `feature-request`, `data-request` (export, deletion, privacy), `security-report`, `other`.
4. **Rate severity** S1–S4 with the rubric. Quote the rubric line that decided it. If the ticket mentions data loss, a security issue or many users affected, re-check against S1 before settling lower.
5. **Suggest an owner**: the team or queue that should act next (e.g. Billing, Platform on-call, Docs). If a security report, the owner is always the security contact and the reply must not discuss details.
6. **List missing information** you need to act, as questions the customer can answer: exact error text, time and timezone, steps to reproduce, browser/app version, account id. Ask only for what would change the next action.
7. **Check for duplicates or known issues** if you have a tool to search them; otherwise say "not checked".
8. **Draft the first reply**:
   - Acknowledge the specific problem in the customer's words.
   - Say what happens next and roughly when, without promising a fix date.
   - Ask the missing-information questions, numbered, at most four.
   - Plain, warm, short. No blame, no internal names, no speculation about causes.
   - For S1, say that the issue has been escalated.

## Output

```
Category: <category>
Severity: <S1-S4> — "<rubric line>"
Owner: <team>
Summary: <one sentence, customer impact first>
Facts:
- ...
Customer's theory: <or "none">
Missing information:
1. ...
Duplicates/known issues: <links or "none found" or "not checked">

--- Draft reply ---
<reply>
```

Never close, refund, or change an account yourself unless the user explicitly tells you to and you have a tool for it.
