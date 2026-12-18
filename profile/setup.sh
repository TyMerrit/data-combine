#!/usr/bin/env bash
# Creates the "Analytics" VS Code profile with the extensions Data Combine works with.
# Usage: ./setup.sh path/to/data-combine.vsix
set -euo pipefail
code --profile Analytics \
  --install-extension anthropic.claude-code \
  --install-extension ms-python.python \
  --install-extension ms-toolsai.jupyter \
  --install-extension ms-toolsai.datawrangler \
  --install-extension "$1"
echo "Done. Paste profile/settings.json into the profile's user settings, then: code --profile Analytics <folder>"
