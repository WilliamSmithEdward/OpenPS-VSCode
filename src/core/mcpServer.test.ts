import * as http from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { extractToolResultText, MCP_ENDPOINT_PATH, OpenPsMcpServer, type McpToolDefinition } from '../mcpServer';

function httpRequest(
  port: number,
  options: {
    method: string;
    path?: string;
    headers?: Record<string, string>;
    body?: string;
  },
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method: options.method,
        path: options.path ?? MCP_ENDPOINT_PATH,
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        }));
      },
    );
    req.on('error', reject);
    if (options.body !== undefined) req.write(options.body);
    req.end();
  });
}

describe('OpenPsMcpServer (Streamable HTTP)', () => {
  let server: OpenPsMcpServer | undefined;

  afterEach(() => {
    server?.dispose();
    server = undefined;
  });

  const sampleTools: McpToolDefinition[] = [
    {
      name: 'openps_echo',
      description: 'Echoes text.',
      inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
      annotations: { title: 'Echo', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      async invoke(args) {
        return { text: JSON.stringify({ echoed: args.text ?? '' }) };
      },
    },
    {
      name: 'openps_boom',
      description: 'Throws an error.',
      inputSchema: { type: 'object', properties: {} },
      annotations: { title: 'Boom', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      async invoke() {
        throw new Error('synthetic failure');
      },
    },
  ];

  it('enforces Bearer auth, Host/Origin DNS-rebinding guards, and HTTP methods', async () => {
    server = await OpenPsMcpServer.start({ tools: sampleTools, version: '1.0.4' });

    const noAuth = await httpRequest(server.port, { method: 'POST', body: '{}' });
    expect(noAuth.status).toBe(401);

    const badAuth = await httpRequest(server.port, {
      method: 'POST',
      headers: { Authorization: 'Bearer wrong-token' },
      body: '{}',
    });
    expect(badAuth.status).toBe(401);

    const badOrigin = await httpRequest(server.port, {
      method: 'POST',
      headers: { Authorization: `Bearer ${server.token}`, Origin: 'https://evil.example' },
      body: '{}',
    });
    expect(badOrigin.status).toBe(403);

    const badHost = await httpRequest(server.port, {
      method: 'POST',
      headers: { Host: 'evil.example:1234', Authorization: `Bearer ${server.token}` },
      body: '{}',
    });
    expect(badHost.status).toBe(403);

    const getRes = await httpRequest(server.port, {
      method: 'GET',
      headers: { Authorization: `Bearer ${server.token}` },
    });
    expect(getRes.status).toBe(405);

    const notFound = await httpRequest(server.port, {
      method: 'POST',
      path: '/other',
      headers: { Authorization: `Bearer ${server.token}`, 'Content-Type': 'application/json' },
      body: '{}',
    });
    expect(notFound.status).toBe(404);

    const unsupportedType = await httpRequest(server.port, {
      method: 'POST',
      headers: { Authorization: `Bearer ${server.token}`, 'Content-Type': 'text/plain' },
      body: '{}',
    });
    expect(unsupportedType.status).toBe(415);
  });

  it('handles initialize, notifications, ping, tools/list, tools/call, errors, and DELETE', async () => {
    server = await OpenPsMcpServer.start({ tools: sampleTools, version: '1.0.4' });
    const authHeaders = {
      Authorization: `Bearer ${server.token}`,
      'Content-Type': 'application/json',
    };

    const init = await httpRequest(server.port, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }),
    });
    expect(init.status).toBe(200);
    expect(init.headers['mcp-protocol-version']).toBe('2025-06-18');
    const sid = init.headers['mcp-session-id'];
    expect(typeof sid).toBe('string');
    const initJson = JSON.parse(init.body) as { result: { protocolVersion: string; serverInfo: { name: string; version: string } } };
    expect(initJson.result.protocolVersion).toBe('2025-06-18');
    expect(initJson.result.serverInfo).toEqual({ name: 'openps', version: '1.0.4' });

    const clientResp = await httpRequest(server.port, {
      method: 'POST',
      headers: { ...authHeaders, 'MCP-Session-Id': String(sid) },
      body: JSON.stringify({ jsonrpc: '2.0', id: 99, result: {} }),
    });
    expect(clientResp.status).toBe(202);

    const notif = await httpRequest(server.port, {
      method: 'POST',
      headers: { ...authHeaders, 'MCP-Session-Id': String(sid) },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    });
    expect(notif.status).toBe(202);

    const ping = await httpRequest(server.port, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' }),
    });
    expect(ping.status).toBe(200);
    expect(JSON.parse(ping.body).result).toEqual({});

    const list = await httpRequest(server.port, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list' }),
    });
    const listJson = JSON.parse(list.body) as { result: { tools: Array<{ name: string; annotations: { readOnlyHint: boolean } }> } };
    expect(listJson.result.tools.map((t) => t.name)).toEqual(['openps_echo', 'openps_boom']);
    expect(listJson.result.tools[0].annotations.readOnlyHint).toBe(true);

    const callOk = await httpRequest(server.port, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'openps_echo', arguments: { text: 'hello' } } }),
    });
    const callOkJson = JSON.parse(callOk.body) as { result: { content: Array<{ text: string }>; isError?: boolean } };
    expect(callOkJson.result.isError).toBeUndefined();
    expect(JSON.parse(callOkJson.result.content[0].text)).toEqual({ echoed: 'hello' });

    const callErr = await httpRequest(server.port, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'openps_boom', arguments: {} } }),
    });
    const callErrJson = JSON.parse(callErr.body) as { result: { content: Array<{ text: string }>; isError: boolean } };
    expect(callErrJson.result.isError).toBe(true);
    expect(callErrJson.result.content[0].text).toContain('synthetic failure');

    const unknownTool = await httpRequest(server.port, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'openps_nope', arguments: {} } }),
    });
    expect(JSON.parse(unknownTool.body).error.code).toBe(-32602);

    const del = await httpRequest(server.port, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${server.token}`, 'MCP-Session-Id': String(sid) },
    });
    expect(del.status).toBe(204);

    // Requests carrying a terminated or unknown MCP-Session-Id must receive 404 per Streamable HTTP spec
    const afterDel = await httpRequest(server.port, {
      method: 'POST',
      headers: { ...authHeaders, 'MCP-Session-Id': String(sid) },
      body: JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'ping' }),
    });
    expect(afterDel.status).toBe(404);
  });

  it('extracts plain text from LanguageModelToolResult-like objects', () => {
    expect(extractToolResultText({ content: [{ value: 'a' }, { text: 'b' }] })).toBe('ab');
    expect(extractToolResultText({ parts: [{ value: 'x' }] })).toBe('x');
    expect(extractToolResultText('raw')).toBe('raw');
  });
});
