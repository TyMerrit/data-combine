import * as vscode from 'vscode';
import * as cp from 'child_process';

export function pythonCmd(): string {
  return vscode.workspace.getConfiguration('claudeInlineDiff').get<string>('pythonPath')
    || (process.platform === 'win32' ? 'python' : 'python3');
}

/** Run a bundled stdlib-only python script with JSON on stdin, return stdout. */
export function runLocalPython(script: string, input: unknown, timeoutMs = 30000): Promise<string> {
  return new Promise((resolve, reject) => {
    const p = cp.spawn(pythonCmd(), [script], { stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    const t = setTimeout(() => { p.kill(); reject(new Error('python timed out')); }, timeoutMs);
    p.stdout.on('data', d => (out += d));
    p.stderr.on('data', d => (err += d));
    p.on('error', e => { clearTimeout(t); reject(e); });
    p.on('close', code => { clearTimeout(t); code === 0 ? resolve(out) : reject(new Error(err || `python exited with ${code}`)); });
    p.stdin.end(JSON.stringify(input));
  });
}
