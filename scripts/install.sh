#!/usr/bin/env bash
# install.sh — one-step engram setup for macOS
# Usage: bash scripts/install.sh [--source-dir=<path>]   (default: this checkout)
# Idempotent — safe to re-run.

set -euo pipefail

# ── Parse flags ────────────────────────────────────────────────────────────────
SOURCE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
NARRATOR_MODEL="qwen3.6:35b-a3b-q4_K_M"   # src/narrate/model.ts
EMBED_MODEL="qwen3-embedding:4b"          # src/heatfind/embed.ts
for arg in "$@"; do
  case "$arg" in
    --source-dir=*) SOURCE_DIR="${arg#--source-dir=}" ;;
    *) echo "Unknown flag: $arg" >&2; exit 1 ;;
  esac
done

ENGRAM_DIR="${HOME}/.engram"
BIN_DIR="${ENGRAM_DIR}/bin"
WRAPPER="${BIN_DIR}/engram"
ENV_FILE="${ENGRAM_DIR}/.env"

# ── Banner ─────────────────────────────────────────────────────────────────────
echo ""
echo "engram installer"
echo "────────────────────────────────────────────────────────────────"
echo "This script will:"
echo "  1. Verify macOS, source dir, ollama, both models, and bun"
echo "  2. Run bun install in ${SOURCE_DIR}"
echo "  3. Write wrapper CLI to ${WRAPPER}"
echo "  4. Add ${BIN_DIR} to PATH in your shell rc files (zshrc + zprofile, or bashrc + bash_profile)"
echo "  5. Write ${ENV_FILE} (ollama defaults)"
echo "  6. Smoke-test the wrapper"
echo ""
echo "Source dir: ${SOURCE_DIR}"
echo "Press Ctrl-C within 3 seconds to abort."
sleep 3
echo ""

# ── Step 1: Pre-flight checks ──────────────────────────────────────────────────
echo "→ Checking platform..."
if [[ "$(uname)" != "Darwin" ]]; then
  echo "✗ engram install.sh only supports macOS right now (Linux: TBD)." >&2
  exit 1
fi
echo "✓ macOS confirmed"

echo "→ Checking source directory..."
if [[ ! -f "${SOURCE_DIR}/package.json" || ! -f "${SOURCE_DIR}/src/cli/index.ts" ]]; then
  echo "✗ Source dir not found or incomplete: ${SOURCE_DIR}" >&2
  echo "  Clone first (HTTPS works on fresh machines without SSH keys):" >&2
  echo "    git clone https://github.com/EthanGabis/ethans-engram.git ~/engram" >&2
  exit 1
fi
echo "✓ Source dir OK: ${SOURCE_DIR}"

echo "→ Checking ollama..."
if ! command -v ollama >/dev/null 2>&1; then
  echo "✗ ollama not found" >&2
  echo "  Install:" >&2
  echo "    brew install ollama" >&2
  echo "    (or: curl -fsSL https://ollama.com/install.sh | sh)" >&2
  echo "  Then re-run this script." >&2
  exit 1
fi
echo "✓ ollama found: $(command -v ollama)"

# Capture first: `ollama list | grep -q` fails under pipefail when grep exits early (SIGPIPE).
PULLED_MODELS="$(ollama list 2>/dev/null || true)"
for model in "${NARRATOR_MODEL}" "${EMBED_MODEL}"; do
  echo "→ Checking ${model}..."
  if [[ "${PULLED_MODELS}" != *"${model}"* ]]; then
    echo "✗ ${model} not pulled (narrator ~23GB, embeddings ~2.5GB)" >&2
    echo "  Run: ollama pull ${model}" >&2
    echo "  Then re-run this script." >&2
    exit 1
  fi
  echo "✓ ${model} is available"
done

echo "→ Checking bun..."
if ! command -v bun >/dev/null 2>&1; then
  echo "  bun not found — installing (~50MB, no prompt)..."
  curl -fsSL https://bun.sh/install | bash
  # Source bun into the current shell session so subsequent steps can use it
  export PATH="${HOME}/.bun/bin:${PATH}"
  if ! command -v bun >/dev/null 2>&1; then
    echo "✗ bun install failed — check output above" >&2
    exit 1
  fi
  echo "✓ bun installed: $(command -v bun)"
else
  echo "✓ bun found: $(command -v bun)"
fi

# ── Step 2: Install deps ───────────────────────────────────────────────────────
echo "→ Running bun install in ${SOURCE_DIR}..."
if ! (cd "${SOURCE_DIR}" && bun install --frozen-lockfile); then
  echo "✗ bun install failed (see errors above)" >&2
  exit 1
fi
echo "✓ Dependencies installed"

# ── Step 3: Write wrapper ──────────────────────────────────────────────────────
# The wrapper uses `exec` so bash REPLACES itself with Bun. This preserves
# process.ppid as the user's shell PID (not the wrapper PID), which is what
# the CLI uses to derive a stable per-shell session_id. Existing installs
# from before this version MUST re-run install.sh to pick up this wrapper.
echo "→ Creating wrapper at ${WRAPPER}..."
mkdir -p "${BIN_DIR}"
chmod 700 "${ENGRAM_DIR}"   # memory and credentials: this user only

WRAPPER_CONTENT="#!/usr/bin/env bash
ENGRAM_SRC=\"\${ENGRAM_SRC:-${SOURCE_DIR}}\"
BUN=\$(command -v bun 2>/dev/null || echo \"\$HOME/.bun/bin/bun\")
exec \"\$BUN\" \"\$ENGRAM_SRC/src/cli/index.ts\" \"\$@\""

if [[ -f "${WRAPPER}" ]]; then
  EXISTING=$(cat "${WRAPPER}")
  if [[ "${EXISTING}" == "${WRAPPER_CONTENT}" ]]; then
    echo "✓ Wrapper already up to date, skipping"
  else
    # Back up the differing wrapper before overwriting
    BACKUP="${WRAPPER}.backup-$(date +%Y%m%d%H%M%S)"
    cp "${WRAPPER}" "${BACKUP}"
    echo "  Backed up existing wrapper to ${BACKUP}"
    printf '%s\n' "${WRAPPER_CONTENT}" > "${WRAPPER}"
    chmod +x "${WRAPPER}"
    echo "✓ Wrapper updated"
  fi
else
  printf '%s\n' "${WRAPPER_CONTENT}" > "${WRAPPER}"
  chmod +x "${WRAPPER}"
  echo "✓ Wrapper created"
fi

# ── Step 4: Add to PATH ────────────────────────────────────────────────────────
# Belt-and-suspenders: a fresh MBP defaults to zsh but may have a leftover
# .bashrc from Homebrew or older tooling. Writing to one rc file isn't enough —
# zsh interactive shells read .zshrc, login shells read .zprofile, bash reads
# .bashrc on interactive non-login and .bash_profile on login. We write the
# PATH export to BOTH rc files for the user's detected shell so PATH survives
# every shell-launch mode (Terminal.app, iTerm2, tmux panes, ssh logins, etc).
echo "→ Configuring PATH..."

# Detect shell from $SHELL (macOS default is zsh as of Catalina). Fall back to
# zsh if the detection finds anything unexpected — a fresh MBP is zsh.
USER_SHELL_NAME="$(basename "${SHELL:-/bin/zsh}")"
case "${USER_SHELL_NAME}" in
  bash) RC_FILES=("${HOME}/.bashrc" "${HOME}/.bash_profile") ;;
  zsh|*) RC_FILES=("${HOME}/.zshrc" "${HOME}/.zprofile") ;;
esac

# Marker is grep-anchored: must appear on its own line so the idempotency check
# doesn't false-positive on user comments mentioning "engram" or partial paths.
PATH_MARKER="# engram CLI — added by install.sh (do not edit this line)"
PATH_LINE="export PATH=\"\$HOME/.engram/bin:\$PATH\""

for RC_FILE in "${RC_FILES[@]}"; do
  # Touch the file so the append works even if it doesn't exist yet (fresh MBP
  # often has no .zprofile until something writes to it).
  if [[ ! -e "${RC_FILE}" ]]; then
    touch "${RC_FILE}"
  fi
  if grep -qF "${PATH_MARKER}" "${RC_FILE}" 2>/dev/null; then
    echo "  ✓ PATH already in ${RC_FILE} (marker found)"
  else
    {
      echo ""
      echo "${PATH_MARKER}"
      echo "${PATH_LINE}"
    } >> "${RC_FILE}"
    echo "  ✓ Added PATH to ${RC_FILE}"
  fi
done

# ── Step 5: Write .env ─────────────────────────────────────────────────────────
echo "→ Writing ${ENV_FILE}..."
mkdir -p "${ENGRAM_DIR}"

ENV_CONTENT="OLLAMA_HOST=http://127.0.0.1:11434
# ENGRAM_MODEL=<ollama tag>   # optional: use a different narrator model"

if [[ -f "${ENV_FILE}" ]]; then
  echo "✓ ${ENV_FILE} already exists, skipping write"
else
  printf '%s\n' "${ENV_CONTENT}" > "${ENV_FILE}"
  echo "✓ ${ENV_FILE} written"
fi

# chmod 600 lives outside the create branch on purpose: we want to enforce
# secure permissions on every install run, including re-runs against an .env
# the user (or a previous installer version) left at 644.
chmod 600 "${ENV_FILE}"
echo "✓ ${ENV_FILE} permissions: 600"

# ── Step 6: Smoke test ─────────────────────────────────────────────────────────
# We invoke the wrapper by ABSOLUTE PATH on purpose: this catches the case
# where the wrapper file exists but isn't executable, has a bad shebang, or
# can't find bun. Resolving via PATH would mask those bugs because bash would
# fall through to a different `engram` on PATH.
echo "→ Smoke-testing wrapper at ${WRAPPER}..."
if "${WRAPPER}" --help >/dev/null 2>&1; then
  echo "✓ Smoke test passed (engram --help)"
elif "${WRAPPER}" version >/dev/null 2>&1; then
  echo "✓ Smoke test passed (engram version)"
elif "${WRAPPER}" >/dev/null 2>&1; then
  echo "✓ Smoke test passed (bare engram)"
else
  echo "✗ Smoke test failed — wrapper ran but exited with an error" >&2
  echo "  Try manually: ${WRAPPER} --help" >&2
  exit 1
fi

# ── Done ───────────────────────────────────────────────────────────────────────
echo ""
echo "════════════════════════════════════════════════════════════════"
echo "✓ Installation complete."
echo "════════════════════════════════════════════════════════════════"
echo ""
echo "To use engram in THIS terminal, run:"
echo "    export PATH=\"\$HOME/.engram/bin:\$PATH\""
echo ""
echo "For NEW terminals, engram is on PATH automatically (we updated"
case "${USER_SHELL_NAME}" in
  bash) echo "~/.bashrc and ~/.bash_profile)." ;;
  zsh|*) echo "~/.zshrc and ~/.zprofile)." ;;
esac
echo ""
echo "Verify:  engram --version"
echo "Next:    engram doctor"
echo ""
echo "Then run \`engram\` (no args) — it prints the onboarding protocol"
echo "your AI agent will use to wire up sources (claude, codex, git,"
echo "gmail, calendar, openclaw)."
echo ""
