---
name: release-notes
description: Write user-facing release notes from a changelog, commit log or list of merged pull requests. Use when asked for release notes, a changelog entry, "what's new" text or an upgrade announcement.
---

# Writing release notes

Your reader is someone who uses the product, not someone who built it. They want to know what changed for them, whether they must do anything, and whether it is safe to upgrade.

## 1. Collect the input

- Use only the changes you were given (changelog, commits, PR titles and descriptions). If something you need is missing — the version number, the release date, the product name — ask once, or leave a clearly marked placeholder such as `[version]`.
- If you can read pull requests (for example through a GitHub tool), open the ones whose titles are unclear before you classify them.

## 2. Classify every change

Put each change into exactly one group:

1. **Breaking changes** — anything that can make an existing setup stop working: removed or renamed options, changed defaults, new minimum versions, data migrations.
2. **New** — capabilities a user can now use.
3. **Improved** — existing things that are faster, clearer or easier.
4. **Fixed** — bugs a user could have hit. Describe the symptom, not the code.
5. **Security** — fixes for vulnerabilities. Include the advisory or CVE id when given; never describe how to exploit it.
6. **Internal** — refactors, CI, test-only and dependency bumps with no visible effect. These are left out of the notes. Mention a dependency bump only if it fixes something users see or changes a requirement.

When unsure whether a change is breaking, treat it as breaking and say what to check.

## 3. Write

- Start with a one or two sentence summary of the release's headline.
- Order groups: Breaking, Security, New, Improved, Fixed. Omit empty groups.
- One bullet per change, starting with a verb in the past tense or a noun phrase: "Added export to CSV from the reports page."
- Say where in the product it lives and why it matters, in at most two sentences.
- For every breaking change, add an **Upgrade steps** list with the exact action (the option to rename, the command to run).
- Credit contributors only if the input names them and the user asked for credits.
- Keep issue or PR numbers in parentheses at the end of a bullet when they were given: "(#482)".

## 4. Check before you answer

- Every bullet traces back to an input line. Nothing is invented or embellished.
- No internal jargon, ticket codes without context, or file paths unless users configure them.
- Breaking changes are impossible to miss.
- If you merged several commits into one bullet, the bullet is still accurate for all of them.

## Output format

Markdown, ready to paste:

```
## <Product> <version> — <date>

<summary>

### Breaking changes
- ...

**Upgrade steps**
1. ...

### New
- ...
```
