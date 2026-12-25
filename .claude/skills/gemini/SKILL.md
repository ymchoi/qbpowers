---
name: gemini
description: Have Gemini rewrite your last reply so that it is easy to read.
disable-model-invocation: true
---

Have Gemini rewrite your last reply, and output its text exactly as it came back, as your whole answer.

Gemini knows nothing of this conversation and sees only what you send. So send your last reply in full, together with enough of what it rests on: the user's question, why you answered as you did, the relevant parts of the files or command output behind it, and the meaning of every term in it. Leave out conversation that has nothing to do with the reply.

```bash
"${CLAUDE_SKILL_DIR}/run.sh" <<'PROMPT'
The user did not understand the reply below. Using the related material, rewrite it in Korean that is understood on first reading. Keep the content unchanged and output only the rewritten reply.

# Related material

# Reply
PROMPT
```
