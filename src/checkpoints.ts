import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';

const CP_REL = path.join('.claude', 'checkpoints');
const KEEP = 30;

function stamp(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/** Whole-notebook snapshots (with outputs) in <workspace>/.claude/checkpoints/<notebook>-<hash>/. */
export class Checkpoints {
  constructor(private ctx: vscode.ExtensionContext, private log: (m: string) => void,
              private forgetBaseline: (notebookPath: string) => void) {}

  register() {
    const c = this.ctx.subscriptions;
    c.push(vscode.commands.registerCommand('dataCombine.checkpoint', () => this.checkpointActive()));
    c.push(vscode.commands.registerCommand('dataCombine.restore', () => this.restore()));
  }

  private dirFor(nbPath: string): string | undefined {
    const folder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(nbPath))?.uri.fsPath;
    if (!folder) { return; }
    const h = crypto.createHash('sha1').update(nbPath.toLowerCase()).digest('hex').slice(0, 6);
    return path.join(folder, CP_REL, `${path.basename(nbPath, '.ipynb')}-${h}`);
  }

  private list(nbPath: string): string[] {
    const dir = this.dirFor(nbPath);
    if (!dir) { return []; }
    try { return fs.readdirSync(dir).filter(n => n.endsWith('.ipynb')).sort().reverse().map(n => path.join(dir, n)); }
    catch { return []; }
  }

  /** Save content as a checkpoint unless it equals the newest one. */
  create(nbPath: string, content: string, label: string): string | undefined {
    const dir = this.dirFor(nbPath);
    if (!dir || !content) { return; }
    const existing = this.list(nbPath);
    if (existing[0] && fs.readFileSync(existing[0], 'utf8') === content) { return existing[0]; }
    fs.mkdirSync(dir, { recursive: true });
    const gi = path.join(path.dirname(dir), '.gitignore');
    if (!fs.existsSync(gi)) { fs.writeFileSync(gi, '*\n'); }
    const file = path.join(dir, `${stamp()}-${label}.ipynb`);
    fs.writeFileSync(file, content);
    for (const old of existing.slice(KEEP - 1)) { try { fs.unlinkSync(old); } catch { /* ignore */ } }
    this.log(`checkpoint ${label}: ${file}`);
    return file;
  }

  private async checkpointActive() {
    const ed = vscode.window.activeNotebookEditor;
    if (!ed) { vscode.window.showWarningMessage('Open a notebook.'); return; }
    if (ed.notebook.isDirty) { await ed.notebook.save(); }
    const f = this.create(ed.notebook.uri.fsPath, fs.readFileSync(ed.notebook.uri.fsPath, 'utf8'), 'manual');
    if (f) { vscode.window.setStatusBarMessage(`$(check) Checkpoint saved`, 4000); }
  }

  private async restore() {
    const ed = vscode.window.activeNotebookEditor;
    if (!ed) { vscode.window.showWarningMessage('Open the notebook to restore.'); return; }
    const nbPath = ed.notebook.uri.fsPath;
    const items = this.list(nbPath).map(f => {
      const m = /^(\d{8})-(\d{2})(\d{2})(\d{2})-(.+)\.ipynb$/.exec(path.basename(f));
      let cells = '?';
      try { cells = String(JSON.parse(fs.readFileSync(f, 'utf8')).cells.length); } catch { /* ignore */ }
      return {
        label: m ? `${m[1].slice(6, 8)}.${m[1].slice(4, 6)} ${m[2]}:${m[3]}:${m[4]}` : path.basename(f),
        description: `${m ? m[5] : ''} · ${cells} cells`, file: f,
      };
    });
    if (!items.length) { vscode.window.showInformationMessage('No checkpoints for this notebook yet.'); return; }
    const pick = await vscode.window.showQuickPick(items, { placeHolder: 'Restore notebook to checkpoint (current state is checkpointed first)' });
    if (!pick) { return; }
    if (ed.notebook.isDirty) { await ed.notebook.save(); }
    this.create(nbPath, fs.readFileSync(nbPath, 'utf8'), 'before-restore');
    fs.writeFileSync(nbPath, fs.readFileSync(pick.file, 'utf8'));
    this.forgetBaseline(nbPath);
    await vscode.window.showNotebookDocument(ed.notebook);
    await vscode.commands.executeCommand('workbench.action.files.revert');
    vscode.window.setStatusBarMessage(`$(history) Restored ${pick.label}`, 5000);
  }
}
