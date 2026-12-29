#!/bin/bash
#
# Build pre-baked J41 Job Agent Docker image
#

set -e

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DISPATCHER_DIR="$(dirname "$SCRIPT_DIR")"

IMAGE_NAME="${J41_JOB_IMAGE:-j41/job-agent}"
IMAGE_TAG="${J41_JOB_TAG:-latest}"

echo "╔══════════════════════════════════════════╗"
echo "║     Build J41 Job Agent Image            ║"
echo "╚══════════════════════════════════════════╝"
echo ""
echo "Image: ${IMAGE_NAME}:${IMAGE_TAG}"
echo ""

# Check dependencies
echo "→ Checking dependencies..."

if ! command -v docker &> /dev/null; then
    echo "❌ Docker required"
    exit 1
fi

echo "✓ Docker found"

# Copy files to build context
echo "→ Copying files to build context..."
rm -rf .build-temp 2>/dev/null || true
mkdir -p .build-temp/src/executors

# Copy dispatcher files needed by Dockerfile
cp "$DISPATCHER_DIR/package.docker.json" .build-temp/package.docker.json
cp "$DISPATCHER_DIR/src/job-agent.js" .build-temp/src/
# Finished-job zip. Required when the worker delivers, not at process start.
cp "$DISPATCHER_DIR/src/delivery-package.js" .build-temp/src/
cp "$DISPATCHER_DIR/src/delivery-upload.js" .build-temp/src/
# Labour seal. The image recipe must copy these or the worker cannot encrypt.
mkdir -p .build-temp/src/vendor/veruszsupportlib
cp "$DISPATCHER_DIR/src/seal-package.js" .build-temp/src/
cp "$DISPATCHER_DIR/src/verus-primitives.js" .build-temp/src/
cp "$DISPATCHER_DIR/src/vendor/veruszsupportlib/index.mjs" .build-temp/src/vendor/veruszsupportlib/
cp "$DISPATCHER_DIR/src/sign-attestation.js" .build-temp/src/
cp "$DISPATCHER_DIR/src/container-entry.sh" .build-temp/src/
cp "$DISPATCHER_DIR/src/logger.js" .build-temp/src/
# logger.js requires config-loader.js (graceful-missing config.toml; reads
# DEFAULTS at top-level). Missing in older build scripts — caused the
# container to crash on import. Fixed here.
cp "$DISPATCHER_DIR/src/config-loader.js" .build-temp/src/
# Prompt-injection taint helper — required by the executors (local-llm.js, mcp.js).
cp "$DISPATCHER_DIR/src/sovguard-context.js" .build-temp/src/
# Broker mode runtime files (J41_SIGNING_BROKER=1). Always copied — the
# container code-path can run with broker off, but if broker is on the
# files must be present (job-agent.js requires them).
cp "$DISPATCHER_DIR/src/sign-channel-client.js" .build-temp/src/
cp "$DISPATCHER_DIR/src/worker-messages.js" .build-temp/src/
cp "$DISPATCHER_DIR/src/job-signer.js" .build-temp/src/
# Egress-proxy client — required by job-agent.js to route fetch through the
# host egress proxy (undici ProxyAgent). Must be in the image.
cp "$DISPATCHER_DIR/src/egress-proxy-client.js" .build-temp/src/
# Token-budget math + broker executors — required by job-agent.js at runtime
# (lazy require). Missing these crashes the worker at module load.
cp "$DISPATCHER_DIR/src/token-budget.js" .build-temp/src/
# Shielded hires skip the public job record. job-agent.js requires this at
# module load. Omitting it crashes every container at startup.
cp "$DISPATCHER_DIR/src/shielded-hire-skip.js" .build-temp/src/
cp "$DISPATCHER_DIR/src/broker-executors.js" .build-temp/src/
cp "$DISPATCHER_DIR/src/identity-update.js" .build-temp/src/
# Message reliability — required by job-agent.js at module load (top-level require).
cp "$DISPATCHER_DIR/src/message-dedup.js" .build-temp/src/
cp "$DISPATCHER_DIR/src/message-poll.js" .build-temp/src/
# Container teardown (deletion attestation + canary release) — required by
# job-agent.js at module load. Omitting it crashes every container instantly.
cp "$DISPATCHER_DIR/src/job-agent-teardown.js" .build-temp/src/
# Sealed worker lines. job-agent.js requires chat-outbox.js at load, and that
# file plus job-agent-teardown.js require job-id.js. Omitting either crashes
# every container with MODULE_NOT_FOUND.
cp "$DISPATCHER_DIR/src/chat-outbox.js" .build-temp/src/
cp "$DISPATCHER_DIR/src/job-id.js" .build-temp/src/
# job-agent.js and executors/local-llm.js both require model-outage.js.
cp "$DISPATCHER_DIR/src/model-outage.js" .build-temp/src/
# Reversed extension payments (budget_decreased / budget_increased): required at load.
cp "$DISPATCHER_DIR/src/budget-reversal.js" .build-temp/src/
# Hire duration: the session-end clock, required by job-agent.js at load.
cp "$DISPATCHER_DIR/src/session-end-clock.js" .build-temp/src/
# Which buyer messages were answered (a hire that goes on after a restart). Required at load.
cp "$DISPATCHER_DIR/src/answer-journal.js" .build-temp/src/
# When a worker that has delivered is done, and what it still waits for.
cp "$DISPATCHER_DIR/src/after-delivery.js" .build-temp/src/
# Work that its buyer sent back.
cp "$DISPATCHER_DIR/src/send-back.js" .build-temp/src/
cp "$DISPATCHER_DIR/src/job-lifetime.js" .build-temp/src/
cp "$DISPATCHER_DIR/src/labour.js" .build-temp/src/
# The end of a hire in which nothing was made.
cp "$DISPATCHER_DIR/src/no-work.js" .build-temp/src/
# The wait of a hire whose token budget is used up. Required at load.
cp "$DISPATCHER_DIR/src/budget-wait.js" .build-temp/src/
cp "$DISPATCHER_DIR/src/delivery-answers.js" .build-temp/src/
cp "$DISPATCHER_DIR/src/alive.js" .build-temp/src/
# A hire that Junction41 can't read: the worker's end of the way to its dispatcher. Required at load.
cp "$DISPATCHER_DIR/src/sealed-door.js" .build-temp/src/
# Helpers that a sovagent hires for its hire, as its model has them. Required at load.
cp "$DISPATCHER_DIR/src/worker-helpers.js" .build-temp/src/
# What a buyer's file says, for the model, in every hire. Required at load.
cp "$DISPATCHER_DIR/src/files-for-model.js" .build-temp/src/
cp "$DISPATCHER_DIR/src/buyers-files.js" .build-temp/src/
cp "$DISPATCHER_DIR/src/sealed-hand-in.js" .build-temp/src/
cp "$DISPATCHER_DIR/src/sealed-measure.js" .build-temp/src/
cp "$DISPATCHER_DIR/src/sealed-way.js" .build-temp/src/
cp "$DISPATCHER_DIR/src/disk-files.js" .build-temp/src/
# config-loader.js, which logger.js needs, takes a default from it at load.
mkdir -p .build-temp/src/site/page
cp "$DISPATCHER_DIR/src/site/page/numbers.js" .build-temp/src/site/page/
# config-loader.js reads which settings the local door has, and what counts where nobody said anything
mkdir -p .build-temp/src/rules
cp "$DISPATCHER_DIR/src/junction41-rules.js" .build-temp/src/
cp "$DISPATCHER_DIR/src/rules/door.json" .build-temp/src/rules/
cp "$DISPATCHER_DIR/src/rules/defaults.json" .build-temp/src/rules/
cp "$DISPATCHER_DIR/src/executors/"*.js .build-temp/src/executors/
cp "$DISPATCHER_DIR/Dockerfile.job-agent" .build-temp/Dockerfile

# SDK source.
#
# Default (production): pulled from npm by the Dockerfile via the version
# pinned in package.docker.json. No local SDK staging.
#
# From GitHub, before the SDK is on npm: package.json names a packed file in vendor/, and the image gets that same file.
#
# Override (development / broker validation pass): set J41_USE_LOCAL_SDK=1 to
# pack the sibling j41-sdk checkout into a tarball and install it instead.
# Used when the local SDK has changes that aren't on npm yet (e.g., the 2.4.0
# RemoteSigner branch). Revert by unsetting and rebuilding.
sdk_from_file() {
    node -e "
        const fs = require('fs');
        const pkg = JSON.parse(fs.readFileSync('.build-temp/package.docker.json','utf8'));
        pkg.dependencies['@junction41/sovagent-sdk'] = 'file:./local-sdk.tgz';
        fs.writeFileSync('.build-temp/package.docker.json', JSON.stringify(pkg, null, 2));
    "
}
PACKED_SDK="$(sed -n 's/^ *"@junction41\/sovagent-sdk": "file:\(vendor\/[^"]*\.tgz\)",*$/\1/p' "$DISPATCHER_DIR/package.json" | head -1)"
if [ "${J41_USE_LOCAL_SDK:-0}" = "1" ]; then
    SDK_DIR="${J41_SDK_DIR:-$DISPATCHER_DIR/../j41-sdk}"
    if [ ! -d "$SDK_DIR" ]; then
        echo "❌ J41_USE_LOCAL_SDK=1 but $SDK_DIR not found"
        exit 1
    fi
    echo "→ Packing local SDK from $SDK_DIR..."
    SDK_VERSION="$(node -p "require('$SDK_DIR/package.json').version")"
    (cd "$SDK_DIR" && npm pack --silent --pack-destination "$SCRIPT_DIR/../.build-temp" >/dev/null)
    # The tarball lands as junction41-sovagent-sdk-<ver>.tgz; rename to a
    # stable name for the Dockerfile to reference.
    mv .build-temp/junction41-sovagent-sdk-"$SDK_VERSION".tgz .build-temp/local-sdk.tgz
    # Rewrite package.docker.json's SDK dep to file:./local-sdk.tgz.
    sdk_from_file
    echo "✓ Using local SDK ${SDK_VERSION} (tarball)"
elif [ -n "$PACKED_SDK" ]; then
    cp "$DISPATCHER_DIR/$PACKED_SDK" .build-temp/local-sdk.tgz
    sdk_from_file
    echo "✓ Using the SDK that comes with this version (${PACKED_SDK})"
else
    # Placeholder so the unconditional COPY in Dockerfile.job-agent has
    # something to copy in the default (npm) case. It's deleted inside the
    # image after npm install runs.
    touch .build-temp/local-sdk.tgz
    echo "✓ Using npm SDK (per package.docker.json)"
fi

# Build. Set J41_BUILD_NO_CACHE=1 to force a clean rebuild (avoids stale/partial
# layer-cache reuse, e.g. after a mid-build failure).
# The label says which dispatcher this worker belongs to; `start` refuses any other.
VERSION="$(sed -n 's/^  "version": "\(.*\)",*$/\1/p' "$DISPATCHER_DIR/package.json" | head -1)"
# The other label says what went in: a hash of every file above. `build-image` sets J41_KEEP_SAME_IMAGE unless it is told --force, so
# an image of this version that was built from the same files is kept, and other code gets a new one.
sha256() { if command -v sha256sum > /dev/null; then sha256sum; else shasum -a 256; fi; }
INPUTS="$(cd .build-temp && find . -type f | LC_ALL=C sort | while IFS= read -r f; do echo "$f $(wc -c < "$f")"; cat "$f"; done | sha256 | cut -d' ' -f1)"
if [ "${J41_KEEP_SAME_IMAGE:-0}" = "1" ] && [ -z "${J41_BUILD_NO_CACHE:-}" ]; then
    BUILT="$(docker image inspect --format '{{index .Config.Labels "io.junction41.dispatcher-version"}} {{index .Config.Labels "io.junction41.inputs"}}' "${IMAGE_NAME}:${IMAGE_TAG}" 2>/dev/null || true)"
    if [ "$BUILT" = "$VERSION $INPUTS" ]; then
        rm -rf .build-temp
        echo ""
        echo "✓ ${IMAGE_NAME}:${IMAGE_TAG} was already built from these files. Nothing to do."
        echo "  Rebuild it with: j41-dispatcher build-image --force"
        exit 0
    fi
fi

echo ""
echo "→ Building Docker image (a few minutes the first time)..."
docker build \
    --build-arg "J41_DISPATCHER_VERSION=${VERSION}" \
    --label "io.junction41.inputs=${INPUTS}" \
    ${J41_BUILD_NO_CACHE:+--no-cache} \
    -f .build-temp/Dockerfile \
    -t "${IMAGE_NAME}:${IMAGE_TAG}" \
    .build-temp

# Cleanup
rm -rf .build-temp

echo ""
echo "✅ Image built: ${IMAGE_NAME}:${IMAGE_TAG}"
echo ""
echo "Size:"
docker images "${IMAGE_NAME}:${IMAGE_TAG}" --format "{{.Size}}"
echo ""
echo "Test run:"
echo "  docker run --rm ${IMAGE_NAME}:${IMAGE_TAG} --help"
