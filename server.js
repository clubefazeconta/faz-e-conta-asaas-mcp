import express from 'express';
import { timingSafeEqual } from 'node:crypto';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '64kb' }));

const { ASAAS_API_KEY, MCP_ACCESS_TOKEN, ASAAS_ENV = 'sandbox', AUTH0_ISSUER, AUTH0_AUDIENCE, PUBLIC_BASE_URL, ALLOWED_AUTH0_SUB } = process.env;
if (!ASAAS_API_KEY) throw new Error('Configure ASAAS_API_KEY.');
const oauthEnabled = Boolean(AUTH0_ISSUER && AUTH0_AUDIENCE && PUBLIC_BASE_URL);
if (oauthEnabled && !ALLOWED_AUTH0_SUB) throw new Error('Configure ALLOWED_AUTH0_SUB para restringir o acesso OAuth.');
if (!oauthEnabled && (!MCP_ACCESS_TOKEN || MCP_ACCESS_TOKEN.length < 32)) {
  throw new Error('Configure OAuth ou MCP_ACCESS_TOKEN (mínimo 32 caracteres).');
}
if (oauthEnabled && !/^https:\/\//.test(PUBLIC_BASE_URL)) throw new Error('PUBLIC_BASE_URL deve ser HTTPS.');
const issuer = oauthEnabled ? AUTH0_ISSUER.replace(/\/$/, '') + '/' : undefined;
const jwks = oauthEnabled ? createRemoteJWKSet(new URL('.well-known/jwks.json', issuer)) : undefined;
if (!['sandbox', 'production'].includes(ASAAS_ENV)) throw new Error('ASAAS_ENV inválido');
const base = ASAAS_ENV === 'sandbox' ? 'https://api-sandbox.asaas.com/v3' : 'https://api.asaas.com/v3';

async function authorized(req) {
  if (oauthEnabled) {
    const token = (req.headers.authorization || '').match(/^Bearer (.+)$/)?.[1];
    if (!token) return false;
    try {
      const { payload } = await jwtVerify(token, jwks, { issuer, audience: AUTH0_AUDIENCE, algorithms: ['RS256'] });
      return payload.sub === ALLOWED_AUTH0_SUB;
    } catch { return false; }
  }
  const header = req.headers.authorization || '';
  if (!header.startsWith('Bearer ')) return false;
  const a = Buffer.from(header.slice(7));
  const b = Buffer.from(MCP_ACCESS_TOKEN);
  return a.length === b.length && timingSafeEqual(a, b);
}
async function getAsaas(path, params = {}) {
  const url = new URL(base + path);
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== '') url.searchParams.set(key, String(value));
  }
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15000);
  try {
    const response = await fetch(url, {
      method: 'GET',
      headers: { access_token: ASAAS_API_KEY, accept: 'application/json', 'User-Agent': 'faz-e-conta-mcp/0.1' },
      signal: controller.signal
    });
    if (!response.ok) throw new Error(`Falha na consulta ao Asaas (HTTP ${response.status}).`);
    return await response.json();
  } finally {
    clearTimeout(timeout);
  }
}
function createServer() {
  const server = new McpServer({ name: 'faz-e-conta-asaas', version: '0.1.0' });
  const output = (data) => ({ content: [{ type: 'text', text: JSON.stringify(data) }] });
  server.tool('consultar_saldo', 'Consulta saldo Asaas (somente leitura)', {}, async () => output(await getAsaas('/finance/balance')));
  server.tool('listar_cobrancas', 'Lista cobranças Asaas (somente leitura)', {
    status: z.enum(['PENDING', 'RECEIVED', 'CONFIRMED', 'OVERDUE', 'REFUNDED', 'RECEIVED_IN_CASH']).optional(),
    limit: z.number().int().min(1).max(50).default(20),
    offset: z.number().int().min(0).default(0)
  }, async ({ status, limit, offset }) => output(await getAsaas('/payments', { status, limit, offset })));
  server.tool('consultar_cobranca', 'Consulta cobrança por ID (somente leitura)', {
    id: z.string().regex(/^pay_[A-Za-z0-9]+$/)
  }, async ({ id }) => output(await getAsaas('/payments/' + encodeURIComponent(id))));
  return server;
}
app.get('/health', (_req, res) => res.json({ status: 'ok', auth: oauthEnabled ? 'oauth' : 'bearer' }));
for (const path of ['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp']) {
  app.get(path, (_req, res) => {
    if (!oauthEnabled) return res.sendStatus(404);
    res.json({ resource: PUBLIC_BASE_URL.replace(/\/$/, '') + '/mcp', authorization_servers: [issuer], bearer_methods_supported: ['header'] });
  });
}
app.all('/mcp', async (req, res) => {
  if (!(await authorized(req))) {
    res.set('WWW-Authenticate', oauthEnabled ? 'Bearer resource_metadata="' + PUBLIC_BASE_URL.replace(/\/$/, '') + '/.well-known/oauth-protected-resource/mcp"' : 'Bearer realm="Faz e Conta MCP"');
    return res.status(401).json({ error: 'Unauthorized' });
  }
  const server = createServer();
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  res.on('close', () => { transport.close().catch(() => {}); server.close().catch(() => {}); });
  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch {
    if (!res.headersSent) res.status(500).json({ error: 'Internal server error' });
  }
});
app.listen(Number(process.env.PORT) || 3000, '0.0.0.0');
