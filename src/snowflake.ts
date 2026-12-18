import * as vscode from 'vscode';
import * as crypto from 'crypto';
import { Kernel } from './kernel';
import { copyMention, folderOf, writeContextFile } from './dataContext';

export interface QueryResult {
  rows: number; columns: { name: string; dtype: string }[];
  preview: { columns: string[]; data: unknown[][] }; elapsed: number; query_id: string; var: string | null;
}
export interface ColumnInfo { name: string; type: string; nullable: boolean; comment: string | null; }

type Node =
  | { kind: 'msg'; label: string }
  | { kind: 'db'; db: string }
  | { kind: 'schema'; db: string; schema: string }
  | { kind: 'object'; db: string; schema: string; name: string; type: string }
  | { kind: 'column'; col: ColumnInfo };

const fq = (n: { db: string; schema: string; name: string }) => `${n.db}.${n.schema}.${n.name}`;

/** Snowflake via the notebook kernel (snowflake-connector-python + ~/.snowflake/connections.toml). */
export class Snowflake implements vscode.TreeDataProvider<Node> {
  private emitter = new vscode.EventEmitter<Node | undefined>();
  readonly onDidChangeTreeData = this.emitter.event;
  private lastNb: vscode.NotebookDocument | undefined;
  private panel: vscode.WebviewPanel | undefined;

  constructor(private ctx: vscode.ExtensionContext, private kernel: Kernel, private log: (m: string) => void) {}

  register() {
    const c = this.ctx.subscriptions;
    const track = () => { const nb = this.kernel.activeNotebook(); if (nb) { this.lastNb = nb; } };
    track();
    c.push(vscode.window.onDidChangeActiveNotebookEditor(track));
    c.push(vscode.window.registerTreeDataProvider('dataCombine.snowflake', this));
    const cmd = (id: string, fn: (...a: any[]) => any) => c.push(vscode.commands.registerCommand(id, fn));
    cmd('dataCombine.sf.refresh', () => this.emitter.fire(undefined));
    cmd('dataCombine.sf.runSql', () => this.runFromEditor());
    cmd('dataCombine.sf.history', () => this.history());
    cmd('dataCombine.sf.preview', (n: Node) => n.kind === 'object' &&
      this.runAndShow(`SELECT * FROM ${fq(n)} LIMIT 1000`, this.varName(n.name)));
    cmd('dataCombine.sf.copyName', (n: Node) => n.kind === 'object' && vscode.env.clipboard.writeText(fq(n)));
    cmd('dataCombine.sf.insertSelect', (n: Node) => {
      if (n.kind !== 'object') { return; }
      const ed = vscode.window.activeTextEditor;
      if (ed) { ed.insertSnippet(new vscode.SnippetString(`SELECT *\nFROM ${fq(n)}\nLIMIT \${1:100};`)); }
    });
    cmd('dataCombine.sf.sendSchema', async (n: Node) => {
      if (n.kind !== 'object') { return; }
      try {
        const cols = await this.columns(n.db, n.schema, n.name);
        const md = [`# Snowflake ${n.type?.toLowerCase() ?? 'table'} \`${fq(n)}\``, '', '| column | type | nullable | comment |', '|---|---|---|---|',
          ...cols.map(x => `| ${x.name} | ${x.type} | ${x.nullable ? 'yes' : 'no'} | ${x.comment ?? ''} |`)].join('\n') + '\n';
        const folder = this.lastNb ? folderOf(this.lastNb.uri) : vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
        if (folder) { await copyMention(writeContextFile(folder, `sf.${fq(n)}.md`, md), `Schema of ${n.name}`); }
      } catch (e: any) { vscode.window.showErrorMessage(`Snowflake: ${e?.message ?? e}`); }
    });
  }

  private nb(): vscode.NotebookDocument {
    const nb = this.kernel.activeNotebook() ?? this.lastNb;
    if (!nb) { throw new Error('Open a notebook with a running kernel: Snowflake queries run in its Python.'); }
    this.lastNb = nb;
    return nb;
  }

  private connection(): string {
    return vscode.workspace.getConfiguration('dataCombine').get<string>('snowflakeConnection', '');
  }

  private async call<T>(params: Record<string, unknown>): Promise<T> {
    const r = await this.kernel.runScript<any>(this.nb(), 'kernel_sql.py', { connection: this.connection(), ...params });
    if (r && typeof r === 'object' && !Array.isArray(r) && r.error) {
      const msg: string = r.error;
      if (msg.includes("No module named 'snowflake'")) {
        throw new Error('snowflake-connector-python is not installed in this kernel. Run "Data Combine: Install packages into the kernel".');
      }
      throw new Error(msg);
    }
    return r as T;
  }

  query(sql: string, varName: string | null, limit = 100): Promise<QueryResult> {
    return this.call<QueryResult>({ action: 'query', sql, var: varName, limit });
  }
  databases() { return this.call<string[]>({ action: 'databases' }); }
  schemas(db: string) { return this.call<string[]>({ action: 'schemas', db }); }
  objects(db: string, schema: string) { return this.call<{ name: string; kind: string }[]>({ action: 'objects', db, schema }); }
  columns(db: string, schema: string, table: string) { return this.call<ColumnInfo[]>({ action: 'columns', db, schema, table }); }

  // ----- tree -----

  getTreeItem(n: Node): vscode.TreeItem {
    const C = vscode.TreeItemCollapsibleState.Collapsed;
    switch (n.kind) {
      case 'msg': return new vscode.TreeItem(n.label);
      case 'db': return Object.assign(new vscode.TreeItem(n.db, C), { iconPath: new vscode.ThemeIcon('database'), contextValue: 'sfDb' });
      case 'schema': return Object.assign(new vscode.TreeItem(n.schema, C), { iconPath: new vscode.ThemeIcon('symbol-namespace'), contextValue: 'sfSchema' });
      case 'object': return Object.assign(new vscode.TreeItem(n.name, C), {
        iconPath: new vscode.ThemeIcon(n.type === 'VIEW' ? 'eye' : 'table'), contextValue: 'sfObject', description: n.type?.toLowerCase(),
        tooltip: fq(n),
      });
      case 'column': return Object.assign(new vscode.TreeItem(n.col.name), {
        iconPath: new vscode.ThemeIcon('symbol-field'), description: n.col.type, tooltip: n.col.comment ?? undefined,
      });
    }
  }

  async getChildren(n?: Node): Promise<Node[]> {
    try {
      if (!n) { return (await this.databases()).map(db => ({ kind: 'db', db })); }
      if (n.kind === 'db') { return (await this.schemas(n.db)).map(schema => ({ kind: 'schema', db: n.db, schema })); }
      if (n.kind === 'schema') {
        return (await this.objects(n.db, n.schema)).map(o => ({ kind: 'object', db: n.db, schema: n.schema, name: o.name, type: o.kind }));
      }
      if (n.kind === 'object') { return (await this.columns(n.db, n.schema, n.name)).map(col => ({ kind: 'column', col })); }
    } catch (e: any) {
      return [{ kind: 'msg', label: `⚠ ${e?.message ?? e}` }];
    }
    return [];
  }

  // ----- running SQL -----

  private varName(base: string): string {
    const v = base.toLowerCase().replace(/[^a-z0-9_]/g, '_').replace(/^(\d)/, '_$1');
    return v || 'sql_df';
  }

  /** Selection, or the statement under the cursor (between semicolons), of the active .sql editor. */
  private currentSql(ed: vscode.TextEditor): string {
    if (!ed.selection.isEmpty) { return ed.document.getText(ed.selection); }
    const text = ed.document.getText();
    const off = ed.document.offsetAt(ed.selection.active);
    const start = text.lastIndexOf(';', off - 1) + 1;
    let end = text.indexOf(';', off);
    if (end < 0) { end = text.length; }
    return text.slice(start, end);
  }

  private async runFromEditor() {
    const ed = vscode.window.activeTextEditor;
    if (!ed) { return; }
    const sql = this.currentSql(ed).trim();
    if (!sql) { return; }
    const v = vscode.workspace.getConfiguration('dataCombine').get<string>('sqlResultVariable', 'sql_df');
    await this.runAndShow(sql, v);
  }

  async runAndShow(sql: string, varName: string) {
    try {
      const r = await vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: 'Snowflake: running query…' },
        () => this.query(sql, varName, 200));
      this.remember(sql, r);
      this.show(sql, r);
    } catch (e: any) {
      vscode.window.showErrorMessage(`Snowflake: ${e?.message ?? e}`);
    }
  }

  private remember(sql: string, r: QueryResult) {
    const hist = this.ctx.workspaceState.get<{ sql: string; t: number; rows: number }[]>('sqlHistory', []);
    const next = [{ sql, t: Date.now(), rows: r.rows }, ...hist.filter(x => x.sql !== sql)].slice(0, 100);
    this.ctx.workspaceState.update('sqlHistory', next);
  }

  private async history() {
    const hist = this.ctx.workspaceState.get<{ sql: string; t: number; rows: number }[]>('sqlHistory', []);
    if (!hist.length) { vscode.window.showInformationMessage('No queries yet.'); return; }
    const pick = await vscode.window.showQuickPick(hist.map(x => ({
      label: x.sql.replace(/\s+/g, ' ').slice(0, 120), description: `${new Date(x.t).toLocaleString()} · ${x.rows} rows`, sql: x.sql,
    })), { placeHolder: 'Query history — pick to open', matchOnDescription: true });
    if (pick) {
      const doc = await vscode.workspace.openTextDocument({ language: 'sql', content: pick.sql });
      vscode.window.showTextDocument(doc);
    }
  }

  private show(sql: string, r: QueryResult) {
    if (!this.panel) {
      this.panel = vscode.window.createWebviewPanel('dataCombine.sql', 'Query result', { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true },
        { enableScripts: true });
      this.panel.onDidDispose(() => (this.panel = undefined));
    }
    const nonce = crypto.randomBytes(16).toString('hex');
    const data = JSON.stringify({ sql, r }).replace(/</g, '\\u003c');
    this.panel.webview.html = `<!DOCTYPE html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';">
<style>body{font-family:var(--vscode-font-family);color:var(--vscode-foreground);padding:10px}
.meta{opacity:.8;font-size:12px;margin-bottom:8px} pre{white-space:pre-wrap;opacity:.7;font-size:12px;max-height:80px;overflow:auto}
input{background:var(--vscode-input-background);color:var(--vscode-input-foreground);border:1px solid var(--vscode-input-border,transparent);padding:4px;width:260px;margin-bottom:6px}
table{border-collapse:collapse;font-size:12px} th{position:sticky;top:0;background:var(--vscode-editor-background);cursor:pointer}
td,th{border-bottom:1px solid var(--vscode-panel-border);padding:3px 8px;white-space:nowrap;max-width:360px;overflow:hidden;text-overflow:ellipsis}
td.n{text-align:right;font-variant-numeric:tabular-nums} .wrap{overflow:auto;max-height:calc(100vh - 160px)}</style></head><body>
<div class="meta" id="meta"></div><pre id="sql"></pre><input id="q" placeholder="filter rows…"><div class="wrap"><table id="t"></table></div>
<script nonce="${nonce}">
const {sql, r} = ${data};
document.getElementById('sql').textContent = sql;
document.getElementById('meta').textContent = r.rows + ' rows · ' + r.elapsed.toFixed(2) + ' s' + (r.var ? ' · full result in kernel variable ' + r.var : '') +
  (r.rows > r.preview.data.length ? ' · showing first ' + r.preview.data.length : '') + ' · query id ' + r.query_id;
let rows = r.preview.data, sortCol = -1, asc = true;
const isNum = v => typeof v === 'number';
function draw(){
  const f = document.getElementById('q').value.toLowerCase();
  const t = document.getElementById('t'); t.innerHTML = '';
  const hr = t.insertRow(); r.preview.columns.forEach((c,i) => { const th = document.createElement('th'); th.textContent = c + (i===sortCol?(asc?' ▲':' ▼'):''); th.onclick = () => { asc = sortCol===i ? !asc : true; sortCol = i; draw(); }; hr.appendChild(th); });
  let view = rows.filter(row => !f || row.some(v => String(v).toLowerCase().includes(f)));
  if (sortCol >= 0) view = [...view].sort((a,b) => { const x=a[sortCol], y=b[sortCol]; const c = x==null?1:y==null?-1:(isNum(x)&&isNum(y)?x-y:String(x).localeCompare(String(y))); return asc?c:-c; });
  for (const row of view) { const tr = t.insertRow(); row.forEach(v => { const td = tr.insertCell(); td.textContent = v==null?'NULL':String(v); if (isNum(v)) td.className='n'; td.title = td.textContent; }); }
}
document.getElementById('q').oninput = draw; draw();
</script></body></html>`;
    this.panel.reveal(vscode.ViewColumn.Beside, true);
  }
}
