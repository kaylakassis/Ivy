#!/bin/sh
# Xcode Cloud: runs once, right after the repository is cloned and before
# any xcodebuild step. Lives in ios/App/ci_scripts because Xcode Cloud
# only looks for ci_scripts next to the .xcworkspace it was pointed at.
#
# Why this exists: Xcode Cloud knows how to build an Xcode project, not a
# Capacitor one. Two things the archive needs are deliberately NOT in git
# (see ios/.gitignore) and have to be produced on the build machine:
#   - ios/App/App/public   (the web bundle, copied from dist/ by cap sync)
#   - ios/App/Pods         (native deps, installed by pod install)
# Without this script the archive fails within seconds because the
# workspace references a Pods project that does not exist.
#
# Build-time env the web bundle needs (set these in the Xcode Cloud
# workflow > Environment > Environment Variables):
#   VITE_API_BASE_URL              https://www.joinivy.ai        (required)
#   VITE_REVENUECAT_PUBLIC_KEY_IOS appl_...                   (required to
#                                  submit for sale; build only warns)
# scripts/check-ios-env.mjs enforces the first and warns on the second.
#
# WHICH STEP FAILED. Xcode Cloud's email and the check on GitHub only say
# "ci_post_clone.sh script failed (exited with code N)", and the full log
# is only in App Store Connect. So each step exits with its own code:
#   21  Node could not be downloaded (nodejs.org and Homebrew both failed)
#   22  the Node download did not match its checksum (never run it)
#   23  Node is installed but does not start
#   24  CocoaPods is missing or does not start
#   25  npm ci failed (package install)
#   26  the iOS environment check failed (VITE_API_BASE_URL not set)
#   27  the web build failed (vite build)
#   28  cap sync / pod install failed
# Any other code (134 is a crashed program) came from outside these steps.
set -e
set -x

# ── Node ─────────────────────────────────────────────────────────────
# Xcode Cloud images ship Homebrew (and CocoaPods), but not Node.
#
# Node comes from nodejs.org, not Homebrew. Homebrew's node is built
# against other Homebrew libraries (ICU, simdjson, OpenSSL and more); when
# what gets installed and what it was built against stop matching, node
# is killed the moment it starts and the script ends with code 134. That
# took every build down from 23 Dec 2026 (builds failed about 40 seconds
# in, with no change in this repository). The official build has no such
# dependencies. It is pinned to one version and checked against the
# checksums below, which are from
# https://nodejs.org/dist/v<version>/SHASUMS256.txt. To move to a newer
# Node 22: change NODE_VERSION and replace the three checksums from that
# file (package.json "engines" says which major the app expects).
NODE_VERSION=22.24.0
NODE_SHA256_DARWIN_ARM64=3c50870c74752340f1413be9b5005f1b1d71dbbe8e1a890a9425568614a75b5b
NODE_SHA256_DARWIN_X64=c31d8e8e0312aa534472f9bbc08745cc00df11ec32038a29a52c34a486478741
# Linux is here only so this step can be tried away from a Mac.
NODE_SHA256_LINUX_X64=041b90ba23e6cdf953295aa9eb437e4eba1e161eb492d52b63c1860ae428a463

fail() {
  set +x
  echo "ci_post_clone: FAILED: $1 (exit code $2)"
  exit "$2"
}

sha256_of() {
  if command -v shasum >/dev/null 2>&1; then shasum -a 256 "$1" | awk '{print $1}'
  else sha256sum "$1" | awk '{print $1}'
  fi
}

# Returns 0 with node on PATH, 1 if it could not be downloaded, 2 if the
# download is not the file the checksum describes.
install_official_node() {
  os=$(uname -s | tr '[:upper:]' '[:lower:]')
  arch=$(uname -m)
  case "$arch" in
    arm64|aarch64) arch=arm64 ;;
    x86_64|amd64) arch=x64 ;;
  esac
  case "$os-$arch" in
    darwin-arm64) want=$NODE_SHA256_DARWIN_ARM64 ;;
    darwin-x64) want=$NODE_SHA256_DARWIN_X64 ;;
    linux-x64) want=$NODE_SHA256_LINUX_X64 ;;
    *) echo "no pinned Node build for $os-$arch"; return 1 ;;
  esac
  name="node-v$NODE_VERSION-$os-$arch"
  dir=$(mktemp -d "${TMPDIR:-/tmp}/ivy-node.XXXXXX") || return 1
  curl -fsSL --retry 3 --retry-delay 2 --max-time 300 \
    -o "$dir/node.tar.gz" "https://nodejs.org/dist/v$NODE_VERSION/$name.tar.gz" || return 1
  got=$(sha256_of "$dir/node.tar.gz")
  if [ "$got" != "$want" ]; then
    echo "Node download checksum mismatch: got $got, expected $want"
    return 2
  fi
  tar -xzf "$dir/node.tar.gz" -C "$dir" || return 1
  PATH="$dir/$name/bin:$PATH"
  export PATH
  return 0
}

node_status=0
install_official_node || node_status=$?
if [ "$node_status" = 2 ]; then
  fail "the Node download did not match its checksum" 22
fi
if [ "$node_status" != 0 ]; then
  # nodejs.org could not be reached: Homebrew's node is better than no
  # build. Let Homebrew refresh itself here so node and the libraries it
  # needs come from the same moment.
  echo "nodejs.org download failed; trying Homebrew"
  brew install node@22 || fail "Node could not be downloaded" 21
  PATH="$(brew --prefix node@22)/bin:$PATH"
  export PATH
fi
node --version || fail "Node is installed but does not start" 23
npm --version || fail "npm does not start" 23

# For trying the step above on another machine without building anything.
if [ "${IVY_CI_STOP_AFTER_NODE:-}" = 1 ]; then
  set +x
  echo "ci_post_clone: Node $(node --version) ready; stopping as asked"
  exit 0
fi

# ── CocoaPods ────────────────────────────────────────────────────────
# Skip Homebrew's self-update for this one: it adds time and nothing we
# need.
if ! command -v pod >/dev/null 2>&1; then
  HOMEBREW_NO_AUTO_UPDATE=1 HOMEBREW_NO_ENV_HINTS=1 brew install cocoapods \
    || fail "CocoaPods is missing and could not be installed" 24
fi
pod --version || fail "CocoaPods does not start" 24

# ── Packages ─────────────────────────────────────────────────────────
cd "$CI_PRIMARY_REPOSITORY_PATH"
npm ci --no-audit --no-fund || fail "npm ci failed" 25

# Xcode Cloud leaves git settings on the machine from its own checkout
# that send github.com through a local proxy (localhost:8088) which is
# gone by now. Some pods (RevenueCat's PurchasesHybridCommon) are fetched
# with git clone, so pod install died with "Failed to connect to localhost
# port 8088" (build 189). Show which settings exist (names only, any
# login in a URL hidden), then run the sync without them: these pods are
# public, and everything else on this machine already downloads directly.
git config --show-origin --name-only --get-regexp '^(url\.|http\.)' 2>/dev/null \
  | sed -E 's#//[^/@[:space:]]*@#//***@#g' || true
env | grep -i '_proxy=' | sed -E 's/=.*/=(set)/' || true

without_proxy() {
  env -u http_proxy -u HTTP_PROXY -u https_proxy -u HTTPS_PROXY -u all_proxy -u ALL_PROXY \
    GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 "$@"
}

# The same three steps as `npm run ios:sync`, one at a time so a failure
# says which: env preflight -> vite build -> copy into ios/ + pod install.
without_proxy npm run ios:check || fail "the iOS environment check failed" 26
without_proxy npx vite build || fail "the web build failed" 27
without_proxy npx cap sync ios || fail "cap sync / pod install failed" 28
