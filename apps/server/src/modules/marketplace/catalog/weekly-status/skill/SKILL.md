---
name: weekly-status
description: Write a concise weekly status report from the week's notes, tickets, commits and meeting summaries. Use when asked for a status update, weekly report, progress summary or stakeholder update.
---

# Weekly status report

The reader is a stakeholder who reads ten of these on a Friday. Lead with what they must know or decide.

## Gather

- The team's goals or milestones for the period. If you were not given them, ask once; if still unknown, group work by theme and say the goals were not provided.
- What happened: completed items, items in progress, slipped items, incidents, decisions made.
- Last week's report, if available, so you can say what changed and whether last week's "next week" happened.

## Decide the overall status

- **Green**: on track for the next milestone.
- **Yellow**: at risk; a known problem could cause a slip, with a plan in place.
- **Red**: will miss the milestone or is blocked without a plan.

Always give the one-sentence reason. Do not choose green to be polite; an honest yellow early is more useful than a surprise red later.

## Write

```
# <Team/project> — week of <date>

**Status: <Green/Yellow/Red>** — <reason in one sentence>

## Highlights
- <2–4 outcomes that matter to the reader, not activity>

## Progress against goals
| Goal | Status | This week | Next |
|------|--------|-----------|------|

## Risks and issues
- <risk> — impact, likelihood, what we are doing, owner

## Decisions needed
- <decision> — options, recommendation, by when, from whom

## Next week
- <3–5 concrete commitments>
```

Rules:
- Outcomes over activity: "Checkout latency down from 900 ms to 300 ms" beats "worked on performance".
- Every risk has an owner and a mitigation, or it says "no mitigation yet".
- Mention slips plainly, with the new expected date.
- Under 350 words unless the user asks for more. Omit empty sections except Decisions needed (write "None this week").
- Never invent numbers, dates or names that are not in the material.
