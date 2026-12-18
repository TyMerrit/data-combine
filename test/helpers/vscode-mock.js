// Minimal stand-in for the `vscode` module: enough for the pure logic under test.
class EventEmitter { constructor() { this.l = []; this.event = f => this.l.push(f); } fire(x) { this.l.forEach(f => f(x)); } dispose() {} }
const noop = () => ({ dispose() {} });
module.exports = {
  EventEmitter,
  NotebookCellKind: { Markup: 1, Code: 2 },
  NotebookCellStatusBarAlignment: { Left: 1, Right: 2 },
  NotebookCellStatusBarItem: class { constructor(text, alignment) { this.text = text; this.alignment = alignment; } },
  StatusBarAlignment: { Left: 1, Right: 2 },
  OverviewRulerLane: { Left: 1 },
  ViewColumn: { One: 1, Beside: -2 },
  workspace: { getConfiguration: () => ({ get: (_k, d) => d }), workspaceFolders: [], notebookDocuments: [], textDocuments: [] },
  window: { createTextEditorDecorationType: noop, createStatusBarItem: () => ({ show() {}, hide() {}, dispose() {} }),
    createOutputChannel: () => ({ appendLine() {}, dispose() {} }) },
};
