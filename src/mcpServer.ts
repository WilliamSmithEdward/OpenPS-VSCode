/**
 * Zero-dependency loopback Streamable HTTP MCP server for OpenPS.
 *
 * Exposes OpenPS's in-window PowerShell tools over `127.0.0.1` on an ephemeral
 * port with a per-session 256-bit Bearer token so VS Code's MCP host and
 * external agent hosts can call live workspace-backed tools with sub-16 ms
 * latency and no duplicate indexing.
 */
import { randomBytes, timingSafeEqual } from 'node:crypto';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';

export const MCP_ENDPOINT_PATH = '/mcp';

const SUPPORTED_PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'] as const;
const DEFAULT_PROTOCOL_VERSION = '2025-03-26';
const MAX_BODY_BYTES = 8 * 1024 * 1024;
const HEADERS_TIMEOUT_MS = 10_000;
const REQUEST_TIMEOUT_MS = 120_000;
const MAX_SESSIONS = 128;
const MAX_CONCURRENT_REQUESTS = 32;

export interface McpToolAnnotations {
  title?: string;
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: boolean;
}

export interface McpToolCallResult {
  text: string;
  isError?: boolean;
}

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: McpToolAnnotations;
  invoke(args: Record<string, unknown>, signal: AbortSignal): Promise<McpToolCallResult>;
}

export interface OpenPsMcpServerOptions {
  tools: readonly McpToolDefinition[];
  version: string;
  log?: (line: string) => void;
}

interface JsonRpcRequest {
  jsonrpc?: unknown;
  id?: string | number | null;
  method?: unknown;
  params?: unknown;
}

interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string };
}

function rpcError(id: string | number | null, code: number, message: string): JsonRpcResponse {
  return { jsonrpc: '2.0', id, error: { code, message } };
}

function constantTimeTokenEquals(actual: string, expected: string): boolean {
  const a = Buffer.from(actual, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function isAllowedHost(hostHeader: string | undefined, port: number): boolean {
  if (!hostHeader) return false;
  const h = hostHeader.trim().toLowerCase();
  return h === `127.0.0.1:${port}` || h === `localhost:${port}` || h === `[::1]:${port}`;
}

function isAllowedOrigin(originHeader: string | undefined): boolean {
  if (!originHeader) return true;
  try {
    const u = new URL(originHeader);
    return (u.protocol === 'http:' || u.protocol === 'https:')
      && (u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '[::1]');
  } catch {
    return false;
  }
}

/** Extracts plain text from a `vscode.LanguageModelToolResult`-like object. */
export function extractToolResultText(result: unknown): string {
  if (typeof result === 'string') return result;
  if (!result || typeof result !== 'object') return '';
  const obj = result as { content?: unknown; parts?: unknown };
  const items = Array.isArray(obj.content) ? obj.content : Array.isArray(obj.parts) ? obj.parts : [];
  const chunks: string[] = [];
  for (const part of items) {
    if (typeof part === 'string') {
      chunks.push(part);
    } else if (part && typeof part === 'object') {
      const rec = part as { value?: unknown; text?: unknown };
      if (typeof rec.value === 'string') chunks.push(rec.value);
      else if (typeof rec.text === 'string') chunks.push(rec.text);
    }
  }
  return chunks.join('');
}

export class OpenPsMcpServer {
  readonly port: number;
  readonly url: string;
  readonly token: string;

  private readonly server: http.Server;
  private readonly toolsByName = new Map<string, McpToolDefinition>();
  private readonly toolListPayload: Array<{
    name: string;
    description: string;
    inputSchema: Record<string, unknown>;
    annotations: McpToolAnnotations;
  }>;
  private readonly version: string;
  private readonly log?: (line: string) => void;
  private readonly sessions = new Map<string, string>();
  private inFlight = 0;
  private disposed = false;

  private constructor(server: http.Server, port: number, token: string, options: OpenPsMcpServerOptions) {
    this.server = server;
    this.port = port;
    this.url = `http://127.0.0.1:${port}${MCP_ENDPOINT_PATH}`;
    this.token = token;
    this.version = options.version;
    this.log = options.log;
    for (const tool of options.tools) {
      this.toolsByName.set(tool.name, tool);
    }
    this.toolListPayload = options.tools.map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: t.inputSchema,
      annotations: t.annotations,
    }));
  }

  static async start(options: OpenPsMcpServerOptions): Promise<OpenPsMcpServer> {
    const token = randomBytes(32).toString('hex');
    let instance: OpenPsMcpServer | undefined;

    const server = http.createServer((req, res) => {
      if (!instance || instance.disposed) {
        res.statusCode = 503;
        res.end();
        return;
      }
      void instance.handleHttp(req, res).catch((err) => {
        instance?.log?.(`OpenPS MCP HTTP handler error: ${String(err)}`);
        if (!res.headersSent) {
          res.statusCode = 500;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify(rpcError(null, -32603, 'Internal server error')));
        } else if (!res.writableEnded) {
          res.end();
        }
      });
    });
    server.headersTimeout = HEADERS_TIMEOUT_MS;
    server.requestTimeout = REQUEST_TIMEOUT_MS;

    const port = await new Promise<number>((resolvePort, rejectPort) => {
      const onError = (err: Error) => {
        server.removeListener('listening', onListening);
        rejectPort(err);
      };
      const onListening = () => {
        server.removeListener('error', onError);
        const addr = server.address() as AddressInfo | null;
        if (!addr || typeof addr.port !== 'number') {
          rejectPort(new Error('Failed to bind OpenPS MCP server port'));
          return;
        }
        resolvePort(addr.port);
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(0, '127.0.0.1');
    });

    instance = new OpenPsMcpServer(server, port, token, options);
    return instance;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.sessions.clear();
    this.server.close();
    if (typeof this.server.closeAllConnections === 'function') {
      this.server.closeAllConnections();
    }
  }

  private async handleHttp(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    if (!isAllowedHost(req.headers.host, this.port) || !isAllowedOrigin(req.headers.origin)) {
      res.statusCode = 403;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ error: 'Forbidden' }));
      return;
    }

    const auth = typeof req.headers.authorization === 'string' ? req.headers.authorization : '';
    const prefix = 'Bearer ';
    if (!auth.startsWith(prefix) || !constantTimeTokenEquals(auth.slice(prefix.length), this.token)) {
      res.statusCode = 401;
      res.setHeader('WWW-Authenticate', 'Bearer');
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ error: 'Unauthorized' }));
      return;
    }

    const pathname = (req.url ?? '/').split('?')[0];
    if (pathname !== MCP_ENDPOINT_PATH) {
      res.statusCode = 404;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ error: 'Not Found' }));
      return;
    }

    if (req.method === 'DELETE') {
      const sid = typeof req.headers['mcp-session-id'] === 'string' ? req.headers['mcp-session-id'] : '';
      if (sid) this.sessions.delete(sid);
      res.statusCode = 204;
      res.end();
      return;
    }

    if (req.method !== 'POST') {
      res.statusCode = 405;
      res.setHeader('Allow', 'POST, DELETE');
      res.end();
      return;
    }

    const contentType = typeof req.headers['content-type'] === 'string' ? req.headers['content-type'].toLowerCase() : '';
    if (!contentType.includes('application/json')) {
      res.statusCode = 415;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(rpcError(null, -32600, 'Unsupported Media Type: expected application/json')));
      return;
    }

    const contentLengthHeader = req.headers['content-length'];
    const declaredLength = typeof contentLengthHeader === 'string' ? Number(contentLengthHeader) : NaN;
    if (Number.isFinite(declaredLength) && declaredLength > MAX_BODY_BYTES) {
      res.statusCode = 413;
      res.setHeader('Connection', 'close');
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(rpcError(null, -32600, 'Payload too large')));
      return;
    }

    if (this.inFlight >= MAX_CONCURRENT_REQUESTS) {
      res.statusCode = 429;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(rpcError(null, -32000, 'Too many concurrent requests')));
      return;
    }

    this.inFlight++;
    try {
      const bodyRes = await this.readBody(req);
      if (!bodyRes.ok) {
        res.statusCode = bodyRes.status;
        if (bodyRes.status === 413) res.setHeader('Connection', 'close');
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify(rpcError(null, bodyRes.code, bodyRes.message)));
        return;
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(bodyRes.text);
      } catch {
        res.statusCode = 400;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify(rpcError(null, -32700, 'Parse error')));
        return;
      }

      const sidHeader = typeof req.headers['mcp-session-id'] === 'string' ? req.headers['mcp-session-id'].trim() : '';
      const isInitialize = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        && (parsed as { method?: unknown }).method === 'initialize';
      if (sidHeader && !isInitialize && !this.sessions.has(sidHeader)) {
        res.statusCode = 404;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify(rpcError(null, -32001, 'Unknown or expired MCP-Session-Id')));
        return;
      }

      const ac = new AbortController();
      const onClose = () => {
        if (!res.writableEnded) ac.abort();
      };
      req.once('close', onClose);
      res.once('close', onClose);
      try {
        const out = await this.handleMessage(parsed as JsonRpcRequest, ac.signal);
        const negotiatedVersion = out.protocolVersion
          ?? (sidHeader ? this.sessions.get(sidHeader) : undefined)
          ?? (typeof req.headers['mcp-protocol-version'] === 'string' && (SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(req.headers['mcp-protocol-version'])
            ? req.headers['mcp-protocol-version']
            : DEFAULT_PROTOCOL_VERSION);
        res.setHeader('MCP-Protocol-Version', negotiatedVersion);
        if (out.sessionId) {
          res.setHeader('MCP-Session-Id', out.sessionId);
        }
        if (!out.response) {
          res.statusCode = 202;
          res.end();
          return;
        }
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify(out.response));
      } finally {
        req.removeListener('close', onClose);
        res.removeListener('close', onClose);
      }
    } finally {
      this.inFlight = Math.max(0, this.inFlight - 1);
    }
  }

  private readBody(req: http.IncomingMessage): Promise<
    | { ok: true; text: string }
    | { ok: false; status: number; code: number; message: string }
  > {
    return new Promise((resolveBody) => {
      const chunks: Buffer[] = [];
      let total = 0;
      let done = false;
      const finish = (val: { ok: true; text: string } | { ok: false; status: number; code: number; message: string }) => {
        if (done) return;
        done = true;
        resolveBody(val);
      };
      req.on('data', (chunk: Buffer) => {
        total += chunk.length;
        if (total > MAX_BODY_BYTES) {
          finish({ ok: false, status: 413, code: -32600, message: 'Payload too large' });
          req.resume();
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => finish({ ok: true, text: Buffer.concat(chunks).toString('utf8') }));
      req.on('error', () => finish({ ok: false, status: 400, code: -32600, message: 'Request stream error' }));
    });
  }

  private async handleMessage(
    msg: JsonRpcRequest,
    signal: AbortSignal,
  ): Promise<{ response?: JsonRpcResponse; sessionId?: string; protocolVersion?: string }> {
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
      return { response: rpcError(null, -32600, 'Invalid Request') };
    }
    const rec = msg as Record<string, unknown>;
    const hasId = msg.id !== undefined;
    const id = hasId ? (msg.id ?? null) : null;
    // Client JSON-RPC responses (no method, has result or error) get 202 Accepted per Streamable HTTP spec.
    if (msg.jsonrpc === '2.0' && msg.method === undefined && ('result' in rec || 'error' in rec)) {
      return {};
    }
    if (msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
      return hasId ? { response: rpcError(id, -32600, 'Invalid Request') } : {};
    }
    // Notifications have no id and expect no JSON-RPC response body.
    if (!hasId) {
      return {};
    }

    switch (msg.method) {
      case 'initialize': {
        const params = (msg.params && typeof msg.params === 'object')
          ? (msg.params as { protocolVersion?: unknown })
          : {};
        const requested = typeof params.protocolVersion === 'string' ? params.protocolVersion : '';
        const protocolVersion = (SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(requested)
          ? requested
          : DEFAULT_PROTOCOL_VERSION;
        const sessionId = randomBytes(16).toString('hex');
        if (this.sessions.size >= MAX_SESSIONS) {
          const oldest = this.sessions.keys().next().value;
          if (oldest !== undefined) this.sessions.delete(oldest);
        }
        this.sessions.set(sessionId, protocolVersion);
        return {
          sessionId,
          protocolVersion,
          response: {
            jsonrpc: '2.0',
            id,
            result: {
              protocolVersion,
              capabilities: {
                tools: { listChanged: false },
              },
              serverInfo: {
                name: 'openps',
                version: this.version,
              },
            },
          },
        };
      }

      case 'ping':
        return { response: { jsonrpc: '2.0', id, result: {} } };

      case 'tools/list':
        return {
          response: {
            jsonrpc: '2.0',
            id,
            result: { tools: this.toolListPayload },
          },
        };

      case 'tools/call':
        return { response: await this.handleToolCall(id, msg.params, signal) };

      default:
        return { response: rpcError(id, -32601, `Method not found: ${msg.method}`) };
    }
  }

  private async handleToolCall(
    id: string | number | null,
    params: unknown,
    signal: AbortSignal,
  ): Promise<JsonRpcResponse> {
    if (!params || typeof params !== 'object') {
      return rpcError(id, -32602, 'Invalid params: expected object');
    }
    const { name, arguments: rawArgs } = params as { name?: unknown; arguments?: unknown };
    if (typeof name !== 'string' || !name) {
      return rpcError(id, -32602, 'Invalid params: missing tool name');
    }
    const tool = this.toolsByName.get(name);
    if (!tool) {
      return rpcError(id, -32602, `Unknown tool: ${name}`);
    }
    if (rawArgs !== undefined && (typeof rawArgs !== 'object' || rawArgs === null || Array.isArray(rawArgs))) {
      return rpcError(id, -32602, 'Invalid params: arguments must be an object');
    }
    const args = (rawArgs as Record<string, unknown> | undefined) ?? {};
    try {
      const result = await tool.invoke(args, signal);
      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: result.text }],
          ...(result.isError ? { isError: true } : {}),
        },
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.log?.(`OpenPS MCP tool ${name} failed: ${message}`);
      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: message }],
          isError: true,
        },
      };
    }
  }
}
