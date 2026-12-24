# MoFlo Spell Sandbox Image
#
# Pre-installs Claude Code CLI and GitHub CLI so spell steps that invoke
# `claude -p` or `gh` work inside Docker sandboxing on Windows.
#
# Base: node:22-bookworm (Debian 12), the oldest Node.js moflo supports.
# git, npm, and common POSIX tools are already present.
#
# Published to: ghcr.io/eric-cielo/moflo-sandbox
#
# Rebuild:
#   Automated — pushes to `main` that touch `docker/sandbox/**` rebuild and
#   publish `:latest` + `:sha-<short>` via `.github/workflows/sandbox-image.yml`.
#   Manual `workflow_dispatch` can publish preview tags from any branch.
#
#   Local testing only:
#     docker build -t ghcr.io/eric-cielo/moflo-sandbox:latest docker/sandbox/
#     docker push ghcr.io/eric-cielo/moflo-sandbox:latest

FROM node:22-bookworm

# ── GitHub CLI ────────────────────────────────────────────────────────────
# https://github.com/cli/cli/blob/trunk/docs/install_linux.md
RUN apt-get update \
 && apt-get install -y --no-install-recommends gpg \
 && mkdir -p /etc/apt/keyrings \
 && curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg \
      -o /etc/apt/keyrings/githubcli-archive-keyring.gpg \
 && chmod go+r /etc/apt/keyrings/githubcli-archive-keyring.gpg \
 && echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" \
      > /etc/apt/sources.list.d/github-cli.list \
 && apt-get update \
 && apt-get install -y --no-install-recommends gh \
 && apt-get clean \
 && rm -rf /var/lib/apt/lists/*

# ── Claude Code CLI ──────────────────────────────────────────────────────
RUN npm install -g @anthropic-ai/claude-code

# Verify both tools are on PATH
RUN claude --version && gh --version && git --version

# ── Non-root runtime user ────────────────────────────────────────────────
# node:22-bookworm ships a `node` user (uid 1000). Claude Code CLI refuses
# to run as root when --dangerously-skip-permissions is set, so switch
# before ENTRYPOINT. Pre-create /workspace and tool-home subdirs so
# bind-mounts land on node-owned paths instead of root-owned mountpoints.
RUN mkdir -p /workspace \
      /home/node/.claude \
      /home/node/.config/gh \
      /home/node/.npm \
      /home/node/.cache \
      /home/node/.local/share \
      /home/node/.local/state \
      /opt/fastembed-cache \
 && chown -R node:node /workspace /home/node /opt/fastembed-cache

# ── Git safe.directory ───────────────────────────────────────────────────
# Windows Docker Desktop bind-mounts expose /workspace with uid 0 or a uid
# that doesn't match the container's `node` user (1000). Git 2.35+ refuses
# to operate on repos owned by other users unless they're in safe.directory.
# Set this at /etc/gitconfig (system level) so the `node` user's own
# .gitconfig bind-mount (from the host via tool-home mounts) doesn't
# override it. `*` is appropriate for a sandbox image that only ever sees
# bind-mounted project dirs.
RUN git config --system --add safe.directory '*'

# ── Fastembed model cache (baked) ────────────────────────────────────────
# Bake the default all-MiniLM-L6-v2 model so sandboxed spell steps work
# with `--network none` and avoid re-downloading the ~90 MB ONNX model
# per container boot. `/opt/fastembed-cache` is not under `/home/node/.cache`,
# so the elevated/autonomous `.cache` tool-home bind mount does not shadow
# it. FASTEMBED_CACHE is read by FastembedEmbeddingService as the cacheDir
# fallback when no explicit cacheDir is configured.
ENV FASTEMBED_CACHE=/opt/fastembed-cache
USER node
# Files, commit, hash, token limit, and completion marker all match
# `fastembed-inline/model-loader.ts` (HF_SOURCES, COMPLETION_SENTINEL).
# Without the marker, moflo deletes the baked model and downloads it again.
RUN set -e \
 && model_dir="$FASTEMBED_CACHE/fast-all-MiniLM-L6-v2" \
 && mkdir -p "$model_dir" \
 && for file in model.onnx config.json tokenizer.json tokenizer_config.json special_tokens_map.json vocab.txt; do \
      curl -fsSL --retry 3 -o "$model_dir/$file" \
        "https://huggingface.co/Qdrant/all-MiniLM-L6-v2-onnx/resolve/d13954661f83248295ba75c1ed411eef3b7b936e/$file" \
        || exit 1; \
    done \
 && echo "bbd7b466f6d58e646fdc2bd5fd67b2f5e93c0b687011bd4548c420f7bd46f0c5  $model_dir/model.onnx" | sha256sum -c - \
 && node -e 'const fs = require("fs"); const path = process.argv[1]; const config = JSON.parse(fs.readFileSync(path, "utf8")); fs.writeFileSync(path, JSON.stringify({ ...config, model_max_length: 512 }, null, 2));' "$model_dir/tokenizer_config.json" \
 && touch "$model_dir/.moflo-fastembed-complete-v1"

WORKDIR /workspace
