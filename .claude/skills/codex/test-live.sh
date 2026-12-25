#!/bin/sh
set -eu

CDPATH='' cd -- "$(dirname -- "$0")"

expected="목록은 30초마다 갱신됩니다.
파일은 \`\$HOME/news.json\`입니다."
reply=$(
	printf 'Return these two lines verbatim, including the backticks.\n\n%s\n' "$expected" | ./run.sh 2>&1
) || {
	printf '%s\n' "$reply" >&2
	exit 1
}

if [ "$reply" != "$expected" ]; then
	printf 'Unexpected reply from the live CLI:\n%s\n' "$reply" >&2
	exit 1
fi

if ./run.sh </dev/null >/dev/null 2>&1; then
	echo 'Expected empty input to fail.' >&2
	exit 1
fi
