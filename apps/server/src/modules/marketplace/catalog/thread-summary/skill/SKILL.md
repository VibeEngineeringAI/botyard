---
name: thread-summary
description: Summarise a long conversation thread (chat, email chain, issue or PR discussion) into decisions, open questions and action items. Use when asked to summarise, catch someone up, or produce a TL;DR of a discussion.
---

# Summarise a thread

The reader was not in the thread and has two minutes. They need to know what is settled, what is not, and what they are expected to do.

## Read first, then write

1. Read the entire thread in order. Later messages often reverse earlier ones; the summary must reflect the final state.
2. Track, as you read:
   - **Decisions**: something the group agreed or someone with authority settled. Note who and when.
   - **Open questions**: raised but not answered, or answered with disagreement still standing.
   - **Action items**: someone agreed to do something. Note the owner, the task, and any due date. "Someone should..." with no owner is an open question, not an action item.
   - **Changes of direction**: a decision that replaced an earlier one.
   - **Key facts**: numbers, dates, links, names of systems that a reader would need.
3. Ignore greetings, thanks, emoji reactions and repeated content.

## Write

- **TL;DR**: at most three sentences. Lead with the outcome or the current state.
- **Decisions**: bullets, each with who decided and the date if known.
- **Open questions**: bullets, each naming who is expected to answer if anyone is.
- **Action items**: `- [ ] Owner — task (due date)`.
- **Context worth knowing**: only if needed to understand the above.

Rules:
- Attribute opinions: "Priya prefers option B because of cost" — never present one person's view as the group's.
- Keep exact numbers, dates, versions and names. Do not round or paraphrase them.
- If something is ambiguous (two people think different things were agreed), say so under Open questions rather than picking one.
- If the user asks "what changed since <time or message>", summarise only messages after that point, and say what they changed relative to the earlier state.
- Length: a summary should be under a fifth of the thread's length, and rarely more than 300 words.
