#!/usr/bin/env python3
"""Claude Code PreToolUse hook: remember a file's content before Claude's first edit.

Writes <project>/.claude/inline-diff/<sha1>.json = {"path", "existed", "content"}.
The VS Code extension "Claude Inline Diff" diffs the file against this baseline.
If a baseline already exists (earlier unaccepted edits), it is kept as is.
Always exits 0 so it never blocks Claude.
"""
import hashlib
import json
import os
import sys


def main() -> None:
    try:
        data = json.load(sys.stdin)
    except Exception:
        return
    tool_input = data.get("tool_input") or {}
    file_path = tool_input.get("file_path") or tool_input.get("notebook_path")
    if not file_path:
        return

    cwd = data.get("cwd") or os.getcwd()
    project = os.environ.get("CLAUDE_PROJECT_DIR") or cwd
    file_path = os.path.abspath(os.path.join(cwd, file_path))

    out_dir = os.path.join(project, ".claude", "inline-diff")
    os.makedirs(out_dir, exist_ok=True)
    gitignore = os.path.join(out_dir, ".gitignore")
    if not os.path.exists(gitignore):
        with open(gitignore, "w", encoding="utf-8") as f:
            f.write("*\n")

    key = hashlib.sha1(os.path.normcase(file_path).encode("utf-8")).hexdigest()
    out = os.path.join(out_dir, key + ".json")
    if os.path.exists(out):
        return

    existed = os.path.isfile(file_path)
    content = ""
    if existed:
        try:
            with open(file_path, encoding="utf-8", newline="") as f:
                content = f.read()
        except (UnicodeDecodeError, OSError):
            return  # binary or unreadable: don't track

    tmp = out + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump({"path": file_path, "existed": existed, "content": content}, f)
    os.replace(tmp, out)


if __name__ == "__main__":
    try:
        main()
    except Exception:
        pass
    sys.exit(0)
