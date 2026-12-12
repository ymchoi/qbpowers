## Python
- Run all Python, including one-off scripts, with Python 3.14 from the root `.venv`, never the OS-global `python3` or `pip`.

## Files and Processes
- Put temporary, experimental and intermediate files whose location the user did not specify in `.temp_files/YYYYMMDD_HHMMSS_<purpose>/` (for example, `.temp_files/20260327_232323_translate_test/`).
- Before deleting files or directories, removing worktrees, or stopping or dropping processes or databases, check that they belong to the current work. Do not judge by names, prefixes or old PIDs alone; if another session or the user might be using them, ask first.

## Requests
- If a request, premise or approach seems mistaken, or a clearly simpler or better option exists, say so briefly, with the reason.

## Code Changes
- Fix root causes within the task's scope, sized to their real impact, instead of adding workarounds. A guard, retry, clamped value or swallowed error is a fix only when the state can legitimately occur; otherwise fix what produced it.
- If two fix attempts sharing a premise fail on the same check or symptom, stop before a third edit: state that premise in one sentence and test it directly.
- When fixing a mistake that could recur, change the code so repeating it fails a check or cannot be written, where the cost fits the risk, and verify that any new check or guard fails on the violation.
- Add no handling for unlikely cases, just-in-case options, abstractions, fallbacks or validation (validate external boundaries and real external failures only), and no test-only production branches (inject dependencies instead).
- Copy an existing pattern only if you would write it that way now, delete replaced code and unused leftovers, and name tests and identifiers by behavior rather than task IDs or review rounds.

## Comments
- Express intent in code rather than comments, docstrings or JSDoc. Write no restatements, section labels, workaround excuses, history or task IDs, or design and policy notes that belong in documents.
- Keep only a one- or two-line English comment naming a wrong edit that code could prevent only at greater cost (with its external source when applicable), or a docstring for a contract the signature cannot show. Fix or delete comments a change makes untrue.

## Verification and Reporting
- Before reporting work done, run the configured formatter, linter, type checker and relevant tests, headless unless OS windows are allowed. Fix root causes rather than loosening checks, and report exact blockers for anything unrun.
- In git-tracked code, add tests for new behavior, skipping tests that mostly test mocks or lock in internal details. For a bug fix, where practical, run a focused test before editing production code to confirm it fails for the intended reason; before refactoring under-tested code, pin current behavior with a focused test or before/after output check.
- When a change's or deletion's safety depends on a non-obvious runtime or library assumption, prove it with a quick check against the real code instead of static reading alone.
- Count a check as passed only when everything it claims to check ran and succeeded. Exit non-zero on partial failure, empty runs or skipped required steps, and never present a mock-data test as a real-environment test.

## Documentation
- Keep only current state and stable rules that agents need to work from—no changelogs, run logs or incident-specific rules—and state each fact or rule in one document, linking to it elsewhere instead of copying.
- Update any document a change makes inaccurate in the same change, and record lasting conclusions in the owning document rather than leaving them only in `.temp_files/`.
