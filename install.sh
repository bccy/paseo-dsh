#!/usr/bin/env bash
#
# Install the DSH <-> Paseo bridge on this machine.
#
# What it does:
#   1. creates (or leaves alone) the DSH profile the plugin will drive
#   2. links this checkout's bridge bundle into the shared module anchor beside
#      the profiles (`$DSH_HOME/profiles/node_modules/dsh-paseo-bridge`) — a
#      convenience for the window before the plugin loads: the plugin replaces
#      it from its embedded copy on every load. It must not go inside the
#      profile's own `node_modules`: pnpm owns that directory and moves anything
#      it did not install into `.ignored/` on every `dsh plugin` command, and a
#      copy left there would also shadow the anchor DSH resolves.
#   3. installs the Paseo provider plugin
#   4. enables plugins in Paseo's config and registers the plugin
#
# The profile the plugin actually boots is `$DSH_PASEO_PROFILE` (default
# `paseo`), because the daemon resolves it from its own environment. An explicit
# `--profile NAME` therefore has to agree with that variable; this script
# refuses to install into a profile the daemon would never start.
#
# It never overwrites an existing model configuration: an existing
# `cordis.patch.yml` is left exactly as it is, and every config file it does
# touch is backed up first. Re-running it is safe.
#
# Usage:
#   ./install.sh [--profile NAME] [--repo PATH] [--check] [--yes]
#
#   --profile NAME   DSH profile to create. Must equal $DSH_PASEO_PROFILE
#                    (default: $DSH_PASEO_PROFILE, else paseo)
#   --repo PATH      checkout to link from (default: this script's directory)
#   --check          verify prerequisites and report, change nothing
#   --yes, -y        skip the confirmation prompt (the security notice is still
#                    printed, so an AI agent can relay it and get consent first)
#
set -euo pipefail

PROFILE="${DSH_PASEO_PROFILE:-paseo}"
PROFILE_FROM_ARG=0
REPO=""
CHECK_ONLY=0
ASSUME_YES=0

while [ $# -gt 0 ]; do
  case "$1" in
    --profile) PROFILE="${2:?--profile needs a value}"; PROFILE_FROM_ARG=1; shift 2 ;;
    --repo)    REPO="${2:?--repo needs a value}"; shift 2 ;;
    --check)   CHECK_ONLY=1; shift ;;
    --yes|-y)  ASSUME_YES=1; shift ;;
    -h|--help) sed -n '2,/^set -euo pipefail$/p' "$0" | sed '$d' | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done

if [ -z "$REPO" ]; then
  REPO="$(dirname "${BASH_SOURCE[0]}")"
fi
REPO="$(CDPATH= cd -P -- "$REPO" && pwd -P)" || exit 1

DSH_HOME="${DSH_HOME:-$HOME/.dsh}"
PASEO_HOME="${PASEO_HOME:-$HOME/.paseo}"
PROFILE_DIR="$DSH_HOME/profiles/$PROFILE"
# The bridge lives beside the profiles, not inside the profile: the profile's
# `node_modules` belongs to pnpm (see the header).
SHARED_MODULES_DIR="$DSH_HOME/profiles/node_modules"
BRIDGE_LINK="$SHARED_MODULES_DIR/dsh-paseo-bridge"

say()  { printf '  %s\n' "$*"; }
head() { printf '\n== %s\n' "$*"; }
die()  { printf '\nerror: %b\n' "$*" >&2; exit 1; }

# Paseo ships its own CLI inside the app bundle, and a `paseo` on PATH is often a
# stale npm install. Prefer the bundled one.
find_paseo() {
  if [ -x /Applications/Paseo.app/Contents/Resources/bin/paseo ]; then
    echo /Applications/Paseo.app/Contents/Resources/bin/paseo
  elif command -v paseo >/dev/null 2>&1; then
    command -v paseo
  fi
}

head "checking prerequisites"
command -v dsh >/dev/null 2>&1 || die "the 'dsh' command was not found on PATH"
say "dsh         $(command -v dsh)"
command -v node >/dev/null 2>&1 || die "node was not found on PATH"
say "node        $(node --version)"
PASEO_BIN="$(find_paseo || true)"
[ -n "$PASEO_BIN" ] || die "the Paseo CLI was not found (looked in the app bundle and on PATH)"
say "paseo       $PASEO_BIN"
[ -d "$REPO/dsh-bridge" ] || die "$REPO/dsh-bridge is missing; pass --repo with the checkout path"
[ -d "$REPO/paseo-plugin" ] || die "$REPO/paseo-plugin is missing; pass --repo with the checkout path"
if [ ! -f "$PROFILE_DIR/cordis.patch.yml" ]; then
  [ -f "$REPO/templates/cordis.patch.yml" ] && [ -r "$REPO/templates/cordis.patch.yml" ] || die "missing or unreadable route template in $REPO"
fi
say "checkout    $REPO"

# The plugin spawns `dsh --profile $DSH_PASEO_PROFILE` (default paseo), resolved
# from the daemon's own environment. A profile this script creates but the
# daemon never starts would be silently useless, so refuse the split brain here
# instead of printing "done".
ENV_PROFILE="${DSH_PASEO_PROFILE:-}"
DAEMON_PROFILE="${ENV_PROFILE:-paseo}"
if [ "$PROFILE" != "$DAEMON_PROFILE" ]; then
  die "--profile $PROFILE cannot take effect: the plugin boots \`dsh --profile $DAEMON_PROFILE\` (DSH_PASEO_PROFILE ${ENV_PROFILE:+is set to $ENV_PROFILE}${ENV_PROFILE:-is unset}).
       Re-run with the same value in this shell, then persist it for the daemon:
         DSH_PASEO_PROFILE=$PROFILE ./install.sh --profile $PROFILE
         # paseo.service: Environment=DSH_PASEO_PROFILE=$PROFILE"
fi
if [ -n "$ENV_PROFILE" ]; then
  say "profile     $PROFILE (from DSH_PASEO_PROFILE)"
else
  say "profile     $PROFILE (default; set DSH_PASEO_PROFILE to use another)"
fi

if [ "$CHECK_ONLY" -eq 1 ]; then
  printf '\nall prerequisites present (--check: nothing was changed)\n'
  printf 'a real install would link the checkout bridge at %s\n' "$BRIDGE_LINK"
  printf 'a real install would write the model route to %s\n' "$PROFILE_DIR/cordis.patch.yml"
  exit 0
fi

cat <<'WARNING'

  ┌──────────────────────────────────────────────────────────────────────┐
  │  Plugins are trusted, unsandboxed code. Backend plugin code can      │
  │  access this machine, including files, processes, credentials, and   │
  │  network services. Only continue if you trust this checkout.         │
  └──────────────────────────────────────────────────────────────────────┘

WARNING
if [ "$ASSUME_YES" -eq 1 ]; then
  # An agent passed --yes, which means it should have shown the notice above
  # and obtained consent before invoking this script.
  printf 'Continuing (--yes).\n'
else
  printf 'Continue? [y/N] '
  read -r reply
  case "$reply" in
    y|Y|yes|YES) ;;
    *) echo "aborted"; exit 1 ;;
  esac
fi

head "creating the DSH profile at $PROFILE_DIR"
mkdir -p "$PROFILE_DIR"
if [ -f "$PROFILE_DIR/package.json" ]; then
  say "package.json exists, leaving it alone"
else
  cat > "$PROFILE_DIR/package.json" <<EOF
{
  "name": "dsh-profile-$PROFILE",
  "private": true,
  "dsh": {
    "profile": {
      "bundles": [
        "@deepseek-ai/dsh-base",
        "dsh-paseo-bridge"
      ]
    }
  }
}
EOF
  say "wrote package.json"
fi

if [ -f "$PROFILE_DIR/cordis.yml" ]; then
  say "cordis.yml exists, leaving it alone"
else
  cat > "$PROFILE_DIR/cordis.yml" <<'EOF'
# dsh profile root — an empty entry list. The tree is composed as patches:
# each bundle in package.json's dsh.profile.bundles, then cordis.patch.yml, then any
# --patch overlays. Edit cordis.patch.yml, not this file.
[]
EOF
  say "wrote cordis.yml"
fi

if [ -f "$PROFILE_DIR/pnpm-workspace.yaml" ]; then
  say "pnpm-workspace.yaml exists, leaving it alone"
else
  cat > "$PROFILE_DIR/pnpm-workspace.yaml" <<'EOF'
packages:
  - .

nodeLinker: hoisted
autoInstallPeers: false
EOF
  say "wrote pnpm-workspace.yaml"
fi

mkdir -p "$SHARED_MODULES_DIR"
# `ln -sfn <checkout> <existing real directory>` would create a nested link
# INSIDE that directory instead of replacing it (and the old script printed
# "linked" anyway). Replace our own symlink; never touch a directory the plugin
# provisioned; fail loudly if the link did not end up where we said it would.
if [ -L "$BRIDGE_LINK" ]; then
  rm -f "$BRIDGE_LINK"
fi
if [ -e "$BRIDGE_LINK" ]; then
  say "profiles/node_modules/dsh-paseo-bridge is a real directory (plugin-provisioned); leaving it alone"
else
  ln -s "$REPO/dsh-bridge" "$BRIDGE_LINK"
  if [ ! -L "$BRIDGE_LINK" ] || [ ! -d "$BRIDGE_LINK" ] || [ "$(readlink "$BRIDGE_LINK")" != "$REPO/dsh-bridge" ]; then
    die "could not link $BRIDGE_LINK -> $REPO/dsh-bridge"
  fi
  say "linked profiles/node_modules/dsh-paseo-bridge -> $REPO/dsh-bridge (transient: the plugin replaces it from its embedded copy on load)"
fi

# The model route is the one part that differs per person, so an existing file
# is never touched. A fresh one gets a template with nothing configured.
if [ -f "$PROFILE_DIR/cordis.patch.yml" ]; then
  say "cordis.patch.yml exists, leaving your model configuration alone"
else
  cp "$REPO/templates/cordis.patch.yml" "$PROFILE_DIR/cordis.patch.yml"
  say "wrote a cordis.patch.yml template — YOU MUST fill in your provider"
fi

head "installing the Paseo plugin"
"$PASEO_BIN" plugin install "$REPO/paseo-plugin" || die "plugin install failed (is the daemon running, and did it ask for a password?)"

head "updating $PASEO_HOME/config.json"
CONFIG="$PASEO_HOME/config.json"
[ -f "$CONFIG" ] || die "$CONFIG not found; start Paseo once so it writes a config, then re-run"
BACKUP="$CONFIG.bak-dsh-$(date +%Y%m%d%H%M%S)"
cp "$CONFIG" "$BACKUP"
say "backed up to $(basename "$BACKUP")"

node - "$CONFIG" "$REPO/paseo-plugin" <<'EOF'
const fs = require('fs');
const [configPath, pluginPath] = process.argv.slice(2);
const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
config.pluginsEnabled = true;
config.plugins ??= {};
config.plugins['dsh-paseo'] = { source: 'directory', path: pluginPath };
fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`);
console.log('  pluginsEnabled = true');
console.log('  plugins["dsh-paseo"] registered');
EOF

head "done"
cat <<EOF
  Next steps:

    1. Make the Paseo daemon use this profile. The plugin boots the profile
       named by DSH_PASEO_PROFILE (default paseo) from the daemon's own
       environment, so the daemon must carry:
         Environment=DSH_PASEO_PROFILE=$PROFILE
       in paseo.service (then \`systemctl --user daemon-reload\`), or the
       equivalent for however you launch the daemon.

    2. Fill in your model route in:
         $PROFILE_DIR/cordis.patch.yml

       It only has a starter skeleton; templates/cordis.patch.yml in this
       checkout is a worked example with the common pitfalls annotated.

       Not sure what your endpoint supports? Probe it first:
         node "$REPO/tools/probe-provider.mjs" \\
           --base-url <your endpoint>/v1 \\
           --api-key-env <YOUR_KEY_ENV_VAR> \\
           --model <your-model-id>

    3. Self-check the install. This is a checkout, so use its own CLI — \`npx\`
       would download the published package instead — with the same profile the
       daemon will use:
         DSH_PASEO_PROFILE=$PROFILE node "$REPO/paseo-plugin/bin/paseo-dsh.mjs" doctor

    4. Restart the Paseo daemon so it loads the plugin and the new config.

    5. In Paseo, pick the "DeepSeek Harness" provider.

  Note: the profile's bridge is provisioned by the plugin from the copy embedded
  in paseo-plugin/server/bridge-assets.ts, not from this checkout; the link this
  script makes at profiles/node_modules/dsh-paseo-bridge only covers the window
  before the plugin loads. After editing
  dsh-bridge/, regenerate it (and commit the result):
    node "$REPO/paseo-plugin/scripts/generate-bridge-assets.mjs"

  See docs/ADOPTION.md for the full walkthrough and the pitfalls to avoid.
EOF
