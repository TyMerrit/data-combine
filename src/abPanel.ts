import * as vscode from 'vscode';
import * as crypto from 'crypto';
import { Kernel } from './kernel';
import { DataContext, VarInfo, copyMention, folderOf, writeContextFile } from './dataContext';

interface AbParams { df: string; variant: string; metric: string; covariate: string | null; control: string | null; weights: number[] | null; alpha: number; }

const pct = (x: number | null | undefined) => (x === null || x === undefined ? '—' : `${(x * 100).toFixed(2)}%`);
const num = (x: number | null | undefined) => (x === null || x === undefined ? '—' : Math.abs(x) >= 1e4 ? x.toExponential(3) : x.toPrecision(4));
const pv = (p: number | null | undefined) => (p === null || p === undefined ? '—' : p < 1e-4 ? p.toExponential(1) : p.toFixed(4));

export function abMarkdown(p: AbParams, r: any): string {
  const L = [`# A/B test: \`${p.metric}\` by \`${p.variant}\` in \`${p.df}\``, '',
    `${r.test}, α = ${r.alpha}, control = **${r.control}**, rows used ${r.rows_used} (dropped NA: ${r.rows_dropped_na})`, '',
    `**SRM check:** χ² = ${num(r.srm.chi2)}, p = ${pv(r.srm.p)}${r.srm.p < 0.001 ? ' — **sample ratio mismatch, don\'t trust the results**' : ''}`, '',
    '| group | n | mean | sd |', '|---|---|---|---|',
    ...r.group_stats.map((g: any) => `| ${g.group} | ${g.n} | ${num(g.mean)} | ${num(g.sd)} |`), '',
    '| vs control | diff | CI | relative | rel. CI | p |', '|---|---|---|---|---|---|',
    ...r.comparisons.map((c: any) => `| ${c.group} | ${num(c.diff)} | [${num(c.ci[0])}, ${num(c.ci[1])}] | ${pct(c.rel)} | ${c.rel_ci ? `[${pct(c.rel_ci[0])}, ${pct(c.rel_ci[1])}]` : '—'} | ${pv(c.p)} |`)];
  if (r.cuped) {
    L.push('', `**CUPED** on \`${p.covariate}\`: θ = ${num(r.cuped.theta)}, variance reduction ${pct(r.cuped.variance_reduction)}`, '',
      '| vs control | diff | CI | p |', '|---|---|---|---|',
      ...r.cuped.comparisons.map((c: any) => `| ${c.group} | ${num(c.diff)} | [${num(c.ci[0])}, ${num(c.ci[1])}] | ${pv(c.p)} |`));
  }
  return L.join('\n') + '\n';
}

export class AbPanel {
  private panel: vscode.WebviewPanel | undefined;
  private nb: vscode.NotebookDocument | undefined;
  private lastParams: AbParams | undefined;
  private lastResult: any;

  constructor(private ctx: vscode.ExtensionContext, private kernel: Kernel, private data: DataContext) {}

  register() {
    this.ctx.subscriptions.push(vscode.commands.registerCommand('dataCombine.abPanel', () => this.open()));
  }

  private async open() {
    const nb = this.kernel.activeNotebook();
    if (!nb) { vscode.window.showWarningMessage('Open the notebook with your experiment data (kernel running).'); return; }
    this.nb = nb;
    if (!this.panel) {
      this.panel = vscode.window.createWebviewPanel('dataCombine.ab', 'A/B test', vscode.ViewColumn.Beside,
        { enableScripts: true, retainContextWhenHidden: true });
      this.panel.onDidDispose(() => (this.panel = undefined));
      this.panel.webview.onDidReceiveMessage(m => this.onMessage(m));
      this.panel.webview.html = this.html();
    }
    this.panel.reveal(vscode.ViewColumn.Beside);
    await this.loadFrames();
  }

  private async loadFrames() {
    if (!this.nb || !this.panel) { return; }
    try {
      await this.data.snapshot(this.nb);
      const frames = this.data.last.filter((v: VarInfo) => v.kind.endsWith('DataFrame'))
        .map(v => ({ name: v.name, shape: v.shape, columns: (v.columns ?? []).map(c => ({ name: c.name, dtype: c.dtype, nunique: c.nunique })) }));
      this.panel.webview.postMessage({ type: 'frames', frames, notebook: vscode.workspace.asRelativePath(this.nb.uri) });
    } catch (e: any) {
      this.panel.webview.postMessage({ type: 'error', message: e?.message ?? String(e) });
    }
  }

  private async onMessage(m: any) {
    if (!this.panel || !this.nb) { return; }
    if (m.type === 'reload') { return this.loadFrames(); }
    if (m.type === 'run') {
      const p = m.params as AbParams;
      try {
        const r = await this.kernel.runScript<any>(this.nb, 'kernel_ab.py', p);
        if (r.error) { throw new Error(r.error); }
        this.lastParams = p;
        this.lastResult = r;
        this.panel.webview.postMessage({ type: 'result', result: r });
      } catch (e: any) {
        this.panel.webview.postMessage({ type: 'error', message: e?.message ?? String(e) });
      }
    }
    if ((m.type === 'copy' || m.type === 'send') && this.lastParams && this.lastResult) {
      const md = abMarkdown(this.lastParams, this.lastResult);
      if (m.type === 'copy') { await vscode.env.clipboard.writeText(md); vscode.window.setStatusBarMessage('$(check) A/B result copied as markdown', 4000); }
      else {
        const folder = folderOf(this.nb.uri);
        if (folder) { await copyMention(writeContextFile(folder, `ab-${this.lastParams.metric}.md`, md), 'A/B result'); }
      }
    }
  }

  private html(): string {
    const nonce = crypto.randomBytes(16).toString('hex');
    return `<!DOCTYPE html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; script-src 'nonce-${nonce}' https://cdn.plot.ly;">
<style>
 body{font-family:var(--vscode-font-family);color:var(--vscode-foreground);padding:12px;max-width:1100px}
 .form{display:grid;grid-template-columns:repeat(4,minmax(140px,1fr));gap:8px 12px;align-items:end;margin-bottom:12px}
 label{display:flex;flex-direction:column;font-size:12px;gap:3px;opacity:.9}
 select,input{background:var(--vscode-input-background);color:var(--vscode-input-foreground);border:1px solid var(--vscode-input-border,transparent);padding:4px;border-radius:3px}
 button{background:var(--vscode-button-background);color:var(--vscode-button-foreground);border:0;padding:6px 12px;border-radius:3px;cursor:pointer}
 button.sec{background:var(--vscode-button-secondaryBackground);color:var(--vscode-button-secondaryForeground)}
 table{border-collapse:collapse;margin:8px 0 16px;font-size:13px} td,th{border-bottom:1px solid var(--vscode-panel-border);padding:4px 10px;text-align:right} th:first-child,td:first-child{text-align:left}
 .banner{padding:8px 10px;border-radius:4px;margin:8px 0} .bad{background:rgba(248,81,73,.2)} .ok{background:rgba(46,160,67,.15)}
 .sig{color:#3fb950;font-weight:600} .muted{opacity:.7;font-size:12px} .err{color:var(--vscode-errorForeground);white-space:pre-wrap}
 #hist{height:320px}
</style></head><body>
<div class="muted" id="nb">Loading dataframes from the kernel…</div>
<div class="form">
 <label>DataFrame<select id="df"></select></label>
 <label>Variant column<select id="variant"></select></label>
 <label>Metric<select id="metric"></select></label>
 <label>CUPED covariate (pre-period)<select id="cov"></select></label>
 <label>Control group (empty = first)<input id="control" placeholder="e.g. A or 0"></label>
 <label>Expected split<input id="weights" placeholder="equal, or 50/50, 90/10"></label>
 <label>α<input id="alpha" value="0.05"></label>
 <div style="display:flex;gap:6px"><button id="run">Run</button><button class="sec" id="reload" title="Re-read dataframes from the kernel">↻</button></div>
</div>
<div id="out"></div>
<script nonce="${nonce}" src="https://cdn.plot.ly/plotly-2.35.2.min.js"></script>
<script nonce="${nonce}">
const vs = acquireVsCodeApi();
let frames = [];
const $ = id => document.getElementById(id);
const opt = (v, t) => { const o=document.createElement('option'); o.value=v; o.textContent=t??v; return o; };
function fillCols(){
  const f = frames.find(x=>x.name===$('df').value); const cols = f?f.columns:[];
  for (const id of ['variant','metric','cov']) { const s=$(id), prev=s.value; s.innerHTML=''; if(id==='cov') s.appendChild(opt('','— none —'));
    for (const c of cols) s.appendChild(opt(c.name, c.name+'  ·  '+c.dtype+(c.nunique!=null?'  ·  '+c.nunique+' uniq':'')));
    if ([...s.options].some(o=>o.value===prev)) s.value=prev; }
  // guesses: variant = low-cardinality column, metric = numeric
  if (!$('variant').dataset.touched) { const v=cols.find(c=>c.nunique!=null&&c.nunique>=2&&c.nunique<=6); if(v) $('variant').value=v.name; }
  if (!$('metric').dataset.touched) { const m=cols.find(c=>/int|float/.test(c.dtype)&&c.name!==$('variant').value); if(m) $('metric').value=m.name; }
}
$('df').onchange=fillCols; ['variant','metric'].forEach(id=>$(id).onchange=()=>$(id).dataset.touched='1');
$('reload').onclick=()=>vs.postMessage({type:'reload'});
$('run').onclick=()=>{
  const w=$('weights').value.trim(); const weights = w&&w!=='equal' ? w.split(/[\\/:,\\s]+/).map(Number).filter(x=>x>0) : null;
  $('out').innerHTML='<p class="muted">Running in the kernel…</p>';
  vs.postMessage({type:'run', params:{df:$('df').value, variant:$('variant').value, metric:$('metric').value,
    covariate:$('cov').value||null, control:$('control').value.trim()||null, weights, alpha:parseFloat($('alpha').value)||0.05}});
};
const pct=x=>x==null?'—':(x*100).toFixed(2)+'%';
const num=x=>x==null?'—':(Math.abs(x)>=1e4?x.toExponential(3):(+x.toPrecision(4)).toString());
const pv=p=>p==null?'—':(p<1e-4?p.toExponential(1):p.toFixed(4));
function cmpTable(rows, alpha, rel){
  return '<table><tr><th>vs control</th><th>diff</th><th>'+(100*(1-alpha)).toFixed(0)+'% CI</th>'+(rel?'<th>relative</th><th>rel. CI</th>':'')+'<th>p</th></tr>'+
    rows.map(c=>'<tr><td>'+c.group+'</td><td>'+num(c.diff)+'</td><td>['+num(c.ci[0])+', '+num(c.ci[1])+']</td>'+
      (rel?'<td>'+pct(c.rel)+'</td><td>'+(c.rel_ci?'['+pct(c.rel_ci[0])+', '+pct(c.rel_ci[1])+']':'—')+'</td>':'')+
      '<td class="'+(c.p!=null&&c.p<alpha?'sig':'')+'">'+pv(c.p)+'</td></tr>').join('')+'</table>';
}
window.addEventListener('message', ev => {
  const m = ev.data;
  if (m.type==='frames') { frames=m.frames; $('nb').textContent=m.notebook+' — '+frames.length+' dataframe(s) in the kernel';
    const s=$('df'), prev=s.value; s.innerHTML=''; frames.forEach(f=>s.appendChild(opt(f.name, f.name+'  ('+(f.shape||[]).join('×')+')')));
    if (frames.some(f=>f.name===prev)) s.value=prev; fillCols(); }
  if (m.type==='error') { $('out').innerHTML='<p class="err"></p>'; $('out').firstChild.textContent=m.message; }
  if (m.type==='result') {
    const r=m.result, srmBad=r.srm.p!=null&&r.srm.p<0.001;
    let h='<div class="banner '+(srmBad?'bad':'ok')+'"><b>SRM:</b> χ² = '+num(r.srm.chi2)+', p = '+pv(r.srm.p)+
      ' — observed '+r.srm.observed.join(' / ')+' vs expected '+r.srm.expected.map(x=>x.toFixed(0)).join(' / ')+
      (srmBad?' <b>— sample ratio mismatch, results are not trustworthy</b>':'')+'</div>';
    h+='<div class="muted">'+r.test+(r.scipy?'':' (scipy not found: normal approximation)')+' · control = <b>'+r.control+'</b> · rows '+r.rows_used+(r.rows_dropped_na?' (dropped NA: '+r.rows_dropped_na+')':'')+'</div>';
    h+='<table><tr><th>group</th><th>n</th><th>mean</th><th>sd</th><th>se</th></tr>'+r.group_stats.map(g=>'<tr><td>'+g.group+'</td><td>'+g.n+'</td><td>'+num(g.mean)+'</td><td>'+num(g.sd)+'</td><td>'+num(g.se)+'</td></tr>').join('')+'</table>';
    h+=cmpTable(r.comparisons, r.alpha, true);
    if (r.cuped) h+='<h4>CUPED (θ = '+num(r.cuped.theta)+', variance reduction '+pct(r.cuped.variance_reduction)+')</h4>'+cmpTable(r.cuped.comparisons, r.alpha, false);
    h+='<div id="hist"></div><div style="display:flex;gap:6px"><button class="sec" id="copy">Copy as markdown</button><button class="sec" id="send">Send to Claude</button></div>';
    $('out').innerHTML=h;
    $('copy').onclick=()=>vs.postMessage({type:'copy'}); $('send').onclick=()=>vs.postMessage({type:'send'});
    const e=r.hist.edges, mids=e.slice(0,-1).map((x,i)=>(x+e[i+1])/2);
    if (window.Plotly) Plotly.newPlot('hist', r.hist.groups.map(g=>({type:'bar', name:g.group, x:r.binary?['0','1']:mids, y:g.density, opacity:.6})),
      {barmode:'overlay', title:{text:'Distribution by group (share of group)'}, paper_bgcolor:'rgba(0,0,0,0)', plot_bgcolor:'rgba(0,0,0,0)',
       font:{color:getComputedStyle(document.body).color}, margin:{t:40,r:10,b:40,l:50}}, {responsive:true, displaylogo:false});
    else $('hist').textContent='(plotly.js could not load — no internet?)';
  }
});
</script></body></html>`;
  }
}
