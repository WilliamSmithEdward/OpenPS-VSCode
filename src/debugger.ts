/**
 * Zero-dependency interactive inline PowerShell Debug Adapter (`openps`) and
 * lexer-based InlineValuesProvider.
 * Strictly gated on `vscode.workspace.isTrusted` for both command and F5 launch.json
 * entry points. Authenticates localhost 127.0.0.1 TCP bridge with a random per-session token.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import * as vscode from 'vscode';
import { buildDebugBootstrap, toLocalPath, toRemotePath, type PathMapping } from './core/dap';
import { parse } from './core/parser';
import { stripClixml } from './core/runtime';
import {
  activeFolder,
  attachExitGrace,
  killProcessTree,
  psFileOf,
  readBoundedFileText,
  removeTempDirAsync,
  removeTempDirSync,
  resolvePowerShellExecutable,
} from './launchpad';
import type { Workspace } from './workspace';

const MAX_BRIDGE_BUF_BYTES = 4 * 1024 * 1024;
const MAX_PREAUTH_SOCKETS = 8;
const MAX_CONSOLE_OUTPUT_CHARS = 4 * 1024 * 1024;
const HANDSHAKE_TIMEOUT_MS = 15_000;
const PREAUTH_SOCKET_TIMEOUT_MS = 5_000;
const MAX_ENTRY_SCAN_BYTES = 2 * 1024 * 1024;

function normBpKey(p: string): string {
  const full = resolve(p);
  return process.platform === 'win32' ? full.toLowerCase() : full;
}

function toArray<T>(val: T | T[] | undefined | null): T[] {
  if (Array.isArray(val)) return val;
  return val ? [val] : [];
}

const NON_EXEC_DECL_KINDS = new Set(['FunctionDecl', 'ClassDecl', 'EnumDecl', 'UsingStmt']);

/** Finds the 1-based line number of the first executable statement in `scriptPath` for `stopOnEntry`. */
async function findFirstExecutableLine(scriptPath: string): Promise<number> {
  try {
    const text = await readBoundedFileText(scriptPath, MAX_ENTRY_SCAN_BYTES);
    if (!text) return 1;
    const doc = parse(text, scriptPath);
    const allStmts = doc.root.statements.length > 0
      ? doc.root.statements
      : doc.root.namedBlocks.flatMap((b) => b.statements);
    const firstStmt = allStmts.find((s) => !NON_EXEC_DECL_KINDS.has(s.kind)) ?? allStmts[0];
    if (!firstStmt) return 1;
    let line = 1;
    for (let i = 0; i < firstStmt.start && i < text.length; i++) {
      if (text.charCodeAt(i) === 10) line++;
    }
    return line;
  } catch {
    return 1;
  }
}

interface DapMessage {
  seq: number;
  type: 'request' | 'response' | 'event';
  command?: string;
  event?: string;
  request_seq?: number;
  success?: boolean;
  message?: string;
  arguments?: Record<string, unknown>;
  body?: Record<string, unknown>;
}

interface BridgeFrame {
  name: string;
  file?: string;
  line?: number;
}

interface BridgeVar {
  name: string;
  value: string;
  type?: string;
  hasChildren?: boolean;
  ref?: number;
}

class PowerShellDebugSession implements vscode.DebugAdapter {
  private readonly sendEmitter = new vscode.EventEmitter<vscode.DebugProtocolMessage>();
  readonly onDidSendMessage = this.sendEmitter.event;
  private seq = 1;
  private proc: ChildProcess | undefined;
  private server: Server | undefined;
  private socket: Socket | undefined;
  private readonly openSockets = new Set<Socket>();
  private authenticated = false;
  private paused = false;
  private terminated = false;
  private disposed = false;
  private outputCharsSent = 0;
  private outputTruncatedNoticed = false;
  private bridgeExitCode: number | undefined;
  private sessionToken = '';
  private tempDir: string | undefined;
  private clearExitGrace: (() => void) | undefined;
  private readonly breakpoints = new Map<string, { path: string; specs: Array<{ line: number; condition?: string }> }>();
  private stopOnEntryTarget: { file: string; line: number } | undefined;
  private pendingLaunchReq: DapMessage | undefined;
  private configDoneReceived = false;
  private launchStarted = false;
  private pathMappings: PathMapping[] | undefined;
  private handshakeTimer: NodeJS.Timeout | undefined;

  private lastStack: BridgeFrame[] = [];
  private lastLocals: BridgeVar[] = [];
  private lastScriptVars: BridgeVar[] = [];
  private evalCounter = 1;
  private readonly pendingEvals = new Map<number, { req: DapMessage; timer: NodeJS.Timeout }>();
  private readonly pendingExpands = new Map<number, { req: DapMessage; timer: NodeJS.Timeout }>();

  constructor(private readonly onDisposeCb?: () => void) {}

  private emit(msg: Omit<DapMessage, 'seq'>): void {
    if (this.disposed) return;
    this.sendEmitter.fire({ ...msg, seq: this.seq++ } as vscode.DebugProtocolMessage);
  }

  private respond(req: DapMessage, body?: Record<string, unknown>, error?: string): void {
    this.emit({
      type: 'response',
      request_seq: req.seq,
      command: req.command,
      success: !error,
      message: error,
      body,
    });
  }

  private event(name: string, body?: Record<string, unknown>): void {
    this.emit({ type: 'event', event: name, body });
  }

  private emitOutput(category: 'stdout' | 'stderr' | 'console', text: string): void {
    if (!text || this.disposed) return;
    if (this.outputCharsSent >= MAX_CONSOLE_OUTPUT_CHARS) {
      if (!this.outputTruncatedNoticed) {
        this.outputTruncatedNoticed = true;
        this.event('output', { category: 'console', output: '\n[OpenPS debugger output truncated after 4 MB]\n' });
      }
      return;
    }
    const rem = MAX_CONSOLE_OUTPUT_CHARS - this.outputCharsSent;
    const chunk = text.length > rem ? text.slice(0, rem) : text;
    this.outputCharsSent += chunk.length;
    this.event('output', { category, output: chunk });
  }

  private emitTerminated(): void {
    if (this.terminated) return;
    this.terminated = true;
    this.event('terminated');
  }

  private failPendingRequests(reason: string): void {
    for (const p of this.pendingEvals.values()) {
      clearTimeout(p.timer);
      this.respond(p.req, undefined, reason);
    }
    this.pendingEvals.clear();
    for (const p of this.pendingExpands.values()) {
      clearTimeout(p.timer);
      this.respond(p.req, { variables: [] });
    }
    this.pendingExpands.clear();
  }

  private sendBridge(payload: Record<string, unknown>): boolean {
    const sock = this.socket;
    if (!sock || !this.authenticated || sock.destroyed || !sock.writable) return false;
    try {
      sock.write(`${JSON.stringify(payload)}\n`, 'utf8', (err) => {
        if (err && sock === this.socket) {
          // Destroy socket so `sock.on('close')` runs the single unified cleanup/termination path
          try { sock.destroy(); } catch { /* ignore */ }
        }
      });
      return true;
    } catch {
      try { sock.destroy(); } catch { /* ignore */ }
      return false;
    }
  }

  handleMessage(raw: vscode.DebugProtocolMessage): void {
    const req = raw as unknown as DapMessage;
    if (req.type !== 'request') return;

    switch (req.command) {
      case 'initialize':
        this.respond(req, {
          supportsConfigurationDoneRequest: true,
          supportsEvaluateForHovers: true,
          supportsTerminateRequest: true,
          supportsConditionalBreakpoints: true,
        });
        this.event('initialized');
        return;

      case 'setBreakpoints': {
        const src = (req.arguments?.source as { path?: string } | undefined)?.path ?? '';
        const bps = (req.arguments?.breakpoints as Array<{ line: number; condition?: string }> | undefined) ?? [];
        const specs = bps.map((b) => ({ line: b.line, condition: b.condition }));
        if (src) this.breakpoints.set(normBpKey(src), { path: src, specs });
        // Forward live breakpoint updates if the debuggee is already connected
        if (this.authenticated && src) {
          this.sendBridge({
            cmd: 'setBreakpoints',
            file: toRemotePath(src, this.pathMappings),
            breakpoints: specs,
          });
        }
        this.respond(req, {
          breakpoints: bps.map((b, i) => ({ id: i + 1, verified: true, line: b.line })),
        });
        return;
      }

      case 'launch':
        if (this.terminated || this.disposed) {
          this.respond(req, undefined, 'Debug session already ended.');
          return;
        }
        if (this.launchStarted || this.pendingLaunchReq) {
          this.respond(req, undefined, 'Debug session already launched.');
          return;
        }
        this.pendingLaunchReq = req;
        if (Array.isArray(req.arguments?.pathMappings)) {
          const valid = (req.arguments.pathMappings as unknown[]).filter((m): m is PathMapping =>
            Boolean(
              m
              && typeof m === 'object'
              && typeof (m as { localRoot?: unknown }).localRoot === 'string'
              && typeof (m as { remoteRoot?: unknown }).remoteRoot === 'string',
            ),
          );
          this.pathMappings = valid.length > 0 ? valid : undefined;
        }
        if (this.configDoneReceived && !this.launchStarted) {
          this.launchStarted = true;
          const launchReq = this.pendingLaunchReq;
          this.pendingLaunchReq = undefined;
          void this.startLaunch(launchReq);
        }
        return;

      case 'configurationDone':
        this.configDoneReceived = true;
        this.respond(req);
        if (this.pendingLaunchReq && !this.launchStarted && !this.terminated && !this.disposed) {
          this.launchStarted = true;
          const launchReq = this.pendingLaunchReq;
          this.pendingLaunchReq = undefined;
          void this.startLaunch(launchReq);
        }
        return;

      case 'threads':
        this.respond(req, { threads: [{ id: 1, name: 'PowerShell Runspace' }] });
        return;

      case 'stackTrace': {
        const frames = this.lastStack.map((f, idx) => ({
          id: idx + 1,
          name: f.name || '(script)',
          source: f.file ? { path: toLocalPath(f.file, this.pathMappings) } : undefined,
          line: Math.max(1, Number(f.line) || 1),
          column: 1,
        }));
        this.respond(req, { stackFrames: frames, totalFrames: frames.length });
        return;
      }

      case 'scopes':
        this.respond(req, {
          scopes: [
            { name: 'Locals', variablesReference: 1, expensive: false },
            { name: 'Script', variablesReference: 2, expensive: false },
          ],
        });
        return;

      case 'variables': {
        const ref = Number(req.arguments?.variablesReference ?? 0);
        if (ref === 1 || ref === 2) {
          const list = ref === 1 ? this.lastLocals : this.lastScriptVars;
          this.respond(req, {
            variables: list.map((v) => ({
              name: v.name,
              value: v.value,
              type: v.type,
              variablesReference: Number(v.ref) || 0,
            })),
          });
          return;
        }
        if (ref >= 100 && this.authenticated && this.paused) {
          const id = this.evalCounter++;
          const timer = setTimeout(() => {
            const pending = this.pendingExpands.get(id);
            if (pending) {
              this.pendingExpands.delete(id);
              this.respond(pending.req, { variables: [] });
            }
          }, 5000);
          this.pendingExpands.set(id, { req, timer });
          if (!this.sendBridge({ cmd: 'expand', id, ref })) {
            clearTimeout(timer);
            this.pendingExpands.delete(id);
            this.respond(req, { variables: [] });
          }
          return;
        }
        this.respond(req, { variables: [] });
        return;
      }

      case 'evaluate': {
        const expr = String(req.arguments?.expression ?? '').trim();
        if (!expr || !this.authenticated || !this.paused) {
          this.respond(req, undefined, 'Debugger is not paused.');
          return;
        }
        const id = this.evalCounter++;
        const timer = setTimeout(() => {
          const pending = this.pendingEvals.get(id);
          if (pending) {
            this.pendingEvals.delete(id);
            this.respond(pending.req, undefined, 'Evaluation timed out.');
          }
        }, 5000);
        this.pendingEvals.set(id, { req, timer });
        if (!this.sendBridge({ cmd: 'eval', id, expr })) {
          clearTimeout(timer);
          this.pendingEvals.delete(id);
          this.respond(req, undefined, 'Debug connection closed.');
        }
        return;
      }

      case 'continue':
      case 'next':
      case 'stepIn':
      case 'stepOut':
        if (this.paused) {
          this.paused = false;
          this.sendBridge({ cmd: req.command });
        }
        this.respond(req, { allThreadsContinued: true });
        return;

      case 'disconnect':
      case 'terminate':
        if (this.pendingLaunchReq) {
          const pending = this.pendingLaunchReq;
          this.pendingLaunchReq = undefined;
          this.respond(pending, undefined, 'Debug session terminated.');
        }
        this.sendBridge({ cmd: 'terminate' });
        this.cleanup();
        this.respond(req);
        this.emitTerminated();
        return;

      default:
        this.respond(req);
    }
  }

  private async startLaunch(req: DapMessage): Promise<void> {
    try {
      if (!vscode.workspace.isTrusted) {
        this.respond(req, undefined, 'OpenPS cannot debug PowerShell scripts in an untrusted workspace.');
        this.emitTerminated();
        return;
      }

      const args = req.arguments ?? {};
      const rawScript = String(args.script ?? '').trim();
      if (!rawScript) {
        this.respond(req, undefined, 'No PowerShell script specified in launch configuration.');
        this.emitTerminated();
        return;
      }

      const rawCwd = typeof args.cwd === 'string' && args.cwd.trim() ? args.cwd.trim() : undefined;
      const fallbackDir = activeFolder()?.uri.fsPath ?? (isAbsolute(rawScript) ? dirname(rawScript) : process.cwd());
      const cwd = rawCwd ?? fallbackDir;
      const script = isAbsolute(rawScript) ? rawScript : resolve(cwd, rawScript);
      const configuredExe = typeof args.executable === 'string' && args.executable.trim() ? args.executable.trim() : undefined;
      const scriptUri = vscode.Uri.file(script);
      const runtimeScopeUri = vscode.workspace.getWorkspaceFolder(scriptUri)?.uri ?? vscode.Uri.file(cwd);
      const rt = configuredExe ? { executable: configuredExe } : await resolvePowerShellExecutable(runtimeScopeUri);
      if (this.disposed || this.terminated) {
        this.respond(req, undefined, 'Debug session terminated.');
        this.cleanup();
        return;
      }
      if (!rt) {
        this.respond(req, undefined, 'No PowerShell runtime found.');
        this.emitTerminated();
        return;
      }

      this.sessionToken = randomBytes(16).toString('hex');
      this.authenticated = false;
      this.bridgeExitCode = undefined;

      this.server = createServer((sock) => {
        // Reject connections once authenticated or if too many pre-auth sockets connect
        if ((this.socket && this.authenticated) || this.openSockets.size >= MAX_PREAUTH_SOCKETS) {
          sock.destroy();
          return;
        }
        this.openSockets.add(sock);
        sock.setTimeout(PREAUTH_SOCKET_TIMEOUT_MS, () => {
          if (sock !== this.socket || !this.authenticated) {
            try { sock.destroy(); } catch { /* ignore */ }
          }
        });
        sock.on('error', () => {
          this.openSockets.delete(sock);
          try { sock.destroy(); } catch { /* ignore */ }
        });
        sock.on('close', () => {
          this.openSockets.delete(sock);
          if (sock === this.socket) {
            const unexpected = !this.disposed && !this.terminated && this.bridgeExitCode === undefined;
            this.socket = undefined;
            this.authenticated = false;
            this.paused = false;
            this.failPendingRequests('Debug connection closed.');
            if (unexpected) {
              this.emitOutput('stderr', 'OpenPS debugger bridge closed unexpectedly.\n');
              this.cleanup();
              this.emitTerminated();
            }
          }
        });
        const decoder = new StringDecoder('utf8');
        let buf = '';
        sock.on('data', (chunk) => {
          if (sock.destroyed || this.disposed) return;
          buf += decoder.write(chunk);
          if (buf.length > MAX_BRIDGE_BUF_BYTES) {
            if (sock === this.socket) {
              this.emitOutput('stderr', 'OpenPS debugger bridge message exceeded 4 MB limit.\n');
            }
            sock.destroy();
            return;
          }
          let nl = buf.indexOf('\n');
          while (nl >= 0 && !sock.destroyed && !this.disposed) {
            const line = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            if (line) this.handleBridgeEvent(sock, line);
            nl = buf.indexOf('\n');
          }
        });
      });

      await new Promise<void>((res, rej) => {
        const srv = this.server!;
        const onErr = (e: Error) => {
          srv.removeListener('close', onClose);
          rej(e);
        };
        const onClose = () => {
          srv.removeListener('error', onErr);
          res();
        };
        srv.once('error', onErr);
        srv.once('close', onClose);
        srv.listen(0, '127.0.0.1', () => {
          srv.removeListener('error', onErr);
          srv.removeListener('close', onClose);
          res();
        });
      });
      if (this.disposed || this.terminated || !this.server) {
        this.respond(req, undefined, 'Debug session terminated.');
        this.cleanup();
        return;
      }
      this.server.on('error', () => { /* keep server error handler attached after listen */ });

      const addr = this.server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      const mappedScript = toRemotePath(script, this.pathMappings);
      const stopOnEntry = Boolean(args.stopOnEntry);
      const stopOnEntryLine = stopOnEntry ? await findFirstExecutableLine(script) : undefined;
      if (this.disposed || this.terminated) {
        this.respond(req, undefined, 'Debug session terminated.');
        this.cleanup();
        return;
      }

      // Build initial breakpoints dynamically from live `this.breakpoints` once `hello` arrives
      // so breakpoints toggled during PowerShell startup are never dropped.
      this.stopOnEntryTarget = stopOnEntry && stopOnEntryLine !== undefined
        ? { file: mappedScript, line: stopOnEntryLine }
        : undefined;

      const scriptArgs = Array.isArray(args.args) ? args.args.map(String) : [];

      const bootstrap = buildDebugBootstrap({
        port,
        token: this.sessionToken,
        scriptPath: mappedScript,
        breakpoints: [],
        args: scriptArgs,
        stopOnEntry,
        stopOnEntryLine,
        deferBreakpoints: true,
      });

      // Run via private temp -File script (UTF-8 with BOM for PS 5.1 Unicode paths) so launch never exceeds Windows 32KB CreateProcess limit
      const debugDir = await mkdtemp(join(tmpdir(), 'openps-debug-'));
      this.tempDir = debugDir;
      if (this.disposed || this.terminated) {
        this.respond(req, undefined, 'Debug session terminated.');
        this.cleanup();
        return;
      }
      const bootstrapPath = join(debugDir, 'bootstrap.ps1');
      await writeFile(bootstrapPath, `\uFEFF${bootstrap}`, { encoding: 'utf8', mode: 0o600 });
      if (this.disposed || this.terminated) {
        this.respond(req, undefined, 'Debug session terminated.');
        this.cleanup();
        return;
      }

      this.handshakeTimer = setTimeout(() => {
        if (!this.authenticated && !this.disposed) {
          this.event('output', { category: 'stderr', output: 'OpenPS debugger timed out waiting for PowerShell runspace handshake.\n' });
          this.cleanup();
          this.emitTerminated();
        }
      }, HANDSHAKE_TIMEOUT_MS);

      const env: NodeJS.ProcessEnv = { ...process.env };
      if (args.env && typeof args.env === 'object' && !Array.isArray(args.env)) {
        const isWin = process.platform === 'win32';
        for (const [k, v] of Object.entries(args.env as Record<string, unknown>)) {
          if (isWin) {
            const kLower = k.toLowerCase();
            for (const existing of Object.keys(env)) {
              if (existing.toLowerCase() === kLower && existing !== k) delete env[existing];
            }
          }
          if (v === null || v === undefined) delete env[k];
          else env[k] = String(v);
        }
      }
      const outDecoder = new StringDecoder('utf8');
      const errDecoder = new StringDecoder('utf8');
      const proc = spawn(rt.executable, ['-NoProfile', '-NonInteractive', '-OutputFormat', 'Text', '-File', bootstrapPath], {
        cwd,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
        windowsHide: true,
      });
      this.proc = proc;

      let procFinalized = false;
      const finalizeProc = (code: number | null) => {
        if (procFinalized) return;
        procFinalized = true;
        this.clearExitGrace?.();
        this.clearExitGrace = undefined;
        if (this.proc === proc && (proc.exitCode !== null || proc.signalCode !== null)) {
          this.proc = undefined;
        }
        const remOut = outDecoder.end();
        if (remOut) this.emitOutput('stdout', remOut);
        const remErr = stripClixml(errDecoder.end());
        if (remErr) this.emitOutput('stderr', remErr);
        this.event('exited', { exitCode: this.bridgeExitCode ?? code ?? 0 });
        this.cleanup();
        this.emitTerminated();
      };

      proc.stdout?.on('data', (d: Buffer) => this.emitOutput('stdout', outDecoder.write(d)));
      proc.stderr?.on('data', (d: Buffer) => {
        const txt = stripClixml(errDecoder.write(d));
        if (txt) this.emitOutput('stderr', txt.endsWith('\n') ? txt : `${txt}\n`);
      });
      this.clearExitGrace = attachExitGrace(proc, (code) => finalizeProc(code));
      proc.on('close', (code) => finalizeProc(code));
      proc.on('error', (err) => {
        if (procFinalized) return;
        procFinalized = true;
        this.clearExitGrace?.();
        this.clearExitGrace = undefined;
        this.event('output', { category: 'stderr', output: `${err.message}\n` });
        this.cleanup();
        this.emitTerminated();
      });

      this.respond(req);
    } catch (err) {
      this.respond(req, undefined, `Failed to launch PowerShell debugger: ${String(err)}`);
      this.cleanup();
      this.emitTerminated();
    }
  }

  private handleBridgeEvent(sock: Socket, jsonLine: string): void {
    try {
      const ev = JSON.parse(jsonLine) as {
        event?: string;
        token?: string;
        reason?: string;
        message?: string;
        category?: string;
        text?: string;
        line?: number;
        stack?: BridgeFrame | BridgeFrame[];
        locals?: BridgeVar | BridgeVar[];
        scriptVars?: BridgeVar | BridgeVar[];
        children?: BridgeVar | BridgeVar[];
        id?: number;
        ref?: number;
        code?: number;
        result?: string;
        ok?: boolean;
      };

      if (!this.authenticated) {
        if (ev.event === 'hello' && ev.token === this.sessionToken) {
          this.authenticated = true;
          this.socket = sock;
          sock.setTimeout(0);
          if (this.handshakeTimer) {
            clearTimeout(this.handshakeTimer);
            this.handshakeTimer = undefined;
          }
          // Stop accepting additional bridge connections and drop any unauthenticated peers immediately
          try { this.server?.close(); } catch { /* ignore */ }
          this.server = undefined;
          for (const other of [...this.openSockets]) {
            if (other !== sock) {
              this.openSockets.delete(other);
              try { other.destroy(); } catch { /* ignore */ }
            }
          }
          // Build and send live breakpoints over TCP (includes any toggled while PowerShell was starting)
          const bpByFile = new Map<string, { file: string; breakpoints: Array<{ line: number; condition?: string }> }>();
          for (const entry of this.breakpoints.values()) {
            const mapped = toRemotePath(entry.path, this.pathMappings);
            bpByFile.set(mapped.toLowerCase(), { file: mapped, breakpoints: [...entry.specs] });
          }
          if (this.stopOnEntryTarget) {
            const key = this.stopOnEntryTarget.file.toLowerCase();
            const existing = bpByFile.get(key) ?? { file: this.stopOnEntryTarget.file, breakpoints: [] };
            if (!existing.breakpoints.some((b) => b.line === this.stopOnEntryTarget!.line)) {
              existing.breakpoints.unshift({ line: this.stopOnEntryTarget.line });
            }
            bpByFile.set(key, existing);
            this.stopOnEntryTarget = undefined;
          }
          for (const bpGroup of bpByFile.values()) {
            this.sendBridge({ cmd: 'setBreakpoints', file: bpGroup.file, breakpoints: bpGroup.breakpoints });
          }
          this.sendBridge({ cmd: 'start' });
          return;
        }
        sock.destroy();
        return;
      }

      if (sock !== this.socket) {
        try { sock.destroy(); } catch { /* ignore */ }
        return;
      }

      if (ev.event === 'stopped') {
        this.paused = true;
        this.lastStack = toArray(ev.stack);
        this.lastLocals = toArray(ev.locals);
        this.lastScriptVars = toArray(ev.scriptVars);
        this.event('stopped', {
          reason: ev.reason ?? 'breakpoint',
          threadId: 1,
          allThreadsStopped: true,
        });
      } else if (ev.event === 'output' && ev.text !== undefined) {
        const category = ev.category === 'stderr' ? 'stderr' : ev.category === 'console' ? 'console' : 'stdout';
        this.emitOutput(category, ev.text.endsWith('\n') ? ev.text : `${ev.text}\n`);
      } else if (ev.event === 'exited' && typeof ev.code === 'number') {
        this.bridgeExitCode = ev.code;
      } else if (ev.event === 'evalResult' && typeof ev.id === 'number') {
        const pending = this.pendingEvals.get(ev.id);
        if (pending) {
          clearTimeout(pending.timer);
          this.pendingEvals.delete(ev.id);
          if (ev.ok) {
            this.respond(pending.req, { result: ev.result ?? '', variablesReference: Number(ev.ref) || 0 });
          } else {
            this.respond(pending.req, undefined, ev.result ?? 'Evaluation failed');
          }
        }
      } else if (ev.event === 'expandResult' && typeof ev.id === 'number') {
        const pending = this.pendingExpands.get(ev.id);
        if (pending) {
          clearTimeout(pending.timer);
          this.pendingExpands.delete(ev.id);
          const kids = toArray(ev.children);
          this.respond(pending.req, {
            variables: kids.map((c) => ({
              name: c.name,
              value: c.value,
              type: c.type,
              variablesReference: Number(c.ref) || 0,
            })),
          });
        }
      } else if (ev.event === 'error' && ev.message) {
        this.bridgeExitCode = this.bridgeExitCode ?? 1;
        this.event('output', { category: 'stderr', output: `[Line ${ev.line ?? 0}] ${ev.message}\n` });
      }
    } catch {
      // Immediately evict unauthenticated or stray peers sending malformed JSON
      if (!this.authenticated || sock !== this.socket) {
        try { sock.destroy(); } catch { /* ignore */ }
      }
    }
  }

  private cleanup(): void {
    if (this.handshakeTimer) {
      clearTimeout(this.handshakeTimer);
      this.handshakeTimer = undefined;
    }
    this.clearExitGrace?.();
    this.clearExitGrace = undefined;
    this.failPendingRequests('Debug session ended.');
    if (this.proc) {
      const proc = this.proc;
      this.proc = undefined;
      proc.removeAllListeners('exit');
      proc.removeAllListeners('close');
      proc.removeAllListeners('error');
      // Keep a no-op error listener attached so async spawn errors never crash the Extension Host
      proc.on('error', () => {});
      proc.stdout?.removeAllListeners('data');
      proc.stderr?.removeAllListeners('data');
      killProcessTree(proc);
    }
    for (const s of this.openSockets) {
      try { s.destroy(); } catch { /* ignore */ }
    }
    this.openSockets.clear();
    try { this.socket?.destroy(); } catch { /* ignore */ }
    this.socket = undefined;
    this.authenticated = false;
    this.paused = false;
    try { this.server?.close(); } catch { /* ignore */ }
    this.server = undefined;
    if (this.tempDir) {
      const dir = this.tempDir;
      this.tempDir = undefined;
      if (this.disposed) removeTempDirSync(dir);
      else void removeTempDirAsync(dir);
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.onDisposeCb?.();
    this.cleanup();
    this.sendEmitter.dispose();
  }
}

export function registerDebugger(workspace: Workspace): vscode.Disposable[] {
  const activeSessions = new Set<PowerShellDebugSession>();
  const factory = vscode.debug.registerDebugAdapterDescriptorFactory('openps', {
    createDebugAdapterDescriptor() {
      const session = new PowerShellDebugSession(() => activeSessions.delete(session));
      activeSessions.add(session);
      return new vscode.DebugAdapterInlineImplementation(session);
    },
  });

  // Zero-config F5 debugging: resolve missing launch.json or active PowerShell file automatically
  const configProvider = vscode.debug.registerDebugConfigurationProvider('openps', {
    provideDebugConfigurations() {
      return [{
        type: 'openps',
        request: 'launch',
        name: 'PowerShell: Launch Current File',
        script: '${file}',
        cwd: '${workspaceFolder}',
      }];
    },
    async resolveDebugConfiguration(folder, config) {
      if (!vscode.workspace.isTrusted) {
        void vscode.window.showWarningMessage(vscode.l10n.t('OpenPS cannot debug PowerShell scripts in an untrusted workspace.'));
        return undefined;
      }
      if (!config.type && !config.request && !config.name) {
        const uri = psFileOf();
        if (!uri) {
          void vscode.window.showInformationMessage(vscode.l10n.t('Open a PowerShell file to debug it.'));
          return undefined;
        }
        config.type = 'openps';
        config.request = 'launch';
        config.name = `Debug ${uri.fsPath.split(/[\\/]/).pop() ?? 'script.ps1'}`;
        config.script = uri.fsPath;
        config.cwd = folder?.uri.fsPath ?? activeFolder()?.uri.fsPath;
      }
      if (!config.script) {
        const uri = psFileOf();
        if (uri) config.script = uri.fsPath;
      }
      // Auto-save dirty file-backed PowerShell editors before launching so breakpoints match disk lines
      for (const td of vscode.workspace.textDocuments) {
        if (td.languageId === 'powershell' && td.uri.scheme === 'file' && td.isDirty) {
          await td.save();
        }
      }
      return config;
    },
  });

  // O(log T) InlineValuesProvider reusing cached parsed tokens (zero re-lexing per step)
  const inlineValues = vscode.languages.registerInlineValuesProvider(
    { language: 'powershell' },
    {
      provideInlineValues(document, viewPort, context) {
        const out: vscode.InlineValue[] = [];
        const startLine = Math.max(0, viewPort.start.line);
        const endLine = Math.min(viewPort.end.line, context.stoppedLocation.end.line, document.lineCount - 1);
        if (endLine < startLine) return out;
        const open = workspace.doc(document);
        const tokens = open.doc.tokens;
        const rangeStart = workspace.offsetOf(open, new vscode.Position(startLine, 0));
        const rangeEnd = workspace.offsetOf(open, document.lineAt(endLine).range.end);

        // Binary search first token whose end > rangeStart
        let lo = 0;
        let hi = tokens.length;
        while (lo < hi) {
          const mid = (lo + hi) >> 1;
          if (tokens[mid].end <= rangeStart) lo = mid + 1;
          else hi = mid;
        }

        const seen = new Set<string>();
        for (let i = lo; i < tokens.length; i++) {
          const tok = tokens[i];
          if (tok.start >= rangeEnd) break;
          if (tok.kind !== 'variable') continue;
          let body = tok.text.slice(1);
          if (body.startsWith('{') && body.endsWith('}')) body = body.slice(1, -1);
          if (!body || body.includes(':')) continue;
          const varName = `$${body}`;
          const lower = varName.toLowerCase();
          if (lower === '$true' || lower === '$false' || lower === '$null' || lower === '$_' || lower === '$psitem' || seen.has(lower)) {
            continue;
          }
          seen.add(lower);
          const range = workspace.rangeOf(open, { start: tok.start, end: Math.min(rangeEnd, tok.end) });
          out.push(new vscode.InlineValueVariableLookup(range, varName, false));
        }
        return out;
      },
    },
  );

  const debugFileCmd = vscode.commands.registerCommand('openps.debugFile', async (resource?: vscode.Uri) => {
    if (!vscode.workspace.isTrusted) {
      void vscode.window.showWarningMessage(vscode.l10n.t('OpenPS cannot debug PowerShell scripts in an untrusted workspace.'));
      return;
    }
    const uri = psFileOf(resource);
    if (!uri) {
      void vscode.window.showInformationMessage(vscode.l10n.t('Open a PowerShell file to debug it.'));
      return;
    }
    if (/\.ps[dm]1$/i.test(uri.fsPath)) {
      void vscode.window.showWarningMessage(
        vscode.l10n.t('Debug a runnable .ps1 script that imports or calls this module instead of launching {0} directly.', uri.fsPath.split(/[\\/]/).pop() ?? uri.fsPath),
      );
      return;
    }
    const openDoc = vscode.workspace.textDocuments.find((d) => d.uri.toString() === uri.toString());
    if (openDoc?.isDirty) {
      await openDoc.save();
    }
    const folder = vscode.workspace.getWorkspaceFolder(uri) ?? activeFolder();
    await vscode.debug.startDebugging(folder, {
      type: 'openps',
      request: 'launch',
      name: `Debug ${uri.fsPath.split(/[\\/]/).pop() ?? 'script.ps1'}`,
      script: uri.fsPath,
      cwd: folder?.uri.fsPath,
    });
  });

  const disposeSessions = new vscode.Disposable(() => {
    for (const s of [...activeSessions]) s.dispose();
    activeSessions.clear();
  });

  return [factory, configProvider, inlineValues, debugFileCmd, disposeSessions];
}
