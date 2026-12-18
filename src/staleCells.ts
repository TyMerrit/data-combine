import * as vscode from 'vscode';
import * as crypto from 'crypto';
import { runLocalPython } from './localPython';

interface Analysis { hash: string; defs: string[]; uses: string[]; ok: boolean; }
interface RunInfo { t: number; hash: string; }
export interface StaleInfo { reason: 'edited' | 'upstream'; via?: number; names?: string[]; }

const h = (s: string) => crypto.createHash('sha1').update(s).digest('hex');

/**
 * A cell is stale when, since it last ran:
 *  - its own code changed (edited, e.g. by Claude), or
 *  - a cell it reads a variable from re-ran later or is itself stale.
 * Only cells that ran in this session are judged; dependencies come from Python AST (defs/uses).
 */
export class StaleCells implements vscode.NotebookCellStatusBarItemProvider {
  private runs = new Map<string, RunInfo>();        // cell uri -> last finished execution
  private analysis = new Map<string, Analysis>();   // cell uri -> AST result for its current text
  private stale = new Map<string, Map<number, StaleInfo>>();  // notebook uri -> index -> info
  private emitter = new vscode.EventEmitter<void>();
  readonly onDidChangeCellStatusBarItems = this.emitter.event;
  private timers = new Map<string, NodeJS.Timeout>();

  constructor(private ctx: vscode.ExtensionContext, private log: (m: string) => void) {}

  register() {
    const c = this.ctx.subscriptions;
    const seed = (nb: vscode.NotebookDocument) => {
      for (const cell of nb.getCells()) {
        const end = cell.executionSummary?.timing?.endTime;
        if (end && !this.runs.has(cell.document.uri.toString())) {
          this.runs.set(cell.document.uri.toString(), { t: end, hash: h(cell.document.getText()) });
        }
      }
      this.schedule(nb);
    };
    vscode.workspace.notebookDocuments.forEach(seed);
    c.push(vscode.workspace.onDidOpenNotebookDocument(seed));
    c.push(vscode.workspace.onDidChangeNotebookDocument(e => {
      for (const ch of e.cellChanges) {
        const end = ch.executionSummary?.timing?.endTime;
        if (end) { this.runs.set(ch.cell.document.uri.toString(), { t: end, hash: h(ch.cell.document.getText()) }); }
      }
      this.schedule(e.notebook);
    }));
    c.push(vscode.workspace.onDidChangeTextDocument(e => {
      if (e.document.uri.scheme !== 'vscode-notebook-cell') { return; }
      const nb = vscode.workspace.notebookDocuments.find(n => n.getCells().some(x => x.document === e.document));
      if (nb) { this.schedule(nb); }
    }));
    c.push(vscode.notebooks.registerNotebookCellStatusBarItemProvider('*', this));
    c.push(vscode.commands.registerCommand('dataCombine.runStale', () => this.runStale()));
  }

  private schedule(nb: vscode.NotebookDocument) {
    const k = nb.uri.toString();
    clearTimeout(this.timers.get(k));
    this.timers.set(k, setTimeout(() => this.recompute(nb).catch(e => this.log(`stale analysis failed: ${e?.message ?? e}`)), 400));
  }

  private async recompute(nb: vscode.NotebookDocument) {
    const code = nb.getCells().filter(c => c.kind === vscode.NotebookCellKind.Code);
    const todo = code.filter(c => this.analysis.get(c.document.uri.toString())?.hash !== h(c.document.getText()));
    if (todo.length) {
      const res: { defs: string[]; uses: string[]; ok: boolean }[] =
        JSON.parse(await runLocalPython(this.ctx.asAbsolutePath('python/analyze_cells.py'), todo.map(c => c.document.getText())));
      todo.forEach((c, i) => this.analysis.set(c.document.uri.toString(), { hash: h(c.document.getText()), ...res[i] }));
    }

    const result = new Map<number, StaleInfo>();
    // latest definer of each name among cells above, with its run time / staleness
    const definers = new Map<string, { idx: number; t: number; stale: boolean; ran: boolean }>();
    for (const cell of nb.getCells()) {
      if (cell.kind !== vscode.NotebookCellKind.Code) { continue; }
      const k = cell.document.uri.toString();
      const a = this.analysis.get(k);
      const run = this.runs.get(k);
      let info: StaleInfo | undefined;
      if (run) {
        if (run.hash !== h(cell.document.getText())) {
          info = { reason: 'edited' };
        } else if (a) {
          for (const name of a.uses) {
            const d = definers.get(name);
            if (d && d.ran && (d.stale || d.t > run.t)) {
              if (!info) { info = { reason: 'upstream', via: d.idx, names: [] }; }
              if (info.via === d.idx) { info.names!.push(name); }
            }
          }
        }
      }
      if (info) { result.set(cell.index, info); }
      if (a) {
        for (const name of a.defs) {
          definers.set(name, { idx: cell.index, t: run?.t ?? 0, stale: !!info, ran: !!run });
        }
      }
    }
    const prev = this.stale.get(nb.uri.toString());
    this.stale.set(nb.uri.toString(), result);
    if (JSON.stringify([...(prev ?? [])]) !== JSON.stringify([...result])) { this.emitter.fire(); }
  }

  staleIndices(nb: vscode.NotebookDocument): number[] {
    return [...(this.stale.get(nb.uri.toString())?.keys() ?? [])].sort((a, b) => a - b);
  }

  info(nb: vscode.NotebookDocument, idx: number): StaleInfo | undefined {
    return this.stale.get(nb.uri.toString())?.get(idx);
  }

  provideCellStatusBarItems(cell: vscode.NotebookCell): vscode.NotebookCellStatusBarItem[] {
    const info = this.info(cell.notebook, cell.index);
    if (!info) { return []; }
    const text = info.reason === 'edited'
      ? '$(warning) Stale: edited since last run'
      : `$(warning) Stale: cell ${info.via! + 1} changed ${info.names!.slice(0, 3).join(', ')}`;
    const it = new vscode.NotebookCellStatusBarItem(text, vscode.NotebookCellStatusBarAlignment.Right);
    it.tooltip = 'Click to re-run all stale cells in order';
    it.command = { title: 'Run stale cells', command: 'dataCombine.runStale' };
    return [it];
  }

  private async runStale() {
    const ed = vscode.window.activeNotebookEditor;
    if (!ed) { return; }
    const idx = this.staleIndices(ed.notebook);
    if (!idx.length) { vscode.window.setStatusBarMessage('$(check) No stale cells', 3000); return; }
    await vscode.commands.executeCommand('notebook.cell.execute', {
      ranges: idx.map(i => ({ start: i, end: i + 1 })), document: ed.notebook.uri,
    });
  }
}
