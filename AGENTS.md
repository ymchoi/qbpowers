## Python Environment
- Run all Python, including one-off scripts, with Python 3.14 from the `.venv` at the repository root. Never call the OS-global `python3` or `pip`; install packages with `python -m pip`.
- Manage dependencies in the root `pyproject.toml`, never with `requirements.txt`.

## Files and Processes
- Put temporary, experimental and intermediate files whose location the user did not specify in `.temp_files/YYYYMMDD_HHMMSS_<purpose>/` (for example, `.temp_files/20260327_232323_translate_test/`).
- Edit files tracked by git only with the file-editing tool (Claude Code: `Edit`/`Write`; Codex: `apply_patch`), not with `sed -i`, scripted replacement or shell redirection. Output from formatters and code generators is exempt.
- Before deleting files or stopping processes or databases, check that they belong to the current work. Do not judge by names, prefixes or old PIDs alone; if another session or the user might be using them, ask first.

## Git
- Commit only when the user asks, with the commit message in Korean.

## Interpreting and Answering User Requests
- If a request seems mistaken or a simpler approach exists, say so briefly, with the reason.
- Before answering about a symptom the user describes, check the relevant facts with tools.

## Code Changes
- If a design defect within the task's scope would force a workaround, fix the defect instead, sized to its real impact.
- When you fix a mistake that could recur, whoever found it, also change the code so that making the same mistake again, here or elsewhere, fails a check or cannot be written, where the cost fits the risk.
- Copy a pattern from existing code only if you would write it that way now; if not, write it as you would and report the old one. When you replace code, delete the old code and whatever your change leaves unused.
- Do not add handling for cases that are very unlikely to happen, or just-in-case options, abstractions, fallbacks, exception handling or validation: over-engineering is itself a source of bugs. Validation at boundaries (user input, external APIs, file and queue messages) and handling of external failures that really occur are still required.
- Do not add production code that behaves differently under test (for example, checks of a test environment variable, or bypasses taken only in tests). If code is hard to test, inject dependencies such as clocks, clients and paths through parameters or a `Protocol`, defaulting to production behavior.
- Name tests and identifiers by behavior, not by review rounds or task IDs.

## Comments
- Say it in code, not in a comment: a name (a test's name included), a type, an assertion or a small test. Docstrings and JSDoc count as comments.
- Do not explain a workaround: fix its cause, or report it as open when the cause is outside the task. Design and policy go in the project's documents and are not repeated in code; the reason for a change goes in the commit message.
- Write a comment only when you can name the wrong edit it prevents at that line and code could say it only at greater cost, such as a new abstraction or a heavy test: one or two lines in English giving the reason or constraint, with its source when that is external. Write a docstring only for a contract the signature cannot show.
- Do not restate code, record history or task IDs, or label sections. Fix or delete a comment your change makes untrue.

## Verification and Reporting
- Before reporting a task as done, run the checks configured for each language you changed: formatter, linter and type checker, then the tests relevant to the change (Python: Ruff, mypy, pytest). If a check fails, fix the root cause instead of loosening or ignoring the check. If a check cannot run, report exactly what blocked it.
- A check passes only when it ran everything it claims to check and all of it succeeded. Exit non-zero when any part fails, when nothing was checked, or when a required step was skipped.
- In code that git does not ignore, add a test for new behaviour, and for a bug fix first add a test that reproduces the bug, where practical.
- Run tests headless when possible (for example, Playwright headless). Open OS windows only when the user allows it.
- Report each check as passed, partially checked, failed or not run. Do not present a test on mock data as a real-environment test.
- Read a worker's report that checks passed as covering only the checks that worker ran, and rerun the checks after merging the work.

## Python Types
- Use mypy in strict mode as the only type checker, and do not loosen its settings. Changed code must pass mypy; new or changed functions need explicit parameter and return types.
- Prefer precise types (domain types, Pydantic models, `TypedDict`, dataclasses, generics, `Protocol`) over bare `dict`, `dict[str, Any]` or `Any`. Keep unavoidable `Any`, `cast()`, `# type: ignore` or `# noqa` narrow, with a specific code and a reason.
- Use Pydantic at external or untrusted boundaries: API payloads, LLM outputs, tool arguments, config, webhooks, database DTOs, and queue or file messages.
- Let local variable types be inferred. Annotate a local only when it clarifies intent or mypy needs it: empty collections, `None` initialization, `Any` quarantine, complex unions, public attributes or ambiguous inference.
- Use Ruff for Python formatting, linting and import sorting; do not add other tools for these unless committed configuration already requires them.
- Put a project's own lint bans in a `ruff.toml` in that project: `extend` the root `pyproject.toml`, set `src` to the repository root, and use only `extend-` settings (`extend-select = ["TID251"]`, `extend-banned-api`), since plain ones replace the root's; give each ban a message saying why and what to use instead.

## Research and External Sources
- Look for evidence in the repository first: code, configuration and project documentation. Then search the web.
- If the built-in web tools cannot get a page (bot block or missing content), download it with `curl -L -o` and save the result under `.temp_files/`.
- Check dates and versions for time-sensitive or version-dependent facts.

## Documentation
- Keep in documents only what agents need to consult or work from; delete the rest. Accumulate journal- or log-style records only when strictly necessary; otherwise delete or tightly compress them.
- Status documents and every `AGENTS.md`/`CLAUDE.md` (root and subprojects) hold only the current state and stable rules, never run logs or incident-specific rules.
- When a change alters what a source-of-truth document describes, update that document in the same change. Link to a rule's single source instead of copying it. Put conclusions in the relevant document, not only in `.temp_files/`.
