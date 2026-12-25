## Document rules

These rules are for the subproject whose `AGENTS.md` imports this file. Its documents are that `AGENTS.md` and the files in its `docs/`. Keep them current without being asked.

- The subproject's `AGENTS.md` is the entry: what the subproject is, the rules that always apply, and a table with a row for each topic document.
- The subproject's `docs/status.md` holds work in progress only. Replace stale entries in place: finished work and seldom-changing facts leave it. While it exists, a line near the top of the subproject's `AGENTS.md` links to it and says to read it first on entry and after a context compaction.
- Other files in the subproject's `docs/` are topic documents. Rewrite them in place, one owner document per fact; others link to it. Name and arrange them for this subproject: after renaming or removing one, tell the user which documents outside the subproject still name it, and leave those to their owners.
- Write only what would be costly not to find in the documents: without it a reader who has the code, the version history and the other documents would do the work wrong, ask the user again for something that still holds, or redo costly work such as long reasoning to find a fact or a reason. The readers are subagents, which never see the conversation, and this session once compactions have thinned what it remembers. A compaction's summary keeps most of what matters, so do not write to save the conversation. Do not write the following, unless missing it loses data or cannot be undone:
  - behaviour that the code and its tests show;
  - history, logs or a decision log: the version history keeps them;
  - a case a reader is unlikely to meet;
  - a rule made for one incident;
  - a number, a path or an identifier that is used once;
  - what another document says;
  - anything kept in case it is wanted.
- When the user takes back an instruction, reverses a decision or turns down a proposal, delete what was written for the earlier one and add nothing: no rule against it, no note that it changed. Write a prohibition only for what a reader would otherwise do, led there by the code or another document, or when the user says to remember it.
- Do not write something down because the user said it. Judge how long a decision or an instruction holds, without asking the user. Keep what is only for the task in hand out of documents. Put what ends with a unit of work in status with its end condition and delete it when the unit ends. Write in its owner document, with its reason, only what must hold beyond the work, that the code cannot hold and that a reader would do the work wrong without. When unsure, take the shorter life.
- A rule is one directive and its reason on one line, kept while the reason holds. A reason that is the user's preference says so, in the rule or in the failure that replaces it; only the user changes such a rule. That protects a standing preference, not a decision whose work has ended: delete an ended decision without asking, whoever made it.
- Before writing a rule, and when an agent breaks one, check whether the code can hold it instead, so that breaking it fails a check or cannot be written; if it can, change the code, let the failure explain why, and keep no rule for it.
- Write a guess as a guess, with the way to check it. Build no rule on a guess.
- If a document says the code does one thing and the code does another, follow the code, and fix the document in the same change. If the code breaks a rule, keep the rule and tell the user.
- Write every document in English. Keep Korean only where English would be wrong or ambiguous, not merely less familiar. Such places are rare; when unsure, write English. This rule is for documents only: talk to the user in the user's language.
- The main session writes these documents itself and does not hand that to a subagent. A subagent corrects only a line that its own change made untrue.
- The subproject's `ref/` holds material that would be impossible or costly to get again, and a document says why it is there. A design or plan that work in progress needs is a document in the subproject's `docs/`, deleted when that work ends.
