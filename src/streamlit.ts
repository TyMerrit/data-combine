import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import * as net from 'net';
import { Kernel } from './kernel';
import { runLocalPython, pythonCmd } from './localPython';

function freePort(start: number): Promise<number> {
  return new Promise(resolve => {
    const s = net.createServer();
    s.once('error', () => resolve(freePort(start + 1)));
    s.listen(start, '127.0.0.1', () => s.close(() => resolve(start)));
  });
}

/**
 * Streamlit inside VS Code: run any app with live reload and preview it in a side tab;
 * turn a notebook into an app. Apps run with the notebook kernel's Python, so they see the same
 * packages and Snowflake connection.
 */
export class Streamlit {
  private running = new Map<string, { term: vscode.Terminal; port: number }>();

  constructor(private ctx: vscode.ExtensionContext, private kernel: Kernel, private log: (m: string) => void) {}

  register() {
    const c = this.ctx.subscriptions;
    c.push(vscode.commands.registerCommand('dataCombine.streamlitRun', (uri?: vscode.Uri) => this.run(uri)));
    c.push(vscode.commands.registerCommand('dataCombine.notebookToStreamlit', () => this.fromNotebook()));
    c.push(vscode.window.onDidCloseTerminal(t => {
      for (const [k, v] of this.running) { if (v.term === t) { this.running.delete(k); } }
    }));
  }

  /** Python that has the user's data packages: the kernel's interpreter if a notebook is open. */
  private async python(): Promise<string> {
    const configured = vscode.workspace.getConfiguration('dataCombine').get<string>('appPython', '');
    if (configured) { return configured; }
    const nb = this.kernel.activeNotebook() ?? vscode.workspace.notebookDocuments.find(n => n.uri.scheme === 'file');
    if (nb) {
      try { return await this.kernel.executable(nb); } catch (e: any) { this.log(`kernel python unknown: ${e?.message ?? e}`); }
    }
    return pythonCmd();
  }

  async run(uri?: vscode.Uri) {
    const file = (uri ?? vscode.window.activeTextEditor?.document.uri)?.fsPath;
    if (!file || !file.endsWith('.py')) { vscode.window.showWarningMessage('Open a Streamlit .py file.'); return; }
    await vscode.window.activeTextEditor?.document.save();
    const prev = this.running.get(file);
    if (prev) {
      vscode.commands.executeCommand('simpleBrowser.show', `http://localhost:${prev.port}`);
      return;
    }
    const py = await this.python();
    const port = await freePort(8501);
    const term = vscode.window.createTerminal({ name: `Streamlit: ${path.basename(file)}`, cwd: path.dirname(file) });
    const q = (s: string) => (process.platform === 'win32' ? `& "${s}"` : `"${s}"`);
    term.sendText(`${q(py)} -m streamlit run "${file}" --server.headless true --server.runOnSave true --server.port ${port} --browser.gatherUsageStats false`);
    this.running.set(file, { term, port });
    this.log(`streamlit ${file} on ${port} with ${py}`);
    // give the server a moment, then open the preview beside the code
    await this.waitForPort(port, 30000);
    vscode.commands.executeCommand('simpleBrowser.show', `http://localhost:${port}`);
  }

  private waitForPort(port: number, ms: number): Promise<void> {
    const until = Date.now() + ms;
    return new Promise(resolve => {
      const tryOnce = () => {
        const s = net.connect(port, '127.0.0.1');
        s.once('connect', () => { s.destroy(); resolve(); });
        s.once('error', () => { s.destroy(); Date.now() > until ? resolve() : setTimeout(tryOnce, 500); });
      };
      tryOnce();
    });
  }

  private async fromNotebook() {
    const ed = vscode.window.activeNotebookEditor;
    if (!ed) { vscode.window.showWarningMessage('Open a notebook.'); return; }
    const nb = ed.notebook;
    const stem = path.basename(nb.uri.fsPath, '.ipynb');
    const cells = nb.getCells().map(c => ({ kind: c.kind === vscode.NotebookCellKind.Markup ? 'markdown' : 'code', source: c.document.getText() }));
    try {
      const app = await runLocalPython(this.ctx.asAbsolutePath('python/nb_to_streamlit.py'), { title: stem, cells });
      const folder = vscode.workspace.getWorkspaceFolder(nb.uri)?.uri.fsPath ?? path.dirname(nb.uri.fsPath);
      const dir = path.join(folder, 'apps');
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, `${stem}_app.py`);
      if (fs.existsSync(file)) {
        const ok = await vscode.window.showWarningMessage(`apps/${stem}_app.py exists. Overwrite?`, { modal: true }, 'Overwrite');
        if (ok !== 'Overwrite') { return; }
      }
      fs.writeFileSync(file, app);
      const doc = await vscode.window.showTextDocument(vscode.Uri.file(file), { viewColumn: vscode.ViewColumn.One });
      await this.run(doc.document.uri);
    } catch (e: any) {
      vscode.window.showErrorMessage(`Conversion failed: ${e?.message ?? e}`);
    }
  }
}
