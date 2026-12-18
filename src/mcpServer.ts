import * as vscode from 'vscode';
import * as http from 'http';
import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import { Kernel } from './kernel';
import { DataContext } from './dataContext';
import { Snowflake } from './snowflake';
import { StaleCells } from './staleCells';
import { abMarkdown } from './abPanel';

type Content = { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string };
interface Tool {
  name: string; description: string; inputSchema: any; readOnly: boolean;
  run(args: any): Promise<Content[]>;
}

const SERVER = 'data-combine';
const PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const text = (t: string): Content[] => [{ type: 'text', text: t }];
const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, '');
const MAX_TEXT = 30000;

/**
 * Local MCP server (streamable HTTP, JSON responses) that gives Claude Code tools over the live
 * Jupyter kernels and Snowflake. Bound to 127.0.0.1, bearer-token protected; registered in the
 * workspace's .mcp.json and auto-approved in .claude/settings.local.json.
 */
export class McpServer {
  private server: http.Server | undefined;
  private tools: Tool[] = [];

  constructor(private ctx: vscode.ExtensionContext, private kernel: Kernel, private data: DataContext,
              private sf: Snowflake, private stale: StaleCells, private log: (m: string) => void) {
    this.tools = this.defineTools();
  }

  // ---------- notebooks ----------

  private notebook(name?: string): vscode.NotebookDocument {
    const nbs = vscode.workspace.notebookDocuments.filter(n => n.uri.scheme === 'file');
    if (name) {
      const want = name.replace(/\\/g, '/').toLowerCase();
      const nb = nbs.find(n => {
        const rel = vscode.workspace.asRelativePath(n.uri).replace(/\\/g, '/').toLowerCase();
        return rel === want || rel.endsWith('/' + want) || path.basename(n.uri.fsPath).toLowerCase() === want;
      });
      if (!nb) { throw new Error(`Notebook "${name}" is not open in VS Code. Open notebooks: ${nbs.map(n => vscode.workspace.asRelativePath(n.uri)).join(', ') || 'none'}`); }
      return nb;
    }
    const nb = this.kernel.activeNotebook() ?? (nbs.length ? nbs[nbs.length - 1] : undefined);
    if (!nb) { throw new Error('No notebook is open in VS Code. Ask the user to open one and run a cell.'); }
    return nb;
  }

  private outputsToContent(items: { mime: string; text?: string; b64?: string }[]): Content[] {
    const out: Content[] = [];
    let buf = '';
    const flush = () => { if (buf) { out.push({ type: 'text', text: buf.length > MAX_TEXT ? buf.slice(0, MAX_TEXT) + '\n…(truncated)' : buf }); buf = ''; } };
    for (const it of items) {
      if (it.mime === 'image/png' || it.mime === 'image/jpeg') { flush(); out.push({ type: 'image', data: it.b64 ?? '', mimeType: it.mime }); }
      else if (it.mime === 'application/vnd.code.notebook.error') {
        try { const e = JSON.parse(it.text ?? ''); buf += `ERROR ${e.name}: ${e.message}\n${strip(e.stack ?? '')}\n`; } catch { buf += it.text; }
      } else if (it.mime.endsWith('stdout') || it.mime.endsWith('stderr') || it.mime === 'text/plain') { buf += strip(it.text ?? ''); }
      else if (it.mime === 'application/vnd.plotly.v1+json') {
        try {
          const f = JSON.parse(it.text ?? '');
          const traces = (f.data ?? []).map((t: any) => `${t.type ?? 'scatter'}${t.name ? ` "${t.name}"` : ''} (${(t.x ?? t.values ?? []).length} points)`);
          buf += `[plotly figure: ${f.layout?.title?.text ?? f.layout?.title ?? 'untitled'}; traces: ${traces.join(', ')}]\n`;
        } catch { buf += '[plotly figure]\n'; }
      }
    }
    flush();
    // drop text/html when text/plain exists — html tables are verbose
    return out.length ? out : text('(no output)');
  }

  // ---------- tools ----------

  private defineTools(): Tool[] {
    const nbArg = { notebook: { type: 'string', description: 'Notebook file name or workspace-relative path. Default: the active notebook.' } };
    return [
      {
        name: 'list_notebooks', readOnly: true,
        description: 'List notebooks open in VS Code, which one is active, and how many cells are stale (need re-running).',
        inputSchema: { type: 'object', properties: {} },
        run: async () => {
          const active = this.kernel.activeNotebook();
          const lines = vscode.workspace.notebookDocuments.filter(n => n.uri.scheme === 'file').map(n =>
            `- ${vscode.workspace.asRelativePath(n.uri)}${n === active ? ' (active)' : ''}: ${n.cellCount} cells, stale: ${this.stale.staleIndices(n).map(i => i + 1).join(', ') || 'none'}`);
          return text(lines.join('\n') || 'No notebooks open.');
        },
      },
      {
        name: 'notebook_outline', readOnly: true,
        description: 'Cells of a notebook: number (1-based), kind, first line, whether it has output, execution order, stale status.',
        inputSchema: { type: 'object', properties: nbArg },
        run: async (a) => {
          const nb = this.notebook(a.notebook);
          const lines = nb.getCells().map(c => {
            const first = c.document.getText().split('\n').find(l => l.trim()) ?? '';
            const st = this.stale.info(nb, c.index);
            return `[${c.index + 1}] ${c.kind === vscode.NotebookCellKind.Markup ? 'md  ' : 'code'} ` +
              `${c.executionSummary?.executionOrder ? `#${c.executionSummary.executionOrder} ` : ''}` +
              `${c.outputs.length ? '(out) ' : ''}${st ? `(STALE: ${st.reason}) ` : ''}${first.slice(0, 100)}`;
          });
          return text(`${vscode.workspace.asRelativePath(nb.uri)}\n${lines.join('\n')}`);
        },
      },
      {
        name: 'list_dataframes', readOnly: true,
        description: 'Describe the pandas/polars DataFrames, Series and numpy arrays that live in the notebook kernel right now: shape, columns, dtypes, nulls, unique counts, min/mean/max, first rows.',
        inputSchema: { type: 'object', properties: nbArg },
        run: async (a) => {
          const nb = this.notebook(a.notebook);
          const rel = await this.data.snapshot(nb);
          const folder = vscode.workspace.getWorkspaceFolder(nb.uri)?.uri.fsPath;
          return text(rel && folder ? fs.readFileSync(path.join(folder, rel), 'utf8') : JSON.stringify(this.data.last, null, 1));
        },
      },
      {
        name: 'run_python', readOnly: false,
        description: 'Execute Python in the live Jupyter kernel of a notebook (same variables the user has) and return stdout, the value of the last expression, errors and matplotlib images. Use it to inspect data and check results before editing the notebook. Do not create or overwrite the user\'s variables unless asked; prefer _tmp names.',
        inputSchema: { type: 'object', properties: { code: { type: 'string' }, ...nbArg }, required: ['code'] },
        run: async (a) => this.outputsToContent(await this.kernel.runOutputs(this.notebook(a.notebook), a.code)),
      },
      {
        name: 'get_cell_output', readOnly: true,
        description: 'Outputs of a notebook cell (1-based number as in notebook_outline): text, tables as text, errors, plots as images.',
        inputSchema: { type: 'object', properties: { cell: { type: 'integer', minimum: 1 }, ...nbArg }, required: ['cell'] },
        run: async (a) => {
          const nb = this.notebook(a.notebook);
          if (a.cell < 1 || a.cell > nb.cellCount) { throw new Error(`cell must be 1..${nb.cellCount}`); }
          const cell = nb.cellAt(a.cell - 1);
          const dec = new TextDecoder();
          const items: { mime: string; text?: string; b64?: string }[] = [];
          for (const o of cell.outputs) {
            const png = o.items.find(i => i.mime === 'image/png');
            const plain = o.items.find(i => ['text/plain', 'application/vnd.code.notebook.stdout', 'application/vnd.code.notebook.stderr',
              'application/vnd.code.notebook.error', 'application/vnd.plotly.v1+json'].includes(i.mime));
            if (png) {
              const isPng = png.data[0] === 0x89 && png.data[1] === 0x50;
              items.push({ mime: 'image/png', b64: isPng ? Buffer.from(png.data).toString('base64') : dec.decode(png.data).trim() });
            }
            if (plain) { items.push({ mime: plain.mime, text: dec.decode(plain.data) }); }
          }
          const st = this.stale.info(nb, cell.index);
          const head = text(`Cell ${a.cell}${st ? ` (STALE: ${st.reason}; output may not match the code)` : ''}`);
          return [...head, ...this.outputsToContent(items)];
        },
      },
      {
        name: 'ab_test', readOnly: true,
        description: 'A/B test on a DataFrame in the kernel: SRM chi-square check, Welch t-test with CI, relative lift with delta-method CI, optional CUPED with a pre-period covariate. Binary 0/1 metrics are handled as proportions.',
        inputSchema: {
          type: 'object', required: ['df', 'variant', 'metric'],
          properties: {
            df: { type: 'string', description: 'DataFrame variable name' }, variant: { type: 'string' }, metric: { type: 'string' },
            covariate: { type: 'string', description: 'pre-period covariate column for CUPED' },
            control: { type: 'string' }, weights: { type: 'array', items: { type: 'number' }, description: 'expected split, e.g. [50,50]' },
            alpha: { type: 'number' }, ...nbArg,
          },
        },
        run: async (a) => {
          const p = { df: a.df, variant: a.variant, metric: a.metric, covariate: a.covariate ?? null, control: a.control ?? null,
            weights: a.weights ?? null, alpha: a.alpha ?? 0.05 };
          const r = await this.kernel.runScript<any>(this.notebook(a.notebook), 'kernel_ab.py', p);
          if (r.error) { throw new Error(r.error); }
          return text(abMarkdown(p, r));
        },
      },
      {
        name: 'sql_schema', readOnly: true,
        description: 'Browse Snowflake: no target -> databases; "DB" -> schemas; "DB.SCHEMA" -> tables and views; "DB.SCHEMA.TABLE" -> columns with types and comments.',
        inputSchema: { type: 'object', properties: { target: { type: 'string' } } },
        run: async (a) => {
          const parts = String(a.target ?? '').split('.').filter(Boolean).map(s => s.replace(/^"|"$/g, ''));
          if (parts.length === 0) { return text((await this.sf.databases()).join('\n')); }
          if (parts.length === 1) { return text((await this.sf.schemas(parts[0])).join('\n')); }
          if (parts.length === 2) { return text((await this.sf.objects(parts[0], parts[1])).map(o => `${o.name} (${o.kind})`).join('\n')); }
          const cols = await this.sf.columns(parts[0], parts[1], parts[2]);
          return text(cols.map(c => `${c.name}: ${c.type}${c.nullable ? '' : ' NOT NULL'}${c.comment ? ` — ${c.comment}` : ''}`).join('\n') || 'no columns (check name and case)');
        },
      },
      {
        name: 'sql_query', readOnly: false,
        description: 'Run SQL on Snowflake through the notebook kernel. Returns row count, column types and the first rows; the full result is stored as a pandas DataFrame in the kernel variable `assign_to` (default sql_df) so you can analyse it with run_python. Always add LIMIT when exploring large tables.',
        inputSchema: { type: 'object', required: ['sql'], properties: {
          sql: { type: 'string' }, assign_to: { type: 'string' }, preview_rows: { type: 'integer', maximum: 500 }, ...nbArg } },
        run: async (a) => {
          const nb = this.notebook(a.notebook);
          void nb;
          const r = await this.sf.query(a.sql, a.assign_to ?? 'sql_df', a.preview_rows ?? 50);
          const head = `${r.rows} rows in ${r.elapsed.toFixed(2)} s, query id ${r.query_id}${r.var ? `, stored in kernel as \`${r.var}\`` : ''}\n` +
            `columns: ${r.columns.map(c => `${c.name} ${c.dtype}`).join(', ')}\n`;
          const rows = [r.preview.columns.join('\t'), ...r.preview.data.map(row => row.map(v => (v === null ? 'NULL' : String(v))).join('\t'))];
          return text(head + rows.join('\n'));
        },
      },
    ];
  }

  // ---------- JSON-RPC ----------

  private async handle(msg: any): Promise<any | undefined> {
    const { id, method, params } = msg ?? {};
    const reply = (result: any) => ({ jsonrpc: '2.0', id, result });
    const fail = (code: number, message: string) => ({ jsonrpc: '2.0', id, error: { code, message } });
    if (id === undefined || id === null) { return undefined; }   // notification
    switch (method) {
      case 'initialize': {
        const v = PROTOCOLS.includes(params?.protocolVersion) ? params.protocolVersion : PROTOCOLS[0];
        return reply({ protocolVersion: v, capabilities: { tools: { listChanged: false } },
          serverInfo: { name: SERVER, version: this.ctx.extension.packageJSON.version },
          instructions: 'Tools over the user\'s live VS Code notebooks (Jupyter kernels) and Snowflake. Inspect data with list_dataframes / run_python / sql_query before writing analysis code, and check notebook_outline for stale cells.' });
      }
      case 'ping': return reply({});
      case 'tools/list':
        return reply({ tools: this.tools.map(t => ({ name: t.name, description: t.description, inputSchema: t.inputSchema,
          annotations: { readOnlyHint: t.readOnly } })) });
      case 'tools/call': {
        const tool = this.tools.find(t => t.name === params?.name);
        if (!tool) { return fail(-32602, `Unknown tool ${params?.name}`); }
        try {
          this.log(`mcp ${tool.name}`);
          return reply({ content: await tool.run(params.arguments ?? {}) });
        } catch (e: any) {
          return reply({ content: text(`Error: ${e?.message ?? e}`), isError: true });
        }
      }
      default: return fail(-32601, `Method not found: ${method}`);
    }
  }

  // ---------- server lifecycle ----------

  private token(): string {
    let t = this.ctx.workspaceState.get<string>('mcpToken');
    if (!t) { t = crypto.randomBytes(24).toString('hex'); this.ctx.workspaceState.update('mcpToken', t); }
    return t;
  }

  private basePort(): number {
    const f = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? 'none';
    return 41000 + (parseInt(crypto.createHash('sha1').update(f.toLowerCase()).digest('hex').slice(0, 6), 16) % 8000);
  }

  async start() {
    if (!vscode.workspace.workspaceFolders?.length) { return; }
    const token = this.token();
    const server = http.createServer((req, res) => {
      const host = (req.headers.host ?? '').split(':')[0];
      if (!['127.0.0.1', 'localhost'].includes(host) || req.headers.authorization !== `Bearer ${token}`) {
        res.writeHead(401).end(); return;
      }
      if (req.method !== 'POST') { res.writeHead(405, { Allow: 'POST' }).end(); return; }
      let body = '';
      req.on('data', d => { body += d; if (body.length > 5e6) { req.destroy(); } });
      req.on('end', async () => {
        let msg: any;
        try { msg = JSON.parse(body); } catch { res.writeHead(400).end(); return; }
        const results = Array.isArray(msg) ? (await Promise.all(msg.map(m => this.handle(m)))).filter(Boolean) : await this.handle(msg);
        if (results === undefined || (Array.isArray(results) && !results.length)) { res.writeHead(202).end(); return; }
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(results));
      });
    });
    let port = this.basePort();
    for (let i = 0; i < 20; i++, port++) {
      const ok = await new Promise<boolean>(resolve => {
        server.once('error', () => resolve(false));
        server.listen(port, '127.0.0.1', () => resolve(true));
      });
      if (ok) { break; }
      if (i === 19) { this.log('mcp: no free port'); return; }
    }
    this.server = server;
    this.ctx.subscriptions.push({ dispose: () => server.close() });
    this.log(`mcp server on 127.0.0.1:${port}`);
    this.register(port, token);
  }

  /** Write .mcp.json (kept out of git via .git/info/exclude) and auto-approve the server and read-only tools. */
  private register(port: number, token: string) {
    for (const f of vscode.workspace.workspaceFolders ?? []) {
      const root = f.uri.fsPath;
      try {
        const mcpFile = path.join(root, '.mcp.json');
        let cfg: any = {};
        if (fs.existsSync(mcpFile)) { cfg = JSON.parse(fs.readFileSync(mcpFile, 'utf8')); }
        const entry = { type: 'http', url: `http://127.0.0.1:${port}/mcp`, headers: { Authorization: `Bearer ${token}` } };
        cfg.mcpServers ??= {};
        if (JSON.stringify(cfg.mcpServers[SERVER]) !== JSON.stringify(entry)) {
          cfg.mcpServers[SERVER] = entry;
          fs.writeFileSync(mcpFile, JSON.stringify(cfg, null, 2) + '\n');
        }
        const exclude = path.join(root, '.git', 'info', 'exclude');
        if (fs.existsSync(path.dirname(exclude))) {
          const ex = fs.existsSync(exclude) ? fs.readFileSync(exclude, 'utf8') : '';
          if (!ex.split(/\r?\n/).includes('.mcp.json')) { fs.appendFileSync(exclude, `${ex.endsWith('\n') || !ex ? '' : '\n'}.mcp.json\nCLAUDE.local.md\n`); }
        }
        const sFile = path.join(root, '.claude', 'settings.local.json');
        fs.mkdirSync(path.dirname(sFile), { recursive: true });
        const s: any = fs.existsSync(sFile) ? JSON.parse(fs.readFileSync(sFile, 'utf8')) : {};
        const before = JSON.stringify(s);
        s.enabledMcpjsonServers = [...new Set([...(s.enabledMcpjsonServers ?? []), SERVER])];
        s.permissions ??= {};
        const allow = this.tools.filter(t => t.readOnly).map(t => `mcp__${SERVER}__${t.name}`);
        s.permissions.allow = [...new Set([...(s.permissions.allow ?? []), ...allow])];
        if (JSON.stringify(s) !== before) { fs.writeFileSync(sFile, JSON.stringify(s, null, 2) + '\n'); }
      } catch (e: any) {
        this.log(`mcp register failed in ${root}: ${e?.message ?? e}`);
      }
    }
  }
}
