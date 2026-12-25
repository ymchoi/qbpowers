#!/bin/sh
set -eu

CDPATH='' cd -- "$(dirname -- "$0")"

# Keep stdout for the final reply. Codex sends progress and usage events to its own stdout.
exec codex exec \
	--model gpt-6.3-astra --effort medium \
	--ephemeral --ignore-user-config --ignore-rules --no-read-memories \
	--cd / --skip-git-repo-check --sandbox read-only -c 'approval_policy="never"' \
	-c "model_instructions_file=$PWD/editor.md" \
	-c project_doc_max_bytes=0 -c skills.bundled.enabled=false -c analytics.enabled=false \
	--disable apps --disable plugins --disable hooks \
	--web-search disabled --disable shell_tool --disable view_image --disable image_generation \
	--no-subagents --disable multi_agent_v2 --disable goals --disable sleep_tool \
	--json --output-last-message /dev/fd/3 - 3>&1 >/dev/null
