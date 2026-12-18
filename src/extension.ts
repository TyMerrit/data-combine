import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import * as cp from 'child_process';
import { diffLines, diffArrays, Change } from 'diff';
import { Kernel } from './kernel';
import { DataContext } from './dataContext';
import { OutputDiff } from './outputDiff';
import { AbPanel } from './abPanel';
import { Checkpoints } from './checkpoints';
import { StaleCells } from './staleCells';
import { Snowflake } from './snowflake';
import { McpServer } from './mcpServer';
import { Report } from './report';
import { Streamlit } from './streamlit';

// ======================= model =======================

interface Baseline {
  path: string;      // absolute path of the edited file
  existed: boolean;  // did the file exist before Claude touched it
  content: string;   // content before Claude's first (not yet accepted) edit
  file: string;      // path of the baseline json
}

/** Line-level hunk inside a text (file or notebook cell). */
interface Hunk {
  firstPart: number;
  lastPart: number;
  curStart: number;  // 0-based line in the current text
  curCount: number;  // number of added lines in the current text
  removed: string;
  added: string;
}

interface FileState {
  baseline: Baseline;
  current: string;
  parts: Change[];
  hunks: Hunk[];
}

type CellKind = 'code' | 'markdown';
interface NbCell { kind: CellKind; source: string; }

/** Cell-level hunk inside a notebook. */
interface CellHunk {
  key: string;
  type: 'added' | 'removed' | 'modified';
  baseIdx: number;     // modified/removed: index in baseline; added: insertion index in baseline
  curIdx: number;      // modified/added: index in current; removed: insertion index in current
  base?: NbCell;
  cur?: NbCell;
  lineHunks: Hunk[];   // modified only
}

interface NbState {
  baseline: Baseline;
  baseNb: any;         // parsed baseline notebook json
  baseCells: NbCell[];
  curCells: NbCell[];
  hunks: CellHunk[];
}

const BASE_REL = path.join('.claude', 'inline-diff');
const BASELINE_SCHEME = 'claude-baseline';
const CELL_SCHEME = 'vscode-notebook-cell';

const norm = (p: string) => (process.platform === 'win32' ? path.normalize(p).toLowerCase() : path.normalize(p));
const isNotebookPath = (p: string) => p.toLowerCase().endsWith('.ipynb');

function lineCount(s: string): number {
  if (!s) { return 0; }
  const n = s.split('\n').length - 1;
  return s.endsWith('\n') ? n : n + 1;
}

function computeHunks(parts: Change[]): Hunk[] {
  const hunks: Hunk[] = [];
  let line = 0;
  let i = 0;
  while (i < parts.length) {
    const p = parts[i];
    if (!p.added && !p.removed) { line += p.count ?? lineCount(p.value); i++; continue; }
    const start = line;
    const first = i;
    let removed = '';
    let added = '';
    while (i < parts.length && (parts[i].added || parts[i].removed)) {
      if (parts[i].removed) { removed += parts[i].value; }
      else { added += parts[i].value; line += parts[i].count ?? lineCount(parts[i].value); }
      i++;
    }
    hunks.push({ firstPart: first, lastPart: i - 1, curStart: start, curCount: line - start, removed, added });
  }
  return hunks;
}

/** Rebuild a text from diff parts, choosing for every hunk which side to keep. */
function rebuild(st: { parts: Change[]; hunks: Hunk[] }, pick: (h: Hunk) => string): string {
  const byFirst = new Map(st.hunks.map(h => [h.firstPart, h] as const));
  let out = '';
  let i = 0;
  while (i < st.parts.length) {
    const h = byFirst.get(i);
    if (h) { out += pick(h); i = h.lastPart + 1; }
    else { out += st.parts[i].value; i++; }
  }
  return out;
}

// ---------- notebook helpers ----------

function srcOf(s: unknown): string {
  return Array.isArray(s) ? s.join('') : typeof s === 'string' ? s : '';
}

function cellsFromJson(nb: any): NbCell[] {
  const cells: any[] = Array.isArray(nb?.cells) ? nb.cells : [];
  return cells.map(c => ({ kind: c.cell_type === 'markdown' ? 'markdown' : 'code', source: srcOf(c.source) }));
}

function emptyNotebook(): any {
  return { cells: [], metadata: {}, nbformat: 4, nbformat_minor: 5 };
}

function jsonCell(c: NbCell): any {
  return c.kind === 'markdown'
    ? { cell_type: 'markdown', metadata: {}, source: c.source }
    : { cell_type: 'code', execution_count: null, metadata: {}, outputs: [], source: c.source };
}

/** Align baseline and current cells; pair removed/added cells of the same kind as "modified". */
function computeCellHunks(base: NbCell[], cur: NbCell[]): CellHunk[] {
  const parts = diffArrays(base, cur, { comparator: (a: NbCell, b: NbCell) => a.kind === b.kind && a.source === b.source });
  const res: CellHunk[] = [];
  let bi = 0;
  let ci = 0;
  let i = 0;
  while (i < parts.length) {
    const p = parts[i];
    if (!p.added && !p.removed) { bi += p.value.length; ci += p.value.length; i++; continue; }
    const R: number[] = [];
    const A: number[] = [];
    let b = bi;
    let c = ci;
    while (i < parts.length && (parts[i].added || parts[i].removed)) {
      for (let k = 0; k < parts[i].value.length; k++) {
        if (parts[i].removed) { R.push(b++); } else { A.push(c++); }
      }
      i++;
    }
    const pairs = Math.min(R.length, A.length);
    let insBase = bi;   // baseline insertion point for added cells
    let insCur = ci;    // current insertion point for removed cells
    for (let k = 0; k < Math.max(R.length, A.length); k++) {
      const r = k < R.length ? R[k] : undefined;
      const a = k < A.length ? A[k] : undefined;
      if (k < pairs && base[r!].kind === cur[a!].kind) {
        const lp = diffLines(base[r!].source, cur[a!].source);
        res.push({ key: `m:${r}:${a}`, type: 'modified', baseIdx: r!, curIdx: a!, base: base[r!], cur: cur[a!],
          lineHunks: computeHunks(lp) });
        insBase = r! + 1; insCur = a! + 1;
        continue;
      }
      if (r !== undefined) {
        res.push({ key: `r:${r}`, type: 'removed', baseIdx: r, curIdx: insCur, base: base[r], lineHunks: [] });
        insBase = r + 1;
      }
      if (a !== undefined) {
        res.push({ key: `a:${a}`, type: 'added', baseIdx: insBase, curIdx: a, cur: cur[a], lineHunks: [] });
        insCur = a + 1;
      }
    }
    bi = b;
    ci = c;
  }
  return res;
}

// ======================= manager =======================

class InlineDiff implements vscode.CodeLensProvider, vscode.TextDocumentContentProvider, vscode.NotebookCellStatusBarItemProvider {
  private states = new Map<string, FileState>();       // text files, key: norm(path)
  private nbStates = new Map<string, NbState>();       // notebooks, key: norm(path)
  private revealed = new Set<string>();
  private seenBaselines = new Set<string>();
  onNewNotebookBaseline?: (b: Baseline) => void;
  private timer: NodeJS.Timeout | undefined;
  private lensEmitter = new vscode.EventEmitter<void>();
  readonly onDidChangeCodeLenses = this.lensEmitter.event;
  private cellEmitter = new vscode.EventEmitter<void>();
  readonly onDidChangeCellStatusBarItems = this.cellEmitter.event;
  private docEmitter = new vscode.EventEmitter<vscode.Uri>();
  readonly onDidChange = this.docEmitter.event;

  private addedDeco = vscode.window.createTextEditorDecorationType({
    isWholeLine: true,
    backgroundColor: 'rgba(46, 160, 67, 0.16)',
    overviewRulerColor: 'rgba(46, 160, 67, 0.8)',
    overviewRulerLane: vscode.OverviewRulerLane.Left,
    borderColor: 'rgba(46, 160, 67, 0.9)',
    borderStyle: 'solid',
    borderWidth: '0 0 0 3px',
  });
  private removedDeco = vscode.window.createTextEditorDecorationType({
    isWholeLine: true,
    borderColor: 'rgba(248, 81, 73, 0.9)',
    borderStyle: 'solid',
    borderWidth: '2px 0 0 0',
    overviewRulerColor: 'rgba(248, 81, 73, 0.8)',
    overviewRulerLane: vscode.OverviewRulerLane.Left,
  });
  private removedBelowDeco = vscode.window.createTextEditorDecorationType({
    isWholeLine: true,
    borderColor: 'rgba(248, 81, 73, 0.9)',
    borderStyle: 'solid',
    borderWidth: '0 0 2px 0',
  });
  private status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
  private out = vscode.window.createOutputChannel('Claude Inline Diff');
  private pollSig = '';
  log(msg: string) { this.out.appendLine(`${new Date().toISOString().slice(11, 19)} ${msg}`); }

  /** File watchers can miss events in dot-folders or excluded paths, so also poll the (tiny) baseline dirs. */
  private poll() {
    let sig = '';
    for (const dir of this.baseDirs()) {
      try {
        for (const n of fs.readdirSync(dir)) {
          if (n.endsWith('.json')) { sig += `${n}:${fs.statSync(path.join(dir, n)).mtimeMs};`; }
        }
      } catch { /* no dir yet */ }
    }
    // tracked files changing on disk while not open in an editor
    for (const st of [...this.states.values(), ...this.nbStates.values()]) {
      try { sig += `${fs.statSync(st.baseline.path).mtimeMs};`; } catch { sig += 'x;'; }
    }
    if (sig !== this.pollSig) { this.pollSig = sig; this.schedule(); }
  }

  constructor(private ctx: vscode.ExtensionContext) {
    this.status.command = 'claudeInlineDiff.menu';
  }

  dispose() {
    this.out.dispose(); this.status.dispose(); this.addedDeco.dispose(); this.removedDeco.dispose(); this.removedBelowDeco.dispose();
  }

  // ----- baselines on disk -----

  private baseDirs(): string[] {
    return (vscode.workspace.workspaceFolders ?? []).map(f => path.join(f.uri.fsPath, BASE_REL));
  }

  private loadBaselines(): Baseline[] {
    const res: Baseline[] = [];
    for (const dir of this.baseDirs()) {
      let names: string[] = [];
      try { names = fs.readdirSync(dir); } catch { continue; }
      for (const n of names) {
        if (!n.endsWith('.json')) { continue; }
        const file = path.join(dir, n);
        try {
          const b = JSON.parse(fs.readFileSync(file, 'utf8'));
          if (typeof b.path === 'string' && typeof b.content === 'string') {
            res.push({ path: b.path, existed: !!b.existed, content: b.content, file });
          }
        } catch { /* half-written file, next refresh will catch it */ }
      }
    }
    return res;
  }

  private writeBaseline(b: Baseline, content: string) {
    fs.writeFileSync(b.file, JSON.stringify({ path: b.path, existed: b.existed, content }));
  }

  private dropBaseline(b: Baseline) {
    try { fs.unlinkSync(b.file); } catch { /* already gone */ }
    this.states.delete(norm(b.path));
    this.nbStates.delete(norm(b.path));
    this.revealed.delete(norm(b.path));
    this.seenBaselines.delete(b.file);
  }

  /** Drop the pending-diff baseline of a file (e.g. after restoring a checkpoint). */
  forget(p: string) {
    for (const b of this.loadBaselines()) { if (norm(b.path) === norm(p)) { this.dropBaseline(b); } }
    this.refresh();
  }

  private openDoc(p: string): vscode.TextDocument | undefined {
    const k = norm(p);
    return vscode.workspace.textDocuments.find(d => d.uri.scheme === 'file' && norm(d.uri.fsPath) === k);
  }

  private openNotebook(p: string): vscode.NotebookDocument | undefined {
    const k = norm(p);
    return vscode.workspace.notebookDocuments.find(d => d.uri.scheme === 'file' && norm(d.uri.fsPath) === k);
  }

  private readCurrent(p: string): string | undefined {
    const d = this.openDoc(p);
    if (d) { return d.getText(); }
    try { return fs.readFileSync(p, 'utf8'); } catch { return undefined; }
  }

  /** Current notebook cells: from the open notebook if any, else from disk. undefined = missing/unparsable. */
  private readCurrentCells(p: string): NbCell[] | undefined {
    const nb = this.openNotebook(p);
    if (nb) {
      return nb.getCells().map(c => ({
        kind: c.kind === vscode.NotebookCellKind.Markup ? 'markdown' : 'code',
        source: c.document.getText(),
      }));
    }
    try { return cellsFromJson(JSON.parse(fs.readFileSync(p, 'utf8'))); } catch { return undefined; }
  }

  // ----- refresh -----

  schedule() {
    if (this.timer) { clearTimeout(this.timer); }
    this.timer = setTimeout(() => this.refresh(), 120);
  }

  refresh() {
    const next = new Map<string, FileState>();
    const nextNb = new Map<string, NbState>();
    for (const b of this.loadBaselines()) {
      if (isNotebookPath(b.path)) {
        if (!this.seenBaselines.has(b.file)) {
          this.seenBaselines.add(b.file);
          if (b.existed && b.content) { try { this.onNewNotebookBaseline?.(b); } catch (e) { this.log(`checkpoint failed: ${e}`); } }
        }
        let baseNb: any;
        try { baseNb = b.content ? JSON.parse(b.content) : emptyNotebook(); } catch { continue; }
        const cur = this.readCurrentCells(b.path);
        if (cur === undefined && !b.existed) { continue; }   // new notebook not written yet
        const baseCells = cellsFromJson(baseNb);
        const curCells = cur ?? [];
        const hunks = computeCellHunks(baseCells, curCells);
        if (hunks.length === 0) { continue; }
        nextNb.set(norm(b.path), { baseline: b, baseNb, baseCells, curCells, hunks });
        continue;
      }
      const cur = this.readCurrent(b.path);
      if (cur === undefined && !b.existed) { continue; }
      const current = cur ?? '';
      const parts = diffLines(b.content, current);
      const hunks = computeHunks(parts);
      if (hunks.length === 0) { continue; }
      next.set(norm(b.path), { baseline: b, current, parts, hunks });
    }
    this.states = next;
    this.nbStates = nextNb;
    this.revealNew();
    this.decorateAll();
    this.lensEmitter.fire();
    this.cellEmitter.fire();
    for (const st of this.states.values()) { this.docEmitter.fire(this.baselineUri(st.baseline.path)); }
    this.updateStatus();
    this.log(`refresh: ${this.states.size} text, ${this.nbStates.size} notebooks pending`);
  }

  private revealNew() {
    if (!vscode.workspace.getConfiguration('claudeInlineDiff').get<boolean>('revealEditedFiles', true)) { return; }
    const all = [...this.states.entries(), ...this.nbStates.entries()];
    for (const [k, st] of all) {
      if (this.revealed.has(k) || !fs.existsSync(st.baseline.path)) { continue; }
      this.revealed.add(k);
      const uri = vscode.Uri.file(st.baseline.path);
      const opts = { preview: false, preserveFocus: true, viewColumn: vscode.ViewColumn.One };
      const p = isNotebookPath(st.baseline.path)
        ? vscode.workspace.openNotebookDocument(uri).then(nb => vscode.window.showNotebookDocument(nb, opts))
        : vscode.window.showTextDocument(uri, opts);
      this.log(`reveal ${st.baseline.path}`);
      Promise.resolve(p).then(undefined, (e: unknown) => { this.revealed.delete(k); this.log(`reveal failed: ${e}`); });
    }
  }

  // ----- decorations -----

  private decorateAll() {
    for (const ed of vscode.window.visibleTextEditors) { this.decorate(ed); }
    this.updateContext();
  }

  /** For a notebook cell document: its notebook state and cell index. */
  private cellInfo(doc: vscode.TextDocument): { st: NbState; nb: vscode.NotebookDocument; index: number } | undefined {
    if (doc.uri.scheme !== CELL_SCHEME) { return; }
    for (const nb of vscode.workspace.notebookDocuments) {
      const st = this.nbStates.get(norm(nb.uri.fsPath));
      if (!st) { continue; }
      const cell = nb.getCells().find(c => c.document === doc);
      if (cell) { return { st, nb, index: cell.index }; }
    }
    return undefined;
  }

  decorate(ed: vscode.TextEditor) {
    const doc = ed.document;
    const added: vscode.DecorationOptions[] = [];
    const removed: vscode.DecorationOptions[] = [];
    const removedBelow: vscode.DecorationOptions[] = [];
    const last = Math.max(doc.lineCount - 1, 0);

    const lineHunks = (hunks: Hunk[]) => {
      for (const h of hunks) {
        const hover = h.removed ? this.codeHover(`Removed (${lineCount(h.removed)} lines):`, h.removed, doc.languageId) : undefined;
        if (h.curCount > 0) {
          added.push({ range: new vscode.Range(h.curStart, 0, Math.min(h.curStart + h.curCount - 1, last), 0), hoverMessage: hover });
        } else if (h.removed) {
          const l = Math.min(h.curStart, last);
          removed.push({ range: new vscode.Range(l, 0, l, 0), hoverMessage: hover });
        }
      }
    };

    if (doc.uri.scheme === 'file') {
      const st = this.states.get(norm(doc.uri.fsPath));
      if (st) { lineHunks(st.hunks); }
    } else if (doc.uri.scheme === CELL_SCHEME) {
      const info = this.cellInfo(doc);
      if (info) {
        const { st, index } = info;
        for (const h of st.hunks) {
          if (h.type === 'added' && h.curIdx === index) {
            added.push({ range: new vscode.Range(0, 0, last, 0), hoverMessage: 'Cell added by Claude' });
          } else if (h.type === 'modified' && h.curIdx === index) {
            lineHunks(h.lineHunks);
          } else if (h.type === 'removed') {
            const hover = this.codeHover('Cell deleted by Claude:', h.base!.source, h.base!.kind === 'markdown' ? 'markdown' : doc.languageId);
            if (h.curIdx === index) { removed.push({ range: new vscode.Range(0, 0, 0, 0), hoverMessage: hover }); }
            else if (h.curIdx >= st.curCells.length && index === st.curCells.length - 1) {
              removedBelow.push({ range: new vscode.Range(last, 0, last, 0), hoverMessage: hover });
            }
          }
        }
      }
    } else {
      return;
    }
    ed.setDecorations(this.addedDeco, added);
    ed.setDecorations(this.removedDeco, removed);
    ed.setDecorations(this.removedBelowDeco, removedBelow);
  }

  private codeHover(title: string, code: string, lang: string): vscode.MarkdownString {
    const md = new vscode.MarkdownString();
    md.appendMarkdown(`**${title}**\n`);
    md.appendCodeblock(code.replace(/\n$/, ''), lang);
    return md;
  }

  private updateContext() {
    const ed = vscode.window.activeTextEditor;
    let has = false;
    if (ed?.document.uri.scheme === 'file') { has = this.states.has(norm(ed.document.uri.fsPath)); }
    const nbEd = vscode.window.activeNotebookEditor;
    if (!has && nbEd) { has = this.nbStates.has(norm(nbEd.notebook.uri.fsPath)); }
    vscode.commands.executeCommand('setContext', 'claudeInlineDiff.fileHasChanges', has);
  }

  private updateStatus() {
    const files = this.states.size + this.nbStates.size;
    if (!files) { this.status.hide(); return; }
    const hunks = [...this.states.values()].reduce((a, s) => a + s.hunks.length, 0)
      + [...this.nbStates.values()].reduce((a, s) => a + s.hunks.length, 0);
    this.status.text = `$(sparkle) Claude: ${files} file${files > 1 ? 's' : ''}, ${hunks} change${hunks === 1 ? '' : 's'}`;
    this.status.tooltip = 'Pending Claude Code edits — click to review';
    this.status.show();
  }

  // ----- code lens (text files) -----

  provideCodeLenses(doc: vscode.TextDocument): vscode.CodeLens[] {
    if (doc.uri.scheme !== 'file') { return []; }
    const st = this.states.get(norm(doc.uri.fsPath));
    if (!st) { return []; }
    const last = Math.max(doc.lineCount - 1, 0);
    const lenses: vscode.CodeLens[] = [];
    for (const h of st.hunks) {
      const r = new vscode.Range(Math.min(h.curStart, last), 0, Math.min(h.curStart, last), 0);
      const args = [st.baseline.path, h.curStart];
      const stats = `−${lineCount(h.removed)} +${h.curCount}`;
      lenses.push(new vscode.CodeLens(r, { title: '✓ Accept', command: 'claudeInlineDiff.acceptHunk', arguments: args }));
      lenses.push(new vscode.CodeLens(r, { title: '✗ Reject', command: 'claudeInlineDiff.rejectHunk', arguments: args }));
      lenses.push(new vscode.CodeLens(r, { title: `⇄ Diff (${stats})`, command: 'claudeInlineDiff.showDiff', arguments: [st.baseline.path] }));
    }
    return lenses;
  }

  // ----- cell status bar (notebooks) -----

  provideCellStatusBarItems(cell: vscode.NotebookCell): vscode.NotebookCellStatusBarItem[] {
    const st = this.nbStates.get(norm(cell.notebook.uri.fsPath));
    if (!st) { return []; }
    const items: vscode.NotebookCellStatusBarItem[] = [];
    const L = vscode.NotebookCellStatusBarAlignment.Left;
    const p = st.baseline.path;
    const btn = (text: string, command: string, key: string, tooltip: string) => {
      const it = new vscode.NotebookCellStatusBarItem(text, L);
      it.command = { title: tooltip, command, arguments: [p, key] };
      it.tooltip = tooltip;
      items.push(it);
    };
    for (const h of st.hunks) {
      const atEnd = h.type === 'removed' && h.curIdx >= st.curCells.length && cell.index === st.curCells.length - 1;
      if (h.type === 'removed' && (h.curIdx === cell.index || atEnd)) {
        const where = atEnd ? 'below' : 'above';
        items.push(Object.assign(new vscode.NotebookCellStatusBarItem(`$(trash) Claude deleted a cell ${where}`, L),
          { tooltip: h.base!.source.slice(0, 500) }));
        btn('$(check) Accept deletion', 'claudeInlineDiff.acceptCell', h.key, 'Keep the cell deleted');
        btn('$(discard) Restore', 'claudeInlineDiff.rejectCell', h.key, 'Bring the deleted cell back');
      } else if ((h.type === 'added' || h.type === 'modified') && h.curIdx === cell.index) {
        const label = h.type === 'added' ? '$(sparkle) Claude: new cell'
          : `$(sparkle) Claude: −${h.lineHunks.reduce((a, x) => a + lineCount(x.removed), 0)} +${h.lineHunks.reduce((a, x) => a + x.curCount, 0)}`;
        items.push(new vscode.NotebookCellStatusBarItem(label, L));
        btn('$(check) Accept', 'claudeInlineDiff.acceptCell', h.key, 'Accept this cell change');
        btn('$(discard) Reject', 'claudeInlineDiff.rejectCell', h.key, 'Reject this cell change');
      }
    }
    return items;
  }

  // ----- baseline documents for the side-by-side diff -----

  baselineUri(p: string): vscode.Uri {
    return vscode.Uri.from({ scheme: BASELINE_SCHEME, path: vscode.Uri.file(p).path });
  }

  provideTextDocumentContent(uri: vscode.Uri): string {
    const st = this.states.get(norm(vscode.Uri.file(uri.path).fsPath));
    return st?.baseline.content ?? '';
  }

  // ----- text file actions -----

  private findHunk(p: string, curStart: number): [FileState, Hunk] | undefined {
    this.refresh();
    const st = this.states.get(norm(p));
    const h = st?.hunks.find(x => x.curStart === curStart);
    return st && h ? [st, h] : undefined;
  }

  private hunkAtCursor(): [FileState, Hunk] | undefined {
    const ed = vscode.window.activeTextEditor;
    if (!ed || ed.document.uri.scheme !== 'file') { return; }
    this.refresh();
    const st = this.states.get(norm(ed.document.uri.fsPath));
    if (!st) { return; }
    const line = ed.selection.active.line;
    const h = st.hunks.find(x => line >= x.curStart && line < x.curStart + Math.max(x.curCount, 1))
      ?? st.hunks.find(x => x.curStart >= line)
      ?? st.hunks[st.hunks.length - 1];
    return h ? [st, h] : undefined;
  }

  private async writeCurrent(p: string, text: string) {
    const doc = this.openDoc(p);
    if (doc) {
      const edit = new vscode.WorkspaceEdit();
      edit.replace(doc.uri, new vscode.Range(0, 0, doc.lineCount, 0), text);
      await vscode.workspace.applyEdit(edit);
      await doc.save();
    } else {
      fs.writeFileSync(p, text, 'utf8');
    }
  }

  private async deleteFile(p: string) {
    try { await vscode.workspace.fs.delete(vscode.Uri.file(p), { useTrash: true }); } catch { /* ignore */ }
  }

  acceptHunk(st: FileState, h: Hunk) {
    if (st.hunks.length === 1) { this.dropBaseline(st.baseline); }
    else { this.writeBaseline(st.baseline, rebuild(st, x => (x === h ? x.added : x.removed))); }
    this.refresh();
  }

  async rejectHunk(st: FileState, h: Hunk) {
    const text = rebuild(st, x => (x === h ? x.removed : x.added));
    if (!st.baseline.existed && text === '') { await this.deleteFile(st.baseline.path); this.dropBaseline(st.baseline); }
    else { await this.writeCurrent(st.baseline.path, text); }
    this.refresh();
  }

  acceptFile(st: FileState) { this.dropBaseline(st.baseline); this.refresh(); }

  async rejectFile(st: FileState) {
    if (!st.baseline.existed) { await this.deleteFile(st.baseline.path); }
    else { await this.writeCurrent(st.baseline.path, st.baseline.content); }
    this.dropBaseline(st.baseline);
    this.refresh();
  }

  // ----- notebook actions -----

  private findCellHunk(p: string, key: string): [NbState, CellHunk] | undefined {
    this.refresh();
    const st = this.nbStates.get(norm(p));
    const h = st?.hunks.find(x => x.key === key);
    return st && h ? [st, h] : undefined;
  }

  private cellHunkAtCursor(): [NbState, CellHunk] | undefined {
    const ed = vscode.window.activeTextEditor;
    if (!ed) { return; }
    this.refresh();
    const info = this.cellInfo(ed.document);
    if (!info) { return; }
    const h = info.st.hunks.find(x => x.type !== 'removed' && x.curIdx === info.index)
      ?? info.st.hunks.find(x => x.type === 'removed' && x.curIdx === info.index);
    return h ? [info.st, h] : undefined;
  }

  acceptCell(st: NbState, h: CellHunk) {
    if (st.hunks.length === 1) { this.dropBaseline(st.baseline); this.refresh(); return; }
    const nb = st.baseNb && Array.isArray(st.baseNb.cells) ? st.baseNb : emptyNotebook();
    if (h.type === 'modified') {
      const c = nb.cells[h.baseIdx];
      c.source = h.cur!.source;
    } else if (h.type === 'added') {
      nb.cells.splice(h.baseIdx, 0, jsonCell(h.cur!));
    } else {
      nb.cells.splice(h.baseIdx, 1);
    }
    this.writeBaseline(st.baseline, JSON.stringify(nb, null, 1));
    this.refresh();
  }

  private async getNotebook(p: string): Promise<vscode.NotebookDocument> {
    return this.openNotebook(p) ?? vscode.workspace.openNotebookDocument(vscode.Uri.file(p));
  }

  /** Apply one cell rejection to the notebook (without saving). */
  private async applyCellReject(nb: vscode.NotebookDocument, h: CellHunk) {
    const edit = new vscode.WorkspaceEdit();
    if (h.type === 'modified') {
      const doc = nb.cellAt(h.curIdx).document;
      edit.replace(doc.uri, new vscode.Range(0, 0, doc.lineCount, 0), h.base!.source);
    } else if (h.type === 'added') {
      edit.set(nb.uri, [vscode.NotebookEdit.deleteCells(new vscode.NotebookRange(h.curIdx, h.curIdx + 1))]);
    } else {
      const lang = nb.getCells().find(c => c.kind === vscode.NotebookCellKind.Code)?.document.languageId ?? 'python';
      const kind = h.base!.kind === 'markdown' ? vscode.NotebookCellKind.Markup : vscode.NotebookCellKind.Code;
      const data = new vscode.NotebookCellData(kind, h.base!.source, kind === vscode.NotebookCellKind.Markup ? 'markdown' : lang);
      edit.set(nb.uri, [vscode.NotebookEdit.insertCells(Math.min(h.curIdx, nb.cellCount), [data])]);
    }
    await vscode.workspace.applyEdit(edit);
  }

  async rejectCell(st: NbState, h: CellHunk) {
    const nb = await this.getNotebook(st.baseline.path);
    await this.applyCellReject(nb, h);
    await nb.save();
    this.refresh();
  }

  acceptNotebook(st: NbState) { this.dropBaseline(st.baseline); this.refresh(); }

  async rejectNotebook(st: NbState) {
    if (!st.baseline.existed) { await this.deleteFile(st.baseline.path); this.dropBaseline(st.baseline); this.refresh(); return; }
    const nb = await this.getNotebook(st.baseline.path);
    // undo cell changes one at a time, from the bottom, so indices stay valid
    for (let guard = 0; guard < 1000; guard++) {
      this.refresh();
      const cur = this.nbStates.get(norm(st.baseline.path));
      if (!cur || !cur.hunks.length) { break; }
      await this.applyCellReject(nb, cur.hunks[cur.hunks.length - 1]);
    }
    await nb.save();
    this.dropBaseline(st.baseline);
    this.refresh();
  }

  // ----- active file helpers -----

  private activeText(): FileState | undefined {
    const ed = vscode.window.activeTextEditor;
    return ed?.document.uri.scheme === 'file' ? this.states.get(norm(ed.document.uri.fsPath)) : undefined;
  }

  private activeNb(): NbState | undefined {
    const ed = vscode.window.activeNotebookEditor;
    return ed ? this.nbStates.get(norm(ed.notebook.uri.fsPath)) : undefined;
  }

  // ----- commands & events -----

  register() {
    const c = this.ctx.subscriptions;
    const cmd = (id: string, fn: (...a: any[]) => any) => c.push(vscode.commands.registerCommand(id, fn));

    cmd('claudeInlineDiff.acceptHunk', (p: string, s: number) => { const r = this.findHunk(p, s); if (r) { this.acceptHunk(...r); } });
    cmd('claudeInlineDiff.rejectHunk', (p: string, s: number) => { const r = this.findHunk(p, s); if (r) { return this.rejectHunk(...r); } });
    cmd('claudeInlineDiff.acceptCell', (p: string, k: string) => { const r = this.findCellHunk(p, k); if (r) { this.acceptCell(...r); } });
    cmd('claudeInlineDiff.rejectCell', (p: string, k: string) => { const r = this.findCellHunk(p, k); if (r) { return this.rejectCell(...r); } });
    cmd('claudeInlineDiff.acceptHunkAtCursor', () => {
      const r = this.hunkAtCursor(); if (r) { this.acceptHunk(...r); return; }
      const n = this.cellHunkAtCursor(); if (n) { this.acceptCell(...n); }
    });
    cmd('claudeInlineDiff.rejectHunkAtCursor', () => {
      const r = this.hunkAtCursor(); if (r) { return this.rejectHunk(...r); }
      const n = this.cellHunkAtCursor(); if (n) { return this.rejectCell(...n); }
    });
    cmd('claudeInlineDiff.nextHunk', () => {
      const nbEd = vscode.window.activeNotebookEditor;
      const nst = this.activeNb();
      if (nbEd && nst && nst.hunks.length) {
        const curCell = nbEd.selection.start;
        const h = nst.hunks.find(x => x.curIdx > curCell) ?? nst.hunks[0];
        const idx = Math.min(h.curIdx, nbEd.notebook.cellCount - 1);
        nbEd.selection = new vscode.NotebookRange(idx, idx + 1);
        nbEd.revealRange(new vscode.NotebookRange(idx, idx + 1), vscode.NotebookEditorRevealType.InCenterIfOutsideViewport);
        return;
      }
      const ed = vscode.window.activeTextEditor;
      const st = this.activeText();
      if (!ed || !st || !st.hunks.length) { return; }
      const line = ed.selection.active.line;
      const h = st.hunks.find(x => x.curStart > line) ?? st.hunks[0];
      const pos = new vscode.Position(Math.min(h.curStart, ed.document.lineCount - 1), 0);
      ed.selection = new vscode.Selection(pos, pos);
      ed.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenterIfOutsideViewport);
    });
    cmd('claudeInlineDiff.acceptFile', () => {
      this.refresh();
      const nst = this.activeNb(); if (nst) { this.acceptNotebook(nst); return; }
      const st = this.activeText(); if (st) { this.acceptFile(st); }
    });
    cmd('claudeInlineDiff.rejectFile', () => {
      this.refresh();
      const nst = this.activeNb(); if (nst) { return this.rejectNotebook(nst); }
      const st = this.activeText(); if (st) { return this.rejectFile(st); }
    });
    cmd('claudeInlineDiff.acceptAll', () => {
      this.refresh();
      for (const st of [...this.states.values(), ...this.nbStates.values()]) { this.dropBaseline(st.baseline); }
      this.refresh();
    });
    cmd('claudeInlineDiff.rejectAll', async () => {
      this.refresh();
      const n = this.states.size + this.nbStates.size;
      if (!n) { return; }
      const ok = await vscode.window.showWarningMessage(`Reject Claude's changes in ${n} file(s)?`, { modal: true }, 'Reject all');
      if (ok !== 'Reject all') { return; }
      for (const st of [...this.states.values()]) { await this.rejectFile(st); }
      for (const st of [...this.nbStates.values()]) { await this.rejectNotebook(st); }
    });
    cmd('claudeInlineDiff.showDiff', (p?: string) => {
      const target = p ?? vscode.window.activeTextEditor?.document.uri.fsPath;
      if (!target) { return; }
      vscode.commands.executeCommand('vscode.diff', this.baselineUri(target), vscode.Uri.file(target),
        `${path.basename(target)} (before Claude ↔ now)`);
    });
    cmd('claudeInlineDiff.menu', async () => {
      this.refresh();
      const fileItems = [...this.states.values(), ...this.nbStates.values()].map(st => ({
        label: `$(${isNotebookPath(st.baseline.path) ? 'notebook' : 'file'}) ${vscode.workspace.asRelativePath(st.baseline.path)}`,
        description: `${st.hunks.length} change(s)${st.baseline.existed ? '' : ' · new file'}`,
        act: () => {
          const uri = vscode.Uri.file(st.baseline.path);
          return isNotebookPath(st.baseline.path)
            ? vscode.workspace.openNotebookDocument(uri).then(nb => vscode.window.showNotebookDocument(nb))
            : vscode.window.showTextDocument(uri);
        },
      }));
      const items: (vscode.QuickPickItem & { act: () => any })[] = [
        { label: '$(check-all) Accept all', act: () => vscode.commands.executeCommand('claudeInlineDiff.acceptAll') },
        { label: '$(discard) Reject all', act: () => vscode.commands.executeCommand('claudeInlineDiff.rejectAll') },
        ...fileItems,
      ];
      const pick = await vscode.window.showQuickPick(items, { placeHolder: 'Pending Claude Code edits' });
      pick?.act();
    });
    cmd('claudeInlineDiff.installHooks', () => this.installHooks(true));

    c.push(vscode.languages.registerCodeLensProvider({ scheme: 'file' }, this));
    c.push(vscode.notebooks.registerNotebookCellStatusBarItemProvider('*', this));
    c.push(vscode.workspace.registerTextDocumentContentProvider(BASELINE_SCHEME, this));
    c.push(vscode.workspace.onDidChangeTextDocument(e => {
      const u = e.document.uri;
      if ((u.scheme === 'file' && this.states.has(norm(u.fsPath))) || (u.scheme === CELL_SCHEME && this.nbStates.size)) { this.schedule(); }
    }));
    c.push(vscode.workspace.onDidChangeNotebookDocument(e => {
      if (this.nbStates.has(norm(e.notebook.uri.fsPath))) { this.schedule(); }
    }));
    c.push(vscode.workspace.onDidOpenNotebookDocument(() => this.schedule()));
    c.push(vscode.window.onDidChangeVisibleTextEditors(() => this.decorateAll()));
    c.push(vscode.window.onDidChangeActiveTextEditor(() => this.updateContext()));
    c.push(vscode.window.onDidChangeActiveNotebookEditor(() => this.updateContext()));

    // baselines appear/disappear (hook) and files change on disk (Claude writes)
    const w = vscode.workspace.createFileSystemWatcher('**/*');
    const onFs = (u: vscode.Uri) => {
      const k = norm(u.fsPath);
      if (u.fsPath.includes(`${path.sep}.claude${path.sep}inline-diff${path.sep}`) || this.states.has(k) || this.nbStates.has(k)) {
        this.schedule();
      }
    };
    w.onDidCreate(onFs); w.onDidChange(onFs); w.onDidDelete(onFs);
    c.push(w);
    const timer = setInterval(() => this.poll(), 700);
    c.push({ dispose: () => clearInterval(timer) });
    c.push(this);
  }

  // ----- hook installation -----

  private pythonCmd(): string {
    return vscode.workspace.getConfiguration('claudeInlineDiff').get<string>('pythonPath')
      || (process.platform === 'win32' ? 'python' : 'python3');
  }

  async installHooks(explicit: boolean) {
    const folders = vscode.workspace.workspaceFolders ?? [];
    if (!folders.length) { if (explicit) { vscode.window.showWarningMessage('Open a folder first.'); } return; }

    const py = this.pythonCmd();
    const probe = cp.spawnSync(py, ['-c', 'import sys; print(sys.version_info[0])'], { encoding: 'utf8', timeout: 10000 });
    if (probe.error || probe.status !== 0 || !String(probe.stdout).trim().startsWith('3')) {
      vscode.window.showErrorMessage(
        `Claude Inline Diff: "${py}" is not a working Python 3. Set claudeInlineDiff.pythonPath to the full path of python.exe and run the install again.`);
      return;
    }

    // copy the hook script to a stable place (extension path changes on update)
    const store = this.ctx.globalStorageUri.fsPath;
    fs.mkdirSync(store, { recursive: true });
    const script = path.join(store, 'snapshot.py');
    fs.copyFileSync(this.ctx.asAbsolutePath(path.join('hooks', 'snapshot.py')), script);
    const command = `"${py}" "${script}"`;

    for (const f of folders) {
      const dir = path.join(f.uri.fsPath, '.claude');
      const file = path.join(dir, 'settings.local.json');
      let settings: any = {};
      if (fs.existsSync(file)) {
        try { settings = JSON.parse(fs.readFileSync(file, 'utf8')); }
        catch { vscode.window.showErrorMessage(`Can't parse ${file}; fix it and run the install again.`); continue; }
      }
      settings.hooks ??= {};
      const pre: any[] = settings.hooks.PreToolUse ?? [];
      settings.hooks.PreToolUse = pre.filter(e => !JSON.stringify(e).includes('snapshot.py'));
      settings.hooks.PreToolUse.push({
        matcher: 'Edit|Write|MultiEdit|NotebookEdit',
        hooks: [{ type: 'command', command }],
      });
      fs.mkdirSync(path.join(dir, 'inline-diff'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'inline-diff', '.gitignore'), '*\n');
      fs.writeFileSync(file, JSON.stringify(settings, null, 2) + '\n');
    }
    await this.ctx.workspaceState.update('hooksVersion', 2);
    vscode.window.showInformationMessage('Claude Inline Diff: hooks installed. Start a new Claude Code session to pick them up.');
  }

  async maybeOfferInstall() {
    const folders = vscode.workspace.workspaceFolders ?? [];
    if (!folders.length || this.ctx.workspaceState.get('hooksDeclined')) { return; }
    const texts = folders.map(f => {
      try { return fs.readFileSync(path.join(f.uri.fsPath, '.claude', 'settings.local.json'), 'utf8'); } catch { return ''; }
    });
    if (texts.every(t => t.includes('NotebookEdit') && t.includes('snapshot.py'))) { return; }
    const outdated = texts.some(t => t.includes('snapshot.py'));
    const a = await vscode.window.showInformationMessage(
      outdated ? 'Claude Inline Diff: update hooks to also track notebook (.ipynb) edits?'
        : 'Enable Cursor-style inline diffs for Claude Code in this workspace?',
      outdated ? 'Update' : 'Enable', 'Not here');
    if (a === 'Enable' || a === 'Update') { await this.installHooks(true); }
    else if (a === 'Not here') { await this.ctx.workspaceState.update('hooksDeclined', true); }
  }
}

export function activate(ctx: vscode.ExtensionContext) {
  const m = new InlineDiff(ctx);
  const log = (s: string) => m.log(s);
  const kernel = new Kernel(ctx);
  const data = new DataContext(ctx, kernel, log);
  const outputs = new OutputDiff(ctx);
  const ab = new AbPanel(ctx, kernel, data);
  const cps = new Checkpoints(ctx, log, p => m.forget(p));
  // checkpoint every notebook right before Claude's first edit of a session
  m.onNewNotebookBaseline = b => cps.create(b.path, b.content, 'before-claude');

  const stale = new StaleCells(ctx, log);
  const sf = new Snowflake(ctx, kernel, log);
  const mcp = new McpServer(ctx, kernel, data, sf, stale, log);

  m.register();
  data.register();
  stale.register();
  sf.register();
  new Report(ctx).register();
  new Streamlit(ctx, kernel, log).register();
  mcp.start().catch(e => log(`mcp start failed: ${e?.message ?? e}`));
  outputs.register();
  ab.register();
  cps.register();
  registerEnvironment(ctx, kernel, log);
  m.refresh();
  m.maybeOfferInstall();
}

function registerEnvironment(ctx: vscode.ExtensionContext, kernel: Kernel, log: (s: string) => void) {
  const c = ctx.subscriptions;
  c.push(vscode.commands.registerCommand('dataCombine.installPackages', async () => {
    const nb = kernel.activeNotebook();
    if (!nb) { vscode.window.showWarningMessage('Open a notebook with a running kernel.'); return; }
    try {
      const out = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: 'Installing plotly, itables, snowflake-connector, streamlit into the kernel…' },
        () => kernel.run(nb, '%pip install -q plotly itables "snowflake-connector-python[pandas]" streamlit', 900000));
      log(out);
      vscode.window.showInformationMessage('Packages installed. Restart the kernel if plotly was already imported.');
    } catch (e: any) { vscode.window.showErrorMessage(`pip install failed: ${e?.message ?? e}`); }
  }));
  c.push(vscode.commands.registerCommand('dataCombine.insertSetupCell', async () => {
    const ed = vscode.window.activeNotebookEditor;
    if (!ed) { return; }
    const code = [
      '# Data Combine setup',
      'import pandas as pd',
      'import plotly.express as px',
      'from itables import init_notebook_mode',
      'init_notebook_mode(all_interactive=True)  # every DataFrame output becomes a sortable, searchable table',
      '',
      'def sf(sql: str) -> pd.DataFrame:',
      '    """Run Snowflake SQL and return a DataFrame. Connection: default one in ~/.snowflake/connections.toml."""',
      '    import snowflake.connector',
      '    global _dc_sf_conn, _dc_sf_name',
      '    if globals().get("_dc_sf_conn") is None or _dc_sf_conn.is_closed():',
      '        _dc_sf_conn, _dc_sf_name = snowflake.connector.connect(), ""',
      '    cur = _dc_sf_conn.cursor()',
      '    try:',
      '        cur.execute(sql)',
      '        return cur.fetch_pandas_all()',
      '    finally:',
      '        cur.close()',
    ].join('\n');
    const edit = new vscode.WorkspaceEdit();
    edit.set(ed.notebook.uri, [vscode.NotebookEdit.insertCells(0, [new vscode.NotebookCellData(vscode.NotebookCellKind.Code, code, 'python')])]);
    await vscode.workspace.applyEdit(edit);
  }));

  const menu = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 99);
  menu.text = '$(beaker) Data';
  menu.tooltip = 'Data Combine';
  menu.command = 'dataCombine.menu';
  menu.show();
  c.push(menu);
  c.push(vscode.commands.registerCommand('dataCombine.menu', async () => {
    const items: (vscode.QuickPickItem & { cmd?: string })[] = [
      { label: 'Claude', kind: vscode.QuickPickItemKind.Separator },
      { label: '$(database) Send kernel dataframes to Claude', cmd: 'dataCombine.sendData', detail: 'Writes shapes, dtypes, nulls and first rows to .claude/data-context and copies an @-mention' },
      { label: '$(output) Send selected cell output to Claude', cmd: 'dataCombine.sendCellOutput' },
      { label: '$(diff) Pending Claude edits', cmd: 'claudeInlineDiff.menu' },
      { label: 'Analysis', kind: vscode.QuickPickItemKind.Separator },
      { label: '$(beaker) A/B test panel', cmd: 'dataCombine.abPanel' },
      { label: '$(compare-changes) Compare cell output with previous run', cmd: 'dataCombine.compareOutput' },
      { label: '$(run-all) Re-run stale cells', cmd: 'dataCombine.runStale' },
      { label: 'Snowflake', kind: vscode.QuickPickItemKind.Separator },
      { label: '$(play) Run SQL (selection / statement under cursor)', cmd: 'dataCombine.sf.runSql' },
      { label: '$(history) SQL history', cmd: 'dataCombine.sf.history' },
      { label: 'Share', kind: vscode.QuickPickItemKind.Separator },
      { label: '$(file-media) Export notebook as HTML report', cmd: 'dataCombine.exportReport' },
      { label: '$(comment-discussion) Copy prompt: Claude writes an executive summary', cmd: 'dataCombine.askSummary' },
      { label: '$(browser) Notebook → Streamlit app (with live preview)', cmd: 'dataCombine.notebookToStreamlit' },
      { label: '$(play-circle) Run this .py as Streamlit app', cmd: 'dataCombine.streamlitRun' },
      { label: 'Safety', kind: vscode.QuickPickItemKind.Separator },
      { label: '$(save) Checkpoint notebook now', cmd: 'dataCombine.checkpoint' },
      { label: '$(history) Restore notebook from checkpoint', cmd: 'dataCombine.restore' },
      { label: 'Setup', kind: vscode.QuickPickItemKind.Separator },
      { label: '$(package) Install packages into the kernel (plotly, itables, snowflake, streamlit)', cmd: 'dataCombine.installPackages' },
      { label: '$(add) Insert setup cell (interactive tables, sf() for Snowflake)', cmd: 'dataCombine.insertSetupCell' },
      { label: '$(plug) Install Claude hooks in this workspace', cmd: 'claudeInlineDiff.installHooks' },
    ];
    const pick = await vscode.window.showQuickPick(items, { placeHolder: 'Data Combine' });
    if (pick?.cmd) { vscode.commands.executeCommand(pick.cmd); }
  }));
}

export function deactivate() { /* nothing */ }

export { computeHunks, rebuild, lineCount, computeCellHunks, cellsFromJson };
