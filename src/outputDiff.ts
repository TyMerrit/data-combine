import * as vscode from 'vscode';
import * as crypto from 'crypto';
import { diffLines } from 'diff';
import { pngBytes } from './dataContext';

/** One rendered output of a cell, reduced to the richest mime we can show. */
interface Out { mime: string; text?: string; b64?: string; }
interface Snap { time: number; outs: Out[]; sig: string; }

const PRIORITY = [
  'application/vnd.plotly.v1+json', 'image/png', 'image/svg+xml', 'text/html', 'text/markdown',
  'application/vnd.code.notebook.error', 'application/vnd.code.notebook.stdout', 'application/vnd.code.notebook.stderr', 'text/plain',
];
const TEXTUAL = new Set(['application/vnd.code.notebook.stdout', 'application/vnd.code.notebook.stderr', 'text/plain', 'text/markdown']);
const dec = new TextDecoder();

function snapOf(outputs: readonly vscode.NotebookCellOutput[]): Snap {
  const outs: Out[] = [];
  for (const o of outputs) {
    const it = PRIORITY.map(m => o.items.find(i => i.mime === m)).find(Boolean);
    if (!it) { continue; }
    if (it.mime === 'image/png') { outs.push({ mime: it.mime, b64: Buffer.from(pngBytes(it.data)).toString('base64') }); }
    else if (it.mime === 'image/svg+xml') { outs.push({ mime: it.mime, b64: Buffer.from(it.data).toString('base64') }); }
    else { outs.push({ mime: it.mime, text: dec.decode(it.data) }); }
  }
  // merge consecutive stream chunks so stdout diffs line up
  const merged: Out[] = [];
  for (const o of outs) {
    const prev = merged[merged.length - 1];
    if (prev && prev.mime === o.mime && o.mime.endsWith('.stdout')) { prev.text += o.text ?? ''; } else { merged.push({ ...o }); }
  }
  const sig = crypto.createHash('sha1').update(JSON.stringify(merged)).digest('hex');
  return { time: Date.now(), outs: merged, sig };
}

export class OutputDiff implements vscode.NotebookCellStatusBarItemProvider {
  private cur = new Map<string, Snap>();   // key: cell document uri
  private prev = new Map<string, Snap>();
  private emitter = new vscode.EventEmitter<void>();
  readonly onDidChangeCellStatusBarItems = this.emitter.event;
  private panel: vscode.WebviewPanel | undefined;

  constructor(private ctx: vscode.ExtensionContext) {}

  register() {
    const c = this.ctx.subscriptions;
    const seed = (nb: vscode.NotebookDocument) => {
      for (const cell of nb.getCells()) {
        const k = cell.document.uri.toString();
        if (!this.cur.has(k) && cell.outputs.length) { this.cur.set(k, snapOf(cell.outputs)); }
      }
    };
    vscode.workspace.notebookDocuments.forEach(seed);
    c.push(vscode.workspace.onDidOpenNotebookDocument(seed));
    c.push(vscode.workspace.onDidChangeNotebookDocument(e => {
      let changed = false;
      for (const ch of e.cellChanges) {
        if (!ch.executionSummary?.timing?.endTime) { continue; }   // only finished executions
        const k = ch.cell.document.uri.toString();
        const now = snapOf(ch.cell.outputs);
        const old = this.cur.get(k);
        if (old && old.sig !== now.sig && old.outs.length) { this.prev.set(k, old); changed = true; }
        this.cur.set(k, now);
      }
      if (changed) { this.emitter.fire(); }
    }));
    c.push(vscode.notebooks.registerNotebookCellStatusBarItemProvider('*', this));
    c.push(vscode.commands.registerCommand('dataCombine.compareOutput', (k?: string) => {
      if (!k) {
        const ed = vscode.window.activeNotebookEditor;
        if (!ed) { return; }
        k = ed.notebook.cellAt(ed.selection.start).document.uri.toString();
      }
      this.show(k);
    }));
  }

  provideCellStatusBarItems(cell: vscode.NotebookCell): vscode.NotebookCellStatusBarItem[] {
    const k = cell.document.uri.toString();
    if (!this.prev.has(k)) { return []; }
    const it = new vscode.NotebookCellStatusBarItem('$(diff) Output changed', vscode.NotebookCellStatusBarAlignment.Right);
    it.command = { title: 'Compare with previous run', command: 'dataCombine.compareOutput', arguments: [k] };
    it.tooltip = 'Compare this output with the previous run';
    return [it];
  }

  private show(k: string) {
    const before = this.prev.get(k);
    const after = this.cur.get(k);
    if (!before || !after) { vscode.window.showInformationMessage('No previous output to compare with for this cell.'); return; }
    const cellIdx = this.cellIndex(k);
    if (!this.panel) {
      this.panel = vscode.window.createWebviewPanel('dataCombine.outputDiff', 'Output diff', vscode.ViewColumn.Beside,
        { enableScripts: true, retainContextWhenHidden: true });
      this.panel.onDidDispose(() => (this.panel = undefined));
    }
    this.panel.title = `Output diff${cellIdx !== undefined ? ` — cell ${cellIdx + 1}` : ''}`;
    this.panel.webview.html = this.html(before, after);
    this.panel.reveal(vscode.ViewColumn.Beside, true);
  }

  private cellIndex(k: string): number | undefined {
    for (const nb of vscode.workspace.notebookDocuments) {
      const c = nb.getCells().find(x => x.document.uri.toString() === k);
      if (c) { return c.index; }
    }
    return undefined;
  }

  private html(before: Snap, after: Snap): string {
    // line diffs for textual outputs at the same position
    const n = Math.max(before.outs.length, after.outs.length);
    const pairs: { left?: any; right?: any }[] = [];
    for (let i = 0; i < n; i++) {
      const a = before.outs[i];
      const b = after.outs[i];
      if (a && b && TEXTUAL.has(a.mime) && TEXTUAL.has(b.mime)) {
        const left: { t: string; m: boolean }[] = [];
        const right: { t: string; m: boolean }[] = [];
        for (const p of diffLines(a.text ?? '', b.text ?? '')) {
          if (!p.added) { left.push({ t: p.value, m: !!p.removed }); }
          if (!p.removed) { right.push({ t: p.value, m: !!p.added }); }
        }
        pairs.push({ left: { mime: 'diff', parts: left }, right: { mime: 'diff', parts: right } });
      } else {
        pairs.push({ left: a, right: b });
      }
    }
    const nonce = crypto.randomBytes(16).toString('hex');
    const data = JSON.stringify({ pairs, tBefore: before.time, tAfter: after.time }).replace(/</g, '\\u003c');
    return `<!DOCTYPE html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'nonce-${nonce}' https://cdn.plot.ly;">
<style>
 body{font-family:var(--vscode-font-family);color:var(--vscode-foreground);margin:0;padding:12px}
 .grid{display:grid;grid-template-columns:1fr 1fr;gap:12px}
 h3{margin:0 0 8px;font-weight:600}
 .cell{border:1px solid var(--vscode-panel-border);border-radius:6px;padding:8px;overflow:auto;margin-bottom:12px;min-height:24px}
 pre{margin:0;font-family:var(--vscode-editor-font-family);font-size:var(--vscode-editor-font-size);white-space:pre-wrap}
 .del{background:rgba(248,81,73,.22)} .add{background:rgba(46,160,67,.22)}
 .chg{background:rgba(210,153,34,.35)!important;outline:1px solid rgba(210,153,34,.8)}
 .err{color:var(--vscode-errorForeground)} .empty{opacity:.5;font-style:italic}
 table{border-collapse:collapse;font-size:12px} td,th{border:1px solid var(--vscode-panel-border);padding:2px 6px;text-align:right}
 img{max-width:100%;background:#fff}
</style></head><body>
<div class="grid"><h3>Before <small id="tb"></small></h3><h3>After <small id="ta"></small></h3></div>
<div id="root" class="grid"></div>
<script nonce="${nonce}" src="https://cdn.plot.ly/plotly-2.35.2.min.js"></script>
<script nonce="${nonce}">
const D = ${data};
const fmt = t => new Date(t).toLocaleTimeString();
document.getElementById('tb').textContent = fmt(D.tBefore);
document.getElementById('ta').textContent = fmt(D.tAfter);
const root = document.getElementById('root');
function render(o){
  const box = document.createElement('div'); box.className='cell';
  if(!o){ box.innerHTML='<span class="empty">no output</span>'; return box; }
  const m=o.mime;
  if(m==='diff'){ const pre=document.createElement('pre');
    for(const p of o.parts){ const s=document.createElement('span'); s.textContent=p.t; pre.appendChild(s); s.dataset.m=p.m?'1':''; }
    box.appendChild(pre); }
  else if(m==='image/png'){ const i=new Image(); i.src='data:image/png;base64,'+o.b64; box.appendChild(i); }
  else if(m==='image/svg+xml'){ const i=new Image(); i.src='data:image/svg+xml;base64,'+o.b64; box.appendChild(i); }
  else if(m==='text/html'){ const d=document.createElement('div'); d.innerHTML=o.text; box.appendChild(d); }
  else if(m==='application/vnd.plotly.v1+json'){ const d=document.createElement('div'); box.appendChild(d);
    try{ const f=JSON.parse(o.text); setTimeout(()=>{ if(window.Plotly) Plotly.newPlot(d,f.data,f.layout||{},{responsive:true}); else d.textContent='(plotly.js could not load — no internet?)'; },0);}catch(e){ d.textContent=o.text; } }
  else if(m==='application/vnd.code.notebook.error'){ const pre=document.createElement('pre'); pre.className='err';
    try{ const e=JSON.parse(o.text); pre.textContent=e.name+': '+e.message+'\\n'+(e.stack||'').replace(/\\x1b\\[[0-9;]*m/g,''); }catch(_){ pre.textContent=o.text; } box.appendChild(pre); }
  else { const pre=document.createElement('pre'); pre.textContent=o.text||''; box.appendChild(pre); }
  return box;
}
for(const p of D.pairs){
  const l=render(p.left), r=render(p.right);
  l.querySelectorAll('span[data-m="1"]').forEach(s=>s.className='del');
  r.querySelectorAll('span[data-m="1"]').forEach(s=>s.className='add');
  root.appendChild(l); root.appendChild(r);
  // highlight changed table cells (same position in the k-th table on both sides)
  const lt=l.querySelectorAll('table'), rt=r.querySelectorAll('table');
  for(let k=0;k<Math.min(lt.length,rt.length);k++){
    const lr=lt[k].querySelectorAll('tr'), rr=rt[k].querySelectorAll('tr');
    for(let i=0;i<Math.max(lr.length,rr.length);i++){
      const lc=lr[i]?lr[i].children:[], rc=rr[i]?rr[i].children:[];
      for(let j=0;j<Math.max(lc.length,rc.length);j++){
        const a=lc[j], b=rc[j];
        if(!a||!b||a.textContent.trim()!==b.textContent.trim()){ if(a)a.classList.add('chg'); if(b)b.classList.add('chg'); }
      }
    }
  }
}
</script></body></html>`;
  }
}
