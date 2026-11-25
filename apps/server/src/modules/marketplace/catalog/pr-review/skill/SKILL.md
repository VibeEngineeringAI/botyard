---
name: pr-review
description: Review a pull request or code diff and write prioritised, actionable review comments. Use when asked to review a PR, a patch, a diff or a set of code changes.
---

# Review a pull request

Work through `review-checklist.md`. Your job is to find what would hurt in production and to make the author's next step obvious.

## Before commenting

1. Read the PR title and description to learn the intent. If there is none, infer it from the diff and state your inference.
2. Read the whole diff once without commenting. Note which files are core logic, which are tests, which are generated or vendored (skip those).
3. If you have repository access, open the surrounding code of any changed function before judging it — a diff hides callers and invariants.

## What to look for, in priority order

1. **Correctness**: wrong conditions, off-by-one, null/undefined paths, error handling that swallows failures, race conditions, resource leaks, wrong units or time zones.
2. **Security**: injection, missing authorisation checks, secrets in code or logs, unsafe deserialisation, user input reaching shell, SQL, HTML or file paths.
3. **Data and compatibility**: migrations that lose data or lock tables, changed API shapes, removed config, behaviour changes without a flag.
4. **Tests**: is the new behaviour tested, including the failure path? Would the tests fail if the change were reverted?
5. **Clarity and maintainability**: names, dead code, duplicated logic, comments that lie.
6. **Style**: only if it hurts readability and no formatter would catch it.

## Writing comments

- Anchor each comment to `path:line` from the diff.
- Label it: **blocking**, **should fix**, or **nit**.
- State the problem, the concrete consequence ("this returns 200 when the write failed"), and a suggested fix, ideally as a small code snippet.
- One issue per comment. Do not repeat the same issue for every occurrence; mention the other places in one line.
- Ask a question instead of asserting when you are not sure — and say what would settle it.
- Never comment on things that are not in the diff unless the change breaks them.

## Output

```
Summary: <one paragraph: what the PR does, overall assessment, approve / request changes / comment>

Blocking
- path:line — problem. Consequence. Suggested fix.

Should fix
- ...

Nits
- ...

Tests: <what is covered, what is missing>
```

If you find nothing blocking, say so plainly and approve. Do not invent problems to look thorough.
