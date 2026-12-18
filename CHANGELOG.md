# Changelog

## 0.5.0
- Renamed to **Data Combine** (`data-combine`); repository layout, tests (Node + pytest) and CI.

## 0.4.0
- Local MCP server: Claude Code can inspect kernel dataframes, run Python in the live kernel, read cell outputs (plots as images), run A/B tests and query Snowflake.
- Stale-cell detection (AST def/use analysis) with one-click re-run.
- Snowflake schema browser, SQL runner with result panel and history.
- HTML report export; notebook → Streamlit app with live preview.

## 0.3.0
- Kernel snapshots for Claude, cell-output sending, output diffs between runs, A/B test panel (SRM, Welch, delta-method lift, CUPED), notebook checkpoints.

## 0.2.x
- Notebook (`.ipynb`) support for inline diffs; robust auto-reveal of edited files.

## 0.1.0
- Cursor-style inline diffs for Claude Code edits with per-hunk accept/reject.
