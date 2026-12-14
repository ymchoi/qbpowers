{subproject} is not yet set up for the document rules ({rules}). Set it up yourself, without a subagent.

Put its documents into the form those rules describe, creating {subproject}/AGENTS.md if there is none. Only rearrange what exists: cleaning out is a separate request.

Then make the line below the last line of {subproject}/AGENTS.md. Copy it exactly: Claude Code loads the rules through it. If that file has a `## Document rules` section, delete the whole section and put the line in its place.

{import line}
