#!/bin/sh
# A built copy of Junction41 for the rig: the committed state of J41_RIG_SOURCE at J41_RIG_COMMIT, with its node_modules.
set -eu
source=${J41_RIG_SOURCE:?say where a checkout of the server of Junction41 is}
commit=${J41_RIG_COMMIT:-HEAD}
to=${J41_RIG_BACKEND:-/dev/shm/j41-rig/j41}
at=$(git -C "$source" rev-parse "$commit")
if [ -f "$to/dist/index.js" ] && [ "$(cat "$to/.rig-commit" 2>/dev/null)" = "$at" ]; then echo "$to is $at already"; exit 0; fi
rm -rf "$to"
mkdir -p "$to"
git -C "$source" archive "$at" | tar x -C "$to"
ln -s "$source/node_modules" "$to/node_modules"
(cd "$to" && npm run --silent build)
echo "$at" > "$to/.rig-commit"
echo "$to is $at"
