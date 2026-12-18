# Data Combine

**An analytics workbench for VS Code where Claude Code works on your live data, not just your code.**

Notebooks, Snowflake SQL and experiments in one place. You see Claude's edits inline like in Cursor and accept or reject each change.
Claude can look into your running Jupyter kernel and your warehouse before it writes analysis code.

> Status: early, built for a daily analytics workflow (Jupyter + Snowflake + A/B tests). Windows, macOS and Linux.

## Features

### Claude Code, Cursor-style
- **Inline diffs** for every edit Claude Code makes: added lines in green, deletions marked, with **Accept / Reject** per change
  (CodeLens in files, buttons under notebook cells), per file, or all at once. Keyboard: `Alt+Y` / `Alt+N` / `Alt+J`.
- Works for **`.ipynb`** cell by cell: new, changed and deleted cells. Rejecting keeps the other cells' outputs.
- Edited files open as Claude works on them. Pending changes are shown in the status bar.

### Claude sees your data (MCP)
A local MCP server (`data-combine`) is registered for Claude Code automatically. Its tools:

| tool | what it does |
|---|---|
| `list_notebooks`, `notebook_outline` | open notebooks, cells, execution order, **stale** cells |
| `list_dataframes` | DataFrames in the kernel: shape, dtypes, nulls, uniques, ranges, head |
| `run_python` | run code in the **live kernel** and return output, errors and plots as images |
| `get_cell_output` | outputs of any cell, plots included |
| `ab_test` | SRM check, Welch CI, relative lift (delta method), CUPED |
| `sql_schema`, `sql_query` | browse Snowflake; run SQL and put the result into the kernel as a DataFrame |

Read-only tools are pre-approved. Claude Code asks before each `run_python` and `sql_query` call.
The server listens on `127.0.0.1` only, requires a per-workspace bearer token, and its `.mcp.json` entry is kept out of git.

After cells run, a snapshot of the kernel is also written to `.claude/data-context/<notebook>.kernel.md`, and
`CLAUDE.local.md` tells Claude to read it.

### Notebook hygiene
- **Stale cells**: a cell is flagged when its code changed since it ran (for example after Claude edited it), or when a
  variable it reads was recomputed later. Dependencies come from a Python AST def/use analysis. One click re-runs the stale cells in order.
- **Output diff**: when a re-run changes a cell's output, compare before and after side by side. Changed lines and changed
  table cells are highlighted, and charts are shown on both sides.
- **Checkpoints**: the whole notebook, outputs included, is saved before Claude's first edit of a session and on demand.
  Restore it from the toolbar.

### Experiments
**A/B test panel**: pick a DataFrame, the variant column, the metric and an optional pre-period covariate. The panel shows:
- the SRM χ² check, with a warning when p < 0.001;
- a Welch t-test (z-test for 0/1 metrics) with its CI;
- relative lift with a delta-method CI;
- the CUPED estimate and its variance reduction;
- interactive distributions.

Results can be copied as markdown or sent to Claude. The statistics are tested against `scipy.stats`.

### Snowflake
- A schema browser in the sidebar: databases → schemas → tables and views → columns.
- `Ctrl+Enter` in `.sql` files runs the selection or the statement under the cursor. The result goes to a kernel DataFrame
  (`sql_df`) and to a sortable, filterable result panel. Query history is kept.
- Connections come from `~/.snowflake/connections.toml` through `snowflake-connector-python` in the notebook kernel,
  so SSO (`authenticator = "externalbrowser"`) works as it does in your notebooks.

### Sharing
- **HTML report**: export a notebook without code or with collapsible code. Plotly charts stay interactive, and
  cells marked `# hide` are skipped. A ready-made prompt asks Claude to write an executive summary from the actual outputs.
- **Streamlit**: turn a notebook into an app (`apps/<name>_app.py`), or run any Streamlit file with live reload in a preview
  tab next to the code. Apps run with the notebook kernel's Python, so they use the same packages and Snowflake connection.

Everything is also reachable from the **Data** button in the status bar.

## Install

1. Download `data-combine.vsix` from [Releases](../../releases), then in VS Code open
   Extensions → `…` → **Install from VSIX…**.
2. Requirements:
   - VS Code ≥ 1.90 with the [Claude Code](https://marketplace.visualstudio.com/items?itemName=anthropic.claude-code) and Jupyter extensions;
   - Python 3 on PATH for the edit hooks, or set `claudeInlineDiff.pythonPath`.
3. Open your project and accept **Enable inline diffs** (or run *Data Combine: Install hooks in this workspace*).
   Start a new Claude Code session.
4. Optional: in a notebook, run **Data → Install packages into the kernel** (plotly, itables,
   snowflake-connector-python, streamlit), then **Insert setup cell**.

Optional clean workspace: `profile/setup.ps1` / `profile/setup.sh` create an *Analytics* VS Code profile.
`profile/settings.json` holds a Cursor-like layout with Claude chats as tabs on the right.

## How it works

- A Claude Code `PreToolUse` hook (`hooks/snapshot.py`) snapshots a file before Claude's first edit into
  `.claude/inline-diff/`. The extension diffs the file against that snapshot until you accept or reject.
- Kernel features use the Jupyter extension's kernel API. Small scripts from `python/` run inside your kernel and
  leave no variables behind.
- AST analysis and the notebook-to-Streamlit conversion run in a local Python (stdlib only).

## Development

```bash
npm ci
npm test                       # TypeScript build + Node tests
python -m pytest -q test/python  # statistics and Python tools (needs numpy, pandas, scipy)
npx vsce package
```

## Limitations
- VS Code's public API can't render deleted lines inline as real lines. Deletions are shown by a marker and on hover,
  and the full side-by-side view is one click away.
- When two Claude sessions edit the same file, they share one snapshot, so accepting or rejecting applies to both sessions' changes.
- Charts in the panels load plotly.js from a CDN.

## License
MIT
