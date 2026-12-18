import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import { marked } from 'marked';
import { pngBytes } from './dataContext';

const esc = (s: string) => s.replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]!));
const HIDE = new Set(['hide', 'remove-cell', 'remove_cell', 'no-report']);

/** Notebook -> standalone HTML report for people who don't read code. */
export class Report {
  constructor(private ctx: vscode.ExtensionContext) {}

  register() {
    const c = this.ctx.subscriptions;
    c.push(vscode.commands.registerCommand('dataCombine.exportReport', () => this.export()));
    c.push(vscode.commands.registerCommand('dataCombine.askSummary', async () => {
      const ed = vscode.window.activeNotebookEditor;
      if (!ed) { return; }
      const rel = vscode.workspace.asRelativePath(ed.notebook.uri);
      await vscode.env.clipboard.writeText(
        `Read ${rel} with the data-combine tools (notebook_outline, get_cell_output for every cell with output). ` +
        `Then insert a markdown cell at the very top with an executive summary for managers: the question, 3-5 key findings ` +
        `with the actual numbers and confidence intervals, what is NOT supported by the data, and a recommendation. ` +
        `No code talk. If any cell is stale, say so instead of using its output.`);
      vscode.window.setStatusBarMessage('$(check) Prompt for an executive summary copied — paste it into the Claude chat', 6000);
    }));
  }

  private async export() {
    const ed = vscode.window.activeNotebookEditor;
    if (!ed) { vscode.window.showWarningMessage('Open a notebook.'); return; }
    const nb = ed.notebook;
    const withCode = await vscode.window.showQuickPick(['Without code', 'With collapsible code'], { placeHolder: 'Report style' });
    if (!withCode) { return; }
    const showCode = withCode.startsWith('With');
    const dec = new TextDecoder();
    const title = path.basename(nb.uri.fsPath, '.ipynb');
    let usesPlotly = false;
    let plotN = 0;
    const parts: string[] = [];

    for (const cell of nb.getCells()) {
      const src = cell.document.getText();
      const tags: string[] = cell.metadata?.tags ?? cell.metadata?.metadata?.tags ?? [];
      const firstLine = (src.split('\n')[0] ?? '').trim().toLowerCase();
      if (tags.some(t => HIDE.has(t)) || firstLine === '# hide' || firstLine === '# no-report') { continue; }
      if (cell.kind === vscode.NotebookCellKind.Markup) { parts.push(`<section class="md">${marked.parse(src)}</section>`); continue; }

      const outs: string[] = [];
      for (const o of cell.outputs) {
        const pick = (m: string) => o.items.find(i => i.mime === m);
        const plotly = pick('application/vnd.plotly.v1+json');
        const png = pick('image/png');
        const svg = pick('image/svg+xml');
        const html = pick('text/html');
        const err = pick('application/vnd.code.notebook.error');
        const plain = pick('text/plain') ?? pick('application/vnd.code.notebook.stdout');
        if (plotly) {
          usesPlotly = true;
          const id = `plot${++plotN}`;
          outs.push(`<div id="${id}" class="plot"></div><script>Plotly.newPlot(${JSON.stringify(id)}, ...(f => [f.data, f.layout || {}, {responsive: true, displaylogo: false}])(${dec.decode(plotly.data).replace(/</g, '\\u003c')}));</script>`);
        } else if (png) {
          outs.push(`<img src="data:image/png;base64,${Buffer.from(pngBytes(png.data)).toString('base64')}">`);
        } else if (svg) {
          outs.push(`<div class="svg">${dec.decode(svg.data)}</div>`);
        } else if (html) {
          outs.push(`<div class="html">${dec.decode(html.data)}</div>`);
        } else if (err) {
          continue;   // errors don't belong in a report
        } else if (plain) {
          outs.push(`<pre>${esc(dec.decode(plain.data))}</pre>`);
        }
      }
      if (!outs.length && !showCode) { continue; }
      const code = showCode ? `<details><summary>code</summary><pre class="code">${esc(src)}</pre></details>` : '';
      parts.push(`<section class="cell">${code}${outs.join('\n')}</section>`);
    }

    const doc = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title>
${usesPlotly ? '<script src="https://cdn.plot.ly/plotly-2.35.2.min.js"></script>' : ''}
<style>
 body{font:16px/1.55 -apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;color:#1f2328;max-width:980px;margin:40px auto;padding:0 24px}
 h1,h2,h3{line-height:1.25} .meta{color:#6e7781;font-size:13px;margin-bottom:32px}
 section{margin:18px 0} img,.svg svg{max-width:100%} pre{background:#f6f8fa;padding:10px;border-radius:6px;overflow:auto;font-size:13px}
 .html{overflow:auto} table{border-collapse:collapse;font-size:13px} th,td{border-bottom:1px solid #d0d7de;padding:4px 10px;text-align:right}
 th:first-child,td:first-child{text-align:left} details summary{cursor:pointer;color:#6e7781;font-size:13px} .plot{min-height:420px}
 @media print{details{display:none} body{margin:0}}
</style></head><body>
<div class="meta">${esc(vscode.workspace.asRelativePath(nb.uri))} · ${new Date().toLocaleString()}</div>
${parts.join('\n')}
</body></html>`;

    const folder = vscode.workspace.getWorkspaceFolder(nb.uri)?.uri.fsPath ?? path.dirname(nb.uri.fsPath);
    const outDir = path.join(folder, 'reports');
    fs.mkdirSync(outDir, { recursive: true });
    const file = path.join(outDir, `${title}.html`);
    fs.writeFileSync(file, doc);
    const open = await vscode.window.showInformationMessage(`Report saved: reports/${title}.html`, 'Open in browser', 'Reveal');
    if (open === 'Open in browser') { vscode.env.openExternal(vscode.Uri.file(file)); }
    if (open === 'Reveal') { vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(file)); }
  }
}
