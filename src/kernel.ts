import * as vscode from 'vscode';
import * as fs from 'fs';

// Minimal typings for the public Jupyter extension kernel API (ms-toolsai.jupyter).
interface OutputItem { mime: string; data: Uint8Array; }
interface KernelOutput { items: OutputItem[]; }
interface JupyterKernel {
  readonly status: string;
  readonly language: string;
  executeCode(code: string, token: vscode.CancellationToken): AsyncIterable<KernelOutput>;
}
interface JupyterApi { kernels: { getKernel(uri: vscode.Uri): Thenable<JupyterKernel | undefined> } }

const STDOUT = 'application/vnd.code.notebook.stdout';
const ERROR = 'application/vnd.code.notebook.error';
const dec = new TextDecoder();

export class Kernel {
  constructor(private ctx: vscode.ExtensionContext) {}

  private async api(): Promise<JupyterApi> {
    const ext = vscode.extensions.getExtension<JupyterApi>('ms-toolsai.jupyter');
    if (!ext) { throw new Error('Jupyter extension (ms-toolsai.jupyter) is not installed.'); }
    return ext.isActive ? ext.exports : ext.activate();
  }

  /** The notebook to work with: the active one, else the only open one. */
  activeNotebook(): vscode.NotebookDocument | undefined {
    const ed = vscode.window.activeNotebookEditor;
    if (ed) { return ed.notebook; }
    const nbs = vscode.workspace.notebookDocuments.filter(n => n.uri.scheme === 'file');
    return nbs.length === 1 ? nbs[0] : undefined;
  }

  /** Run code in the notebook's kernel, return everything it printed to stdout. */
  async run(nb: vscode.NotebookDocument, code: string, timeoutMs = 120000): Promise<string> {
    const api = await this.api();
    const kernel = await api.kernels.getKernel(nb.uri);
    if (!kernel) { throw new Error('No running kernel for this notebook — run any cell first.'); }
    const cts = new vscode.CancellationTokenSource();
    const timer = setTimeout(() => cts.cancel(), timeoutMs);
    let out = '';
    try {
      for await (const o of kernel.executeCode(code, cts.token)) {
        for (const it of o.items) {
          if (it.mime === STDOUT || it.mime === 'text/plain') { out += dec.decode(it.data); }
          else if (it.mime === ERROR) {
            const e = JSON.parse(dec.decode(it.data));
            throw new Error(`${e.name}: ${e.message}`);
          }
        }
      }
    } finally {
      clearTimeout(timer);
      cts.dispose();
    }
    return out;
  }

  /** Run code and return every output item (text decoded, images base64), for tools that show results. */
  async runOutputs(nb: vscode.NotebookDocument, code: string, timeoutMs = 300000): Promise<{ mime: string; text?: string; b64?: string }[]> {
    const api = await this.api();
    const kernel = await api.kernels.getKernel(nb.uri);
    if (!kernel) { throw new Error('No running kernel for this notebook — run any cell first.'); }
    const cts = new vscode.CancellationTokenSource();
    const timer = setTimeout(() => cts.cancel(), timeoutMs);
    const res: { mime: string; text?: string; b64?: string }[] = [];
    try {
      for await (const o of kernel.executeCode(code, cts.token)) {
        for (const it of o.items) {
          if (it.mime.startsWith('image/') && it.mime !== 'image/svg+xml') {
            const isPng = it.data[0] === 0x89 && it.data[1] === 0x50;
            res.push({ mime: it.mime, b64: isPng ? Buffer.from(it.data).toString('base64') : dec.decode(it.data).trim() });
          } else {
            res.push({ mime: it.mime, text: dec.decode(it.data) });
          }
        }
      }
    } finally {
      clearTimeout(timer);
      cts.dispose();
    }
    return res;
  }

  /** Python interpreter of the notebook's kernel. */
  async executable(nb: vscode.NotebookDocument): Promise<string> {
    return (await this.run(nb, 'import sys; print(sys.executable)', 20000)).trim();
  }

  /** Run one of the bundled python scripts and parse the JSON it prints between <<DC>> markers. */
  async runScript<T>(nb: vscode.NotebookDocument, script: string, params?: unknown): Promise<T> {
    let code = fs.readFileSync(this.ctx.asAbsolutePath(`python/${script}`), 'utf8');
    if (params !== undefined) {
      // a JSON string literal is a valid Python string literal
      code = code.replace('__DC_PARAMS__', `__import__("json").loads(${JSON.stringify(JSON.stringify(params))})`);
    }
    const out = await this.run(nb, code);
    const m = /<<DC>>([\s\S]*)<<DC>>/.exec(out);
    if (!m) { throw new Error('Kernel returned no result.'); }
    return JSON.parse(m[1]) as T;
  }
}
