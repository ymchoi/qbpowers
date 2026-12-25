#!/bin/sh
set -eu

CDPATH='' cd -- "$(dirname -- "$0")"
exec agy --model gemini-helium-high --agent text-only --disable-slash-commands
