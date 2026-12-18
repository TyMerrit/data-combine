import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import { Kernel } from './kernel';

export interface ColInfo { name: string; dtype: string; nulls?: number; nunique?: number; min?: number; mean?: number; max?: number; }
export interface VarInfo { name: string; kind: string; shape?: number[]; dtype?: string; columns?: ColInfo[]; head?: string; error?: string; }

const CTX_REL = path.join('.claude', 'data-context');
const MARK = '<!-- data-combine -->';

const fmt = (x: number | undefined) =>
  x === undefined || x === null ? '' : Math.abs(x) >= 1e5 || (Math.abs(x) < 1e-3 && x !== 0) ? x.toExponential(3) : +x.toFixed(4) + '';

/** Notebook image outputs are usually raw PNG bytes, but some renderers keep base64 text. */
export function pngBytes(data: Uint8Array): Uint8Array {
  const isPng = data.length > 4 && data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47;
  return isPng ? data : Buffer.from(new TextDecoder().decode(data), 'base64');
}

export function folderOf(uri: vscode.Uri): string | undefined {
  return vscode.workspace.getWorkspaceFolder(uri)?.uri.fsPath ?? vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
}

/** Write a file into <workspace>/.claude/data-context and return its workspace-relative path for an @-mention. */
export function writeContextFile(folder: string, name: string, content: string | Uint8Array): string {
  const dir = path.join(folder, CTX_REL);
  fs.mkdirSync(dir, { recursive: true });
  const gi = path.join(dir, '.gitignore');
  if (!fs.existsSync(gi)) { fs.writeFileSync(gi, '*\n'); }
  fs.writeFileSync(path.join(dir, name), content);
  return path.join(CTX_REL, name).split(path.sep).join('/');
}

export async function copyMention(rel: string, what: string) {
  await vscode.env.clipboard.writeText(`@${rel} `);
  vscode.window.setStatusBarMessage(`$(check) ${what}: @${rel} copied — paste into the Claude chat`, 6000);
}

export class DataContext {
  private timers = new Map<string, NodeJS.Timeout>();
  private busy = new Set<string>();
  last: VarInfo[] = [];

  constructor(private ctx: vscode.ExtensionContext, private kernel: Kernel, private log: (m: string) => void) {}

  register() {
    const c = this.ctx.subscriptions;
    c.push(vscode.commands.registerCommand('dataCombine.sendData', () => this.sendData()));
    c.push(vscode.commands.registerCommand('dataCombine.sendCellOutput', () => this.sendCellOutput()));
    // auto-refresh the snapshot after cells finish executing
    c.push(vscode.workspace.onDidChangeNotebookDocument(e => {
      if (!vscode.workspace.getConfiguration('dataCombine').get<boolean>('autoKernelSnapshot', true)) { return; }
      if (e.cellChanges.some(ch => ch.executionSummary?.timing?.endTime)) { this.scheduleSnapshot(e.notebook); }
    }));
  }

  private scheduleSnapshot(nb: vscode.NotebookDocument) {
    const k = nb.uri.toString();
    clearTimeout(this.timers.get(k));
    this.timers.set(k, setTimeout(() => { this.snapshot(nb).catch(e => this.log(`snapshot failed: ${e?.message ?? e}`)); }, 2500));
  }

  /** Describe the kernel's dataframes into .claude/data-context/<notebook>.md; returns the relative path. */
  async snapshot(nb: vscode.NotebookDocument): Promise<string | undefined> {
    const folder = folderOf(nb.uri);
    if (!folder) { return; }
    const k = nb.uri.toString();
    if (this.busy.has(k)) { return; }
    this.busy.add(k);
    try {
      const vars = await this.kernel.runScript<VarInfo[]>(nb, 'kernel_snapshot.py');
      this.last = vars;
      const stem = path.basename(nb.uri.fsPath, '.ipynb');
      const rel = writeContextFile(folder, `${stem}.kernel.md`, this.render(nb, vars));
      this.ensureClaudeLocal(folder);
      this.log(`kernel snapshot: ${vars.length} objects -> ${rel}`);
      return rel;
    } finally {
      this.busy.delete(k);
    }
  }

  private render(nb: vscode.NotebookDocument, vars: VarInfo[]): string {
    const L: string[] = [];
    L.push(`# Live kernel state: ${vscode.workspace.asRelativePath(nb.uri)}`, '');
    L.push(`_Updated ${new Date().toLocaleString()} by Data Combine from the running Jupyter kernel. Read-only snapshot._`, '');
    if (!vars.length) { L.push('No dataframes or arrays in the kernel.'); }
    for (const v of vars) {
      const shape = v.shape ? v.shape.join(' × ') : '';
      L.push(`## \`${v.name}\` — ${v.kind}${shape ? `, ${shape}` : ''}${v.dtype ? `, ${v.dtype}` : ''}`, '');
      if (v.error) { L.push(`(could not inspect: ${v.error})`, ''); continue; }
      if (v.columns?.length) {
        L.push('| column | dtype | nulls | unique | min | mean | max |', '|---|---|---|---|---|---|---|');
        for (const col of v.columns) {
          L.push(`| ${col.name} | ${col.dtype} | ${col.nulls ?? ''} | ${col.nunique ?? ''} | ${fmt(col.min)} | ${fmt(col.mean)} | ${fmt(col.max)} |`);
        }
        L.push('');
      }
      if (v.head) { L.push('```', v.head, '```', ''); }
    }
    return L.join('\n');
  }

  /** Tell Claude Code where the live kernel state lives (CLAUDE.local.md is personal and not committed). */
  private ensureClaudeLocal(folder: string) {
    const f = path.join(folder, 'CLAUDE.local.md');
    const cur = fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : '';
    if (cur.includes(MARK)) { return; }
    const block = `\n${MARK}\n## Live data from Jupyter kernels\n` +
      `- \`.claude/data-context/<notebook>.kernel.md\` is refreshed automatically after cells run: the dataframes in the kernel with shapes, dtypes, nulls, ranges and first rows.\n` +
      `- Read it before writing or changing analysis code for that notebook instead of guessing column names or types.\n` +
      `- Other files in \`.claude/data-context/\` are cell outputs and A/B results the user sent you.\n`;
    fs.writeFileSync(f, cur + block);
  }

  async sendData() {
    const nb = this.kernel.activeNotebook();
    if (!nb) { vscode.window.showWarningMessage('Open a notebook with a running kernel.'); return; }
    try {
      const rel = await vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: 'Reading kernel state…' },
        () => this.snapshot(nb));
      if (rel) { await copyMention(rel, `${this.last.length} objects`); }
    } catch (e: any) { vscode.window.showErrorMessage(`Data Combine: ${e?.message ?? e}`); }
  }

  async sendCellOutput() {
    const ed = vscode.window.activeNotebookEditor;
    if (!ed) { vscode.window.showWarningMessage('Select a cell in a notebook.'); return; }
    const cell = ed.notebook.cellAt(ed.selection.start);
    const folder = folderOf(ed.notebook.uri);
    if (!folder || !cell.outputs.length) { vscode.window.showWarningMessage('This cell has no output.'); return; }
    const stem = path.basename(ed.notebook.uri.fsPath, '.ipynb');
    const base = `${stem}.cell${cell.index + 1}`;
    const dec = new TextDecoder();
    const L = [`# Output of cell ${cell.index + 1} in ${vscode.workspace.asRelativePath(ed.notebook.uri)}`, '', '## Code', '```python', cell.document.getText(), '```', '', '## Output', ''];
    let img = 0;
    for (const o of cell.outputs) {
      const pick = (m: string) => o.items.find(i => i.mime === m);
      const png = pick('image/png');
      const html = pick('text/html');
      const text = pick('text/plain') ?? pick('application/vnd.code.notebook.stdout') ?? pick('application/vnd.code.notebook.stderr');
      const err = pick('application/vnd.code.notebook.error');
      if (png) {
        const name = `${base}.img${++img}.png`;
        writeContextFile(folder, name, pngBytes(png.data));
        L.push(`![plot](${name}) — image file \`.claude/data-context/${name}\`, open it to see the chart.`, '');
      }
      if (err) {
        const e = JSON.parse(dec.decode(err.data));
        L.push('```', `${e.name}: ${e.message}`, (e.stack ?? '').replace(/\x1b\[[0-9;]*m/g, ''), '```', '');
      } else if (text) {
        L.push('```', dec.decode(text.data).slice(0, 20000), '```', '');
      } else if (html) {
        L.push('```html', dec.decode(html.data).slice(0, 20000), '```', '');
      }
    }
    const rel = writeContextFile(folder, `${base}.md`, L.join('\n'));
    await copyMention(rel, `Cell ${cell.index + 1} output`);
  }
}
