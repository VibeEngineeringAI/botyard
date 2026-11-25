# Review checklist

Walk through each line. Skip the ones that clearly do not apply to this diff.

## Correctness
- [ ] Every new branch handles the empty, null and error cases.
- [ ] Loops and slices have correct bounds.
- [ ] Errors are propagated or handled deliberately, never silently ignored.
- [ ] Concurrent access is safe (shared state, check-then-write, retries are idempotent).
- [ ] Time, money and sizes use the right units and types.
- [ ] Resources (files, connections, timers, subscriptions) are released.

## Security
- [ ] Every new endpoint or action checks who is allowed to call it.
- [ ] User input is validated and never concatenated into shell commands, SQL, HTML or file paths.
- [ ] No secrets, tokens or personal data in code, logs, errors or test fixtures.
- [ ] New dependencies are necessary, maintained and pinned.

## Compatibility
- [ ] Public API, CLI flags, config keys and stored data formats are unchanged, or the change is called out with a migration path.
- [ ] Database migrations are reversible or the PR explains why not, and are safe on a large table.

## Tests
- [ ] The new behaviour has a test, including at least one failure path.
- [ ] Tests would fail without the change.
- [ ] Tests do not depend on time, order or network unless that is the point.

## Clarity
- [ ] Names say what things are; functions do one thing.
- [ ] Comments explain why, and still match the code.
- [ ] No leftover debug output, commented-out code or TODOs without an issue.
