/**
 * [INPUT]: Streamable HTTP JSON-RPC 2.0 requests on `/mcp` from ACP servers.
 * [OUTPUT]: MCP `initialize`, `ping`, `tools/list`, `tools/call`, SSE `list_changed`.
 * [POS]: Companion transport for `mcp-bridge.ts` (ACP 1.6.4 only supports HTTP MCP).
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import { readJsonBody } from './read-json-body.ts'
import type { ToolChangeHub } from './tool-change-hub.ts'

export interface HttpMcpCaptureResponse {
  status: number
  body: unknown
  writableEnded: boolean
  destroyed: boolean
  writeHead: (status: number) => void
  end: (buf?: unknown) => void
  once: (event: string, fn: (...args: unknown[]) => void) => ServerResponse
  off: (event: string, fn: (...args: unknown[]) => void) => ServerResponse
}

export interface HttpMcpDeps {
  maxBodyBytes: number
  rawRoute: string
  toolChanges: ToolChangeHub
  sendJson: (res: ServerResponse, status: number, body: unknown) => void
  listTools: (res: ServerResponse) => Promise<void>
  callTool: (req: IncomingMessage, res: ServerResponse) => Promise<void>
}

interface RawMcpTool {
  name: string
  dshName?: string
  description?: string
  inputSchema?: Record<string, unknown>
  [key: string]: unknown
}

function createCaptureResponse(target: ServerResponse): HttpMcpCaptureResponse {
  const cap: HttpMcpCaptureResponse = {
    status: 200,
    body: null,
    writableEnded: false,
    destroyed: false,
    writeHead(status: number) {
      cap.status = status
    },
    end(buf?: unknown) {
      cap.writableEnded = true
      if (buf != null) {
        try {
          cap.body = JSON.parse(String(buf))
        } catch {
          cap.body = String(buf)
        }
      }
    },
    once(event, fn) {
      return target.once(event, fn)
    },
    off(event, fn) {
      return target.off(event, fn)
    },
  }
  return cap
}

function createSyntheticCallRequest(originReq: IncomingMessage, payload: Buffer): IncomingMessage {
  const fakeReq = {
    headers: originReq.headers,
    on(event: string, fn: (arg?: unknown) => void) {
      if (event === 'data') fn(payload)
      else if (event === 'end') fn()
      return fakeReq
    },
    once(event: string, fn: (...args: unknown[]) => void) {
      return originReq.once(event, fn)
    },
    off(event: string, fn: (...args: unknown[]) => void) {
      return originReq.off(event, fn)
    },
  }
  return fakeReq as unknown as IncomingMessage
}

function serveSse(req: IncomingMessage, res: ServerResponse, toolChanges: ToolChangeHub, rawRoute: string): void {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
  })
  res.write(': connected\n\n')
  const abort = new AbortController()
  const onClose = (): void => { abort.abort() }
  req.once('close', onClose)
  res.once('close', onClose)
  void (async () => {
    let epoch = toolChanges.current(rawRoute)
    while (!abort.signal.aborted && !res.writableEnded && !res.destroyed) {
      const next = await toolChanges.waitForChange(epoch, 25_000, abort.signal, rawRoute)
      if (abort.signal.aborted || res.writableEnded || res.destroyed) break
      if (next > epoch) {
        epoch = next
        try {
          res.write('event: message\ndata: {"jsonrpc":"2.0","method":"notifications/tools/list_changed"}\n\n')
        } catch {
          break
        }
      } else {
        try {
          res.write(': ping\n\n')
        } catch {
          break
        }
      }
    }
  })().finally(() => {
    req.off('close', onClose)
    res.off('close', onClose)
    try {
      if (!res.writableEnded) res.end()
    } catch {
      // socket already closed
    }
  })
}

async function handleToolsList(res: ServerResponse, deps: HttpMcpDeps, ok: (r: unknown) => void, fail: (c: number, m: string) => void): Promise<void> {
  const cap = createCaptureResponse(res)
  await deps.listTools(cap as unknown as ServerResponse)
  const body = cap.body as { tools?: RawMcpTool[] } | null
  if (cap.status !== 200 || !Array.isArray(body?.tools)) {
    return fail(-32603, 'bridge /tools failed: ' + JSON.stringify(cap.body))
  }
  const tools = body.tools.map(({ dshName, ...rest }) => ({
    ...rest,
    description: rest.description || dshName || rest.name,
    inputSchema: rest.inputSchema || { type: 'object' },
  }))
  ok({ tools })
}

async function handleToolsCall(
  req: IncomingMessage,
  res: ServerResponse,
  params: Record<string, unknown> | undefined,
  deps: HttpMcpDeps,
  ok: (r: unknown) => void,
  fail: (c: number, m: string) => void,
): Promise<void> {
  const toolName = String(params?.name ?? '')
  const toolArgs = params?.arguments && typeof params.arguments === 'object' ? params.arguments : {}
  const listCap = createCaptureResponse(res)
  await deps.listTools(listCap as unknown as ServerResponse)
  const listBody = listCap.body as { tools?: RawMcpTool[]; reason?: unknown } | null
  const tools = Array.isArray(listBody?.tools) ? listBody.tools : []
  const hit = tools.find((t) => t.name === toolName) ?? tools.find((t) => t.dshName === toolName)
  if (!hit) {
    const reason = typeof listBody?.reason === 'string' && listBody.reason !== '' ? ` (${listBody.reason})` : ''
    return fail(-32602, `unknown tool: ${toolName}${reason}`)
  }
  const payload = Buffer.from(JSON.stringify({ dshName: hit.dshName ?? hit.name, arguments: toolArgs }), 'utf8')
  const callCap = createCaptureResponse(res)
  await deps.callTool(createSyntheticCallRequest(req, payload), callCap as unknown as ServerResponse)
  const out = callCap.body as { ok?: boolean; text?: string; content?: unknown[] } | null
  if (callCap.status !== 200 || !out || typeof out !== 'object' || out.ok !== true) {
    const detail = typeof callCap.body === 'object' ? JSON.stringify(callCap.body) : String(callCap.body ?? callCap.status)
    return ok({ content: [{ type: 'text', text: 'ERROR: ' + detail }], isError: true })
  }
  const content = Array.isArray(out.content) && out.content.length > 0
    ? out.content
    : [{ type: 'text', text: out.text || '' }]
  ok({ content })
}

/** Handle Streamable HTTP JSON-RPC 2.0 requests at `/mcp`. */
export async function handleStreamableHttpMcpRoute(
  req: IncomingMessage,
  res: ServerResponse,
  deps: HttpMcpDeps,
): Promise<void> {
  if (req.method === 'DELETE') {
    res.writeHead(204)
    res.end()
    return
  }
  if (req.method === 'GET') {
    serveSse(req, res, deps.toolChanges, deps.rawRoute)
    return
  }
  if (req.method !== 'POST') {
    res.writeHead(405, { Allow: 'POST, GET, DELETE' })
    res.end()
    return
  }
  const body = await readJsonBody(req, { maxBytes: deps.maxBodyBytes })
  if (body.tooLarge) return deps.sendJson(res, 413, { jsonrpc: '2.0', id: null, error: { code: -32000, message: 'request body too large' } })
  if (body.invalid) return deps.sendJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })
  const msg = body.value as { id?: unknown; method?: unknown; params?: Record<string, unknown> }
  const id = msg.id
  const method = typeof msg.method === 'string' ? msg.method : ''
  const ok = (result: unknown): void => deps.sendJson(res, 200, { jsonrpc: '2.0', id: id ?? null, result })
  const fail = (code: number, message: string): void => deps.sendJson(res, 200, { jsonrpc: '2.0', id: id ?? null, error: { code, message } })

  if (id === undefined || id === null || method.startsWith('notifications/')) {
    res.writeHead(202)
    res.end()
    return
  }
  if (method === 'initialize') {
    const pv = typeof msg.params?.protocolVersion === 'string' && msg.params.protocolVersion !== ''
      ? msg.params.protocolVersion
      : '2025-11-25'
    return ok({
      protocolVersion: pv,
      capabilities: { tools: { listChanged: true } },
      serverInfo: { name: 'dsh-agy-link-bridge', version: '0.3.0' },
    })
  }
  if (method === 'ping') return ok({})
  if (method === 'tools/list') return handleToolsList(res, deps, ok, fail)
  if (method === 'tools/call') return handleToolsCall(req, res, msg.params, deps, ok, fail)
  fail(-32601, 'method not found: ' + method)
}
