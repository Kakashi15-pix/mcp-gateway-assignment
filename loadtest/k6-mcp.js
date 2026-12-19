// k6 load test for the MCP gateway (streamable HTTP, JSON-RPC over POST /mcp)
//
// Run:
//   k6 run -e BASE_URL=http://<alb-hostname> -e API_KEY=<key> loadtest/k6-mcp.js
//
// Optional env:
//   AUTH_HEADER  header name for the key (default Authorization)
//   AUTH_PREFIX  prefix before the key   (default "Bearer ", use "" for X-API-Key style)
//   TOOL_NAME    tool to call in tools/call; if empty, only tools/list is exercised
//   TOOL_ARGS    JSON string of tool arguments, e.g. '{"limit":5}'
//   PEAK_VUS     peak virtual users (default 100)
//   STEP         step length per stage (default 60s)
//   SUMMARY      path for the json summary (default results/k6-summary.json)

import http from 'k6/http';
import { check, sleep } from 'k6';
import { Trend, Rate, Counter } from 'k6/metrics';

const BASE_URL = (__ENV.BASE_URL || '').replace(/\/$/, '');
const API_KEY = __ENV.API_KEY || '';
const AUTH_HEADER = __ENV.AUTH_HEADER || 'Authorization';
const AUTH_PREFIX = __ENV.AUTH_PREFIX === undefined ? 'Bearer ' : __ENV.AUTH_PREFIX;
const TOOL_NAME = __ENV.TOOL_NAME || '';
const TOOL_ARGS = JSON.parse(__ENV.TOOL_ARGS || '{}');
const PEAK = parseInt(__ENV.PEAK_VUS || '100', 10);
const STEP = __ENV.STEP || '60s';

const toolsListMs = new Trend('mcp_tools_list_ms', true);
const toolsCallMs = new Trend('mcp_tools_call_ms', true);
const rpcOk = new Rate('mcp_rpc_ok');
const rateLimited = new Counter('mcp_429_total');

export const options = {
  stages: [
    { duration: '30s', target: 10 },
    { duration: STEP, target: 10 },
    { duration: '30s', target: 50 },
    { duration: STEP, target: 50 },
    { duration: '30s', target: PEAK },
    { duration: STEP, target: PEAK },
    { duration: '30s', target: 0 },
  ],
  thresholds: {
    http_req_failed: ['rate<0.05'],
    http_req_duration: ['p(95)<2000'],
    mcp_rpc_ok: ['rate>0.95'],
  },
  summaryTrendStats: ['avg', 'min', 'med', 'p(90)', 'p(95)', 'p(99)', 'max'],
};

let ready = false;
let sessionId = '';
let nextId = 1;

function headers() {
  const h = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
  };
  if (API_KEY) h[AUTH_HEADER] = AUTH_PREFIX + API_KEY;
  if (sessionId) h['Mcp-Session-Id'] = sessionId;
  return h;
}

function parseRpc(res) {
  const body = res.body || '';
  const ct = res.headers['Content-Type'] || '';
  try {
    if (ct.indexOf('text/event-stream') !== -1) {
      const lines = body.split('\n').filter((l) => l.indexOf('data:') === 0);
      return lines.length ? JSON.parse(lines[lines.length - 1].slice(5).trim()) : null;
    }
    return JSON.parse(body);
  } catch (e) {
    return null;
  }
}

function rpc(method, params, name) {
  const payload = JSON.stringify({ jsonrpc: '2.0', id: nextId++, method, params: params || {} });
  const res = http.post(`${BASE_URL}/mcp`, payload, { headers: headers(), tags: { name } });
  if (res.status === 429) rateLimited.add(1);
  return res;
}

function init() {
  const res = rpc(
    'initialize',
    {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'k6-loadtest', version: '1.0' },
    },
    'mcp initialize'
  );
  const ok = check(res, { 'initialize 200': (r) => r.status === 200 });
  if (!ok) return;
  sessionId = res.headers['Mcp-Session-Id'] || '';
  http.post(
    `${BASE_URL}/mcp`,
    JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    { headers: headers(), tags: { name: 'mcp initialized' } }
  );
  ready = true;
}

export default function () {
  if (!BASE_URL) throw new Error('set BASE_URL');
  if (!ready) {
    init();
    if (!ready) {
      sleep(1);
      return;
    }
  }

  const list = rpc('tools/list', {}, 'mcp tools/list');
  const listBody = parseRpc(list);
  const listOk = list.status === 200 && listBody && listBody.result !== undefined;
  rpcOk.add(listOk);
  toolsListMs.add(list.timings.duration);
  check(list, { 'tools/list ok': () => listOk });

  if (TOOL_NAME) {
    const call = rpc('tools/call', { name: TOOL_NAME, arguments: TOOL_ARGS }, 'mcp tools/call');
    const callBody = parseRpc(call);
    const callOk =
      call.status === 200 && callBody && callBody.result !== undefined && !callBody.result.isError;
    rpcOk.add(callOk);
    toolsCallMs.add(call.timings.duration);
    check(call, { 'tools/call ok': () => callOk });
  }

  // dashboard root, to cover the ALB path for the UI as well
  const home = http.get(`${BASE_URL}/`, { tags: { name: 'dashboard /' } });
  check(home, { 'dashboard 200': (r) => r.status === 200 });

  sleep(Math.random() * 1 + 0.5);
}

export function handleSummary(data) {
  const out = __ENV.SUMMARY || 'results/k6-summary.json';
  return { [out]: JSON.stringify(data, null, 2) };
}