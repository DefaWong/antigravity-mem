#!/bin/sh
set -eu

if [ -n "${ANTIGRAVITY_MEM_NODE:-}" ] && [ -x "$ANTIGRAVITY_MEM_NODE" ]; then
  exec "$ANTIGRAVITY_MEM_NODE" "$@"
fi

if command -v node >/dev/null 2>&1; then
  exec node "$@"
fi

for candidate in \
  /opt/homebrew/bin/node \
  /usr/local/bin/node \
  "$HOME/.volta/bin/node" \
  "$HOME/.local/share/mise/shims/node" \
  "$HOME/.asdf/shims/node" \
  "$HOME/.fnm/current/bin/node" \
  /usr/bin/node
do
  if [ -x "$candidate" ]; then
    exec "$candidate" "$@"
  fi
done

# Last resort: latest nvm version
if [ -d "$HOME/.nvm/versions/node" ]; then
  latest="$(ls -1 "$HOME/.nvm/versions/node" 2>/dev/null | sort -V | tail -n 1 || true)"
  if [ -n "$latest" ] && [ -x "$HOME/.nvm/versions/node/$latest/bin/node" ]; then
    exec "$HOME/.nvm/versions/node/$latest/bin/node" "$@"
  fi
fi

printf '{}\n'
exit 0
