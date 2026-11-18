import express from 'express';
import { timingSafeEqual } from 'node:crypto';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '64kb' }));

const { NOTION_API_KEY, ASAAS_API_KEY, ASAAS_PRODUCTION_API_KEY, MCP_ACCESS_TOKEN, ASAAS_ENV = 'sandbox', AUTH0_ISSUER, AUTH0_AUDIENCE, PUBLIC_BASE_URL, ALLOWED_AUTH0_SUB } = process.env;
if (!['sandbox', 'production'].includes(ASAAS_ENV)) throw new Error('ASAAS_ENV inválido');
const asaasApiKey = ASAAS_ENV === 'production' ? ASAAS_PRODUCTION_API_KEY : ASAAS_API_KEY;
if (!asaasApiKey) throw new Error(`Configure ${ASAAS_ENV === 'production' ? 'ASAAS_PRODUCTION_API_KEY' : 'ASAAS_API_KEY'}.`);
const oauthEnabled = Boolean(AUTH0_ISSUER && AUTH0_AUDIENCE && PUBLIC_BASE_URL);
if (oauthEnabled && !ALLOWED_AUTH0_SUB) throw new Error('Configure ALLOWED_AUTH0_SUB para restringir o acesso OAuth.');
if (!oauthEnabled && (!MCP_ACCESS_TOKEN || MCP_ACCESS_TOKEN.length < 32)) {
  throw new Error('Configure OAuth ou MCP_ACCESS_TOKEN (mínimo 32 caracteres).');
}
if (oauthEnabled && !/^https:\/\//.test(PUBLIC_BASE_URL)) throw new Error('PUBLIC_BASE_URL deve ser HTTPS.');
const issuer = oauthEnabled ? AUTH0_ISSUER.replace(/\/$/, '') + '/' : undefined;
const jwks = oauthEnabled ? createRemoteJWKSet(new URL('.well-known/jwks.json', issuer)) : undefined;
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
      headers: { access_token: asaasApiKey, accept: 'application/json', 'User-Agent': 'faz-e-conta-mcp/0.1' },
      signal: controller.signal
    });
    if (!response.ok) throw new Error(`Falha na consulta ao Asaas (HTTP ${response.status}).`);
    return await response.json();
  } finally {
    clearTimeout(timeout);
  }
}

async function checkNotionAccess() {
  if (!NOTION_API_KEY) return { configured: false, subscribers: 'not_checked', payments: 'not_checked' };
  const sources = {
    subscribers: '35cf9483ef548008aaa6000bc9d63069',
    payments: '365f9483ef5480cfa5b8000b5ae779ac'
  };
  const result = { configured: true };
  for (const [key, id] of Object.entries(sources)) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 10000);
    try {
      const response = await fetch('https://api.notion.com/v1/data_sources/' + id, {
        headers: { Authorization: 'Bearer ' + NOTION_API_KEY, 'Notion-Version': '2025-09-03', accept: 'application/json' },
        signal: controller.signal
      });
      result[key] = response.ok ? 'accessible' : response.status === 403 || response.status === 404 ? 'not_shared_or_missing' : 'http_' + response.status;
    } catch { result[key] = 'connection_error'; }
    finally { clearTimeout(timeout); }
  }
  return result;
}


async function previewProductionPayments() {
  const key = process.env.ASAAS_PRODUCTION_API_KEY;
  if (!key) return { configured: false, message: 'Chave de producao ausente', automationActive: false };
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 12000);
  try {
    const response = await fetch('https://api.asaas.com/v3/payments?limit=50&offset=0', {
      headers: { access_token: key, accept: 'application/json', 'User-Agent': 'faz-e-conta-mcp/0.1' },
      signal: controller.signal
    });
    if (!response.ok) return { configured: true, connected: false, httpStatus: response.status, automationActive: false };
    const body = await response.json();
    const rows = Array.isArray(body.data) ? body.data : [];
    const recurring = rows.filter(p => Boolean(p.subscription));
    const confirmed = recurring.filter(p => ['CONFIRMED', 'RECEIVED'].includes(p.status));
    return {
      configured: true, connected: true, environment: 'production',
      sampled: rows.length, totalPaymentsReported: body.totalCount ?? null,
      hasMore: Boolean(body.hasMore), recurringInSample: recurring.length,
      paidRecurringInSample: confirmed.length, automationActive: false,
      note: 'Amostra de ate 50 cobrancas; nao e uma importacao nem validacao de vinculos com Notion'
    };
  } catch {
    return { configured: true, connected: false, error: 'connection_failed', automationActive: false };
  } finally { clearTimeout(timeout); }
}


async function previewSubscriberMatches() {
  const key = process.env.ASAAS_PRODUCTION_API_KEY;
  if (!key || !NOTION_API_KEY) return { status: 'not_configured', automationActive: false };
  async function readJson(url, headers) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 12000);
    try {
      const r = await fetch(url, { headers, signal: controller.signal });
      if (!r.ok) throw new Error('Consulta de leitura falhou: HTTP ' + r.status);
      return await r.json();
    } finally { clearTimeout(timer); }
  }
  const asaasHeaders = { access_token: key, accept: 'application/json', 'User-Agent': 'faz-e-conta-mcp/0.1' };
  const notionHeaders = { Authorization: 'Bearer ' + NOTION_API_KEY, 'Notion-Version': '2025-09-03', accept: 'application/json' };
  const emails = new Map();
  let notionCursor;
  let notionCount = 0;
  for (let page = 0; page < 20; page++) {
    const url = new URL('https://api.notion.com/v1/data_sources/35cf9483ef548008aaa6000bc9d63069/query');
    // Query is POST in the Notion API; never mutate any page.
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 12000);
    let body;
    try {
      const r = await fetch(url, {
        method: 'POST', headers: { ...notionHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({ page_size: 100, ...(notionCursor ? { start_cursor: notionCursor } : {}) }),
        signal: controller.signal
      });
      if (!r.ok) throw new Error('Notion query HTTP ' + r.status);
      body = await r.json();
    } finally { clearTimeout(timer); }
    for (const row of body.results || []) {
      notionCount++;
      const email = row.properties?.Email?.email?.trim().toLowerCase();
      if (email) emails.set(email, [...(emails.get(email) || []), row.id]);
    }
    if (!body.has_more) { notionCursor = null; break; }
    notionCursor = body.next_cursor;
  }
  if (notionCursor) return { status: 'incomplete_notion_scan', automationActive: false };
  let offset = 0;
  const counts = { total: 0, matched: 0, ambiguous: 0, unmatched: 0, missingEmail: 0 };
  let truncated = false;
  for (let page = 0; page < 20; page++) {
    const url = 'https://api.asaas.com/v3/customers?limit=100&offset=' + offset;
    const body = await readJson(url, asaasHeaders);
    const customers = body.data || [];
    for (const customer of customers) {
      counts.total++;
      const email = customer.email?.trim().toLowerCase();
      if (!email) { counts.missingEmail++; continue; }
      const matches = emails.get(email) || [];
      if (matches.length === 1) counts.matched++;
      else if (matches.length > 1) counts.ambiguous++;
      else counts.unmatched++;
    }
    offset += customers.length;
    if (!body.hasMore || customers.length === 0) break;
    if (page === 19) truncated = true;
  }
  return { status: truncated ? 'partial' : 'ok', notionSubscribers: notionCount,
    asaasCustomers: counts.total, exactEmailMatches: counts.matched,
    ambiguousEmailMatches: counts.ambiguous, noEmailMatches: counts.unmatched,
    missingAsaasEmail: counts.missingEmail, automationActive: false,
    note: 'Somente leitura. Contagem de clientes, nao de assinaturas ativas; nenhum vinculo foi gravado.' };
}


const LINK_EMAILS = [
  'isabel.steenbock@gmail.com',
  'crislaine.dombrovski@gmail.com',
  'silmaralbribeiro@gmail.com'
];
async function prepareAsaasLinks() {
  const key = process.env.ASAAS_PRODUCTION_API_KEY;
  if (!key || !NOTION_API_KEY) throw new Error('Credenciais de producao e Notion obrigatorias');
  async function request(url, headers, method = 'GET', payload) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 12000);
    try {
      const response = await fetch(url, { method, headers: {
        ...headers, ...(payload ? { 'Content-Type': 'application/json' } : {})
      }, ...(payload ? { body: JSON.stringify(payload) } : {}), signal: controller.signal });
      if (!response.ok) throw new Error('API HTTP ' + response.status);
      return response.json();
    } finally { clearTimeout(timer); }
  }
  const ah = { access_token: key, accept: 'application/json', 'User-Agent': 'faz-e-conta-mcp/0.1' };
  const nh = { Authorization: 'Bearer ' + NOTION_API_KEY, 'Notion-Version': '2025-09-03', accept: 'application/json' };
  const customers = [];
  for (let offset = 0; offset < 2000; offset += 100) {
    const result = await request('https://api.asaas.com/v3/customers?limit=100&offset=' + offset, ah);
    customers.push(...(result.data || []));
    if (!result.hasMore) break;
    if (offset === 1900) throw new Error('Paginacao de clientes incompleta');
  }
  const notion = [];
  let cursor;
  for (let page = 0; page < 20; page++) {
    const result = await request('https://api.notion.com/v1/data_sources/35cf9483ef548008aaa6000bc9d63069/query', nh, 'POST',
      { page_size: 100, ...(cursor ? { start_cursor: cursor } : {}) });
    notion.push(...(result.results || []));
    cursor = result.next_cursor;
    if (!result.has_more) break;
    if (page === 19) throw new Error('Paginacao do Notion incompleta');
  }
  const plans = [];
  for (const email of LINK_EMAILS) {
    const ac = customers.filter(x => x.email?.trim().toLowerCase() === email);
    const nc = notion.filter(x => x.properties?.Email?.email?.trim().toLowerCase() === email);
    if (ac.length !== 1 || nc.length !== 1) {
      plans.push({ email, status: 'manual_review', asaasCustomerMatches: ac.length, notionMatches: nc.length });
      continue;
    }
    const subs = [];
    for (let offset = 0; offset < 1000; offset += 100) {
      const data = await request('https://api.asaas.com/v3/subscriptions?customer=' + encodeURIComponent(ac[0].id) + '&limit=100&offset=' + offset, ah);
      subs.push(...(data.data || []).filter(x => x.customer === ac[0].id));
      if (!data.hasMore) break;
      if (offset === 900) throw new Error('Paginacao de assinaturas incompleta');
    }
    const active = subs.filter(x => x.status === 'ACTIVE');
    const eligible = active.length === 1 ? active : subs.length === 1 ? subs : [];
    const existingCustomer = nc[0].properties?.['ID Cliente Asaas']?.rich_text?.map(x => x.plain_text).join('') || '';
    const existingSubscription = nc[0].properties?.['ID Assinatura Asaas']?.rich_text?.map(x => x.plain_text).join('') || '';
    const selected = eligible[0];
    const safe = Boolean(selected && (!existingCustomer || existingCustomer === ac[0].id) &&
      (!existingSubscription || existingSubscription === selected.id));
    plans.push({ email, status: safe ? 'ready' : 'manual_review', customerId: ac[0].id,
      subscriptionId: selected?.id || null, notionPageId: nc[0].id, subscriptionsFound: subs.length,
      activeSubscriptions: active.length, notionStatus: nc[0].properties?.Status?.status?.name || null });
  }
  return { plans, automationActive: false };
}
async function linkApprovedAsaasSubscribers() {
  const preview = await prepareAsaasLinks();
  // All three must be unambiguous. Never partially apply a failed preflight.
  if (preview.plans.some(x => x.status !== 'ready')) return { status: 'manual_review', preview, written: 0 };
  const headers = { Authorization: 'Bearer ' + NOTION_API_KEY, 'Notion-Version': '2025-09-03',
    accept: 'application/json', 'Content-Type': 'application/json' };
  let written = 0;
  for (const plan of preview.plans) {
    const result = await fetch('https://api.notion.com/v1/pages/' + plan.notionPageId, {
      method: 'PATCH', headers,
      body: JSON.stringify({ properties: {
        'ID Cliente Asaas': { rich_text: [{ text: { content: plan.customerId } }] },
        'ID Assinatura Asaas': { rich_text: [{ text: { content: plan.subscriptionId } }] }
      } }), signal: AbortSignal.timeout(12000)
    });
    if (!result.ok) return { status: 'partial_failure', written, error: 'Notion HTTP ' + result.status, automationActive: false };
    written++;
  }
  return { status: 'linked', written, automationActive: false,
    note: 'Apenas IDs atualizados; status financeiro, envios e historico preservados' };
}

function createServer() {
  const server = new McpServer({ name: 'faz-e-conta-asaas', version: '0.1.0' });
  const output = (data) => ({ content: [{ type: 'text', text: JSON.stringify(data) }] });
  server.tool('preparar_vinculos_asaas', 'Auditoria autenticada dos tres assinantes antes da vinculacao, sem escrita', {}, async () => output(await prepareAsaasLinks()));
  server.tool('vincular_tres_assinantes_asaas', 'Vincula apenas Isabel, Crislaine e Silmara pelos emails exatos, com verificacao previa, sem criar envios', {}, async () => output(await linkApprovedAsaasSubscribers()));
  server.tool('conferir_correspondencia_assinantes', 'Compara e-mails de clientes reais do Asaas com assinantes Notion, somente contagens e sem gravar dados', {}, async () => output(await previewSubscriberMatches()));
  server.tool('previsualizar_assinaturas_producao', 'Consulta somente contagens agregadas de cobranças recorrentes reais, sem criar envios nem revelar dados pessoais', {}, async () => output(await previewProductionPayments()));
  server.tool('verificar_acesso_notion', 'Verifica acesso de leitura às duas bases Notion sem expor dados pessoais nem alterar registros', {}, async () => output(await checkNotionAccess()));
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
// Administrative endpoints are protected by the same bearer/OAuth verification as /mcp.
// They are deliberately not accessible by opening a URL in an unauthenticated browser.
app.get('/admin/asaas-links/preview', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (!(await authorized(req))) return res.status(401).json({ error: 'Unauthorized' });
  try {
    const result = await prepareAsaasLinks();
    res.json({ ...result, readyToLink: result.plans.length === 3 && result.plans.every(p => p.status === 'ready') });
  } catch {
    res.status(503).json({ error: 'Preview failed', automationActive: false });
  }
});
app.post('/admin/asaas-links/confirm', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (!(await authorized(req))) return res.status(401).json({ error: 'Unauthorized' });
  // Require a distinct affirmative confirmation, never a GET or an empty POST.
  if (req.body?.confirmation !== 'VINCULAR_ISABEL_CRISLAINE_SILMARA') {
    return res.status(400).json({ error: 'Explicit confirmation required', automationActive: false });
  }
  try {
    const result = await linkApprovedAsaasSubscribers();
    res.status(result.status === 'linked' ? 200 : 409).json(result);
  } catch {
    res.status(503).json({ error: 'Link operation failed; verify Notion before retrying', automationActive: false });
  }
});
app.get('/health', (_req, res) => res.json({ status: 'ok', auth: oauthEnabled ? 'oauth' : 'bearer' }));
let matchCheckCache = null;
let matchCheckAt = 0;
app.get('/health/subscriber-matches', async (_req, res) => {
  // Coarse diagnostic only; no names, emails, identifiers or exact customer counts.
  res.set('Cache-Control', 'no-store');
  if (matchCheckCache && Date.now() - matchCheckAt < 300000) return res.json(matchCheckCache);
  try {
    const result = await previewSubscriberMatches();
    const body = {
      status: result.status,
      hasExactMatches: (result.exactEmailMatches || 0) > 0,
      hasAmbiguousMatches: (result.ambiguousEmailMatches || 0) > 0,
      hasUnmatchedCustomers: (result.noEmailMatches || 0) > 0,
      hasCustomersWithoutEmail: (result.missingAsaasEmail || 0) > 0,
      automationActive: false
    };
    matchCheckCache = body;
    matchCheckAt = Date.now();
    res.json(body);
  } catch {
    res.status(503).json({ status: 'check_failed', automationActive: false });
  }
});
app.get('/health/asaas-production', async (_req, res) => {
  // Only reveal connectivity, never account data or payment counts.
  const result = await previewProductionPayments();
  res.set('Cache-Control', 'no-store');
  res.json({ status: result.connected === true ? 'ok' : 'needs_attention', productionConnected: result.connected === true, automationActive: false });
});
app.get('/health/notion', async (_req, res) => {
  // Public diagnostic returns only coarse availability, never credentials or records.
  const status = await checkNotionAccess();
  res.set('Cache-Control', 'no-store');
  res.json({ status: status.configured && status.subscribers === 'accessible' && status.payments === 'accessible' ? 'ok' : 'needs_attention', subscribers: status.subscribers === 'accessible', payments: status.payments === 'accessible' });
});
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
