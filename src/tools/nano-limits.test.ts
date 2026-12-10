// The Nano lane obeys every spend limit an EVM/Solana/Casper payment obeys:
// the caller's per-call narrowing limits (max_price_usd, expected_pay_to,
// allowed_chains), the policy gate (chain allowlist, recipient allowlist),
// the explicit network mode, the shared counted-spend ledger and the optional
// cross-chain ceiling. Every refusal must send nothing and write no payment
// row. Hermetic: an injected recording sender (no node, no money), mocked
// fetch, a temp ledger and an empty temp directory.
import { strict as assert } from 'node:assert';
import { after, afterEach, beforeEach, it } from 'node:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const dir = mkdtempSync(join(tmpdir(), 'x402-nano-limits-'));
process.env.X402_NETWORK_MODE = 'mainnet';
const env = { ...process.env };
const LEDGER = join(dir, 'ledger.jsonl');
const DIRECTORY = join(dir, 'endpoints.json');
process.env.PAYMENT_LOG_PATH = LEDGER;
process.env.X402_DIRECTORY_PATH = DIRECTORY;
writeFileSync(DIRECTORY, JSON.stringify({ endpoints: [], categories: [], last_updated: '2026-11-29' }), 'utf8');
const { registerFetchTool } = await import('./fetch.js');
const { _setNanoSenderForTests } = await import('../nano/client.js');
const { nanoBudget, _resetNanoBudgetForTests } = await import('../nano/budget.js');
const { getDailySpent, isCountedSpend } = await import('../payment-utils.js');

const originalFetch = globalThis.fetch;
function restoreEnv(): void {
  process.env = { ...env, PAYMENT_LOG_PATH: LEDGER, X402_DIRECTORY_PATH: DIRECTORY };
}
beforeEach(() => { rmSync(LEDGER, { force: true }); _resetNanoBudgetForTests(); });
afterEach(() => { globalThis.fetch = originalFetch; _setNanoSenderForTests(undefined); restoreEnv(); });
after(() => { process.env = env; rmSync(dir, { recursive: true, force: true }); });

function handler() {
  let callback: any;
  registerFetchTool({ tool: (_n: unknown, _d: unknown, _s: unknown, fn: unknown) => { callback = fn; } } as any);
  return callback;
}
// A checksum-valid nano_ address used only as a fixture payee.
const PAY_TO = 'nano_3t6k35gi95xu6tergt6p69ck76ogmitsa8mnijtpxm9fkcm736xtoncuohr3';
const ONE_MILLI_XNO = '1000000000000000000000000000'; // 0.001 XNO in raw
const HASH = 'C0FFEE'.repeat(10) + 'ABCD';
const offer = { scheme: 'exact', network: 'nano:mainnet', asset: 'XNO', payTo: PAY_TO, amount: ONE_MILLI_XNO, maxTimeoutSeconds: 60, extra: {} };
function challenge() {
  const payload = JSON.stringify({ x402Version: 2, resource: { url: 'https://example.invalid', description: '', mimeType: 'text/plain' }, accepts: [offer] });
  return new Response(payload, { status: 402, headers: { 'payment-required': Buffer.from(payload).toString('base64') } });
}
function enableNano(call = '0.001', daily = '0.01'): void {
  process.env.X402_POLICY_NETWORKS = 'base,solana,casper,nano';
  process.env.X402_POLICY_TOKENS = 'USDC,wCSPR,XNO';
  process.env.NANO_MAX_PAYMENT_PER_CALL = call;
  process.env.NANO_MAX_DAILY_SPEND = daily;
}
/** Records every send; `mode` decides what the fake node does. */
function fakeSender(mode: 'confirm' | 'publish-then-fail' = 'confirm') {
  const sends: any[] = [];
  _setNanoSenderForTests({
    send: async (req: any) => {
      sends.push(req);
      req.onPublished?.(HASH);
      if (mode === 'publish-then-fail') throw new Error('confirmation timed out');
      return HASH;
    },
  });
  return sends;
}
/** 402 until a payment-signature arrives, then 200. */
function server(): () => number {
  let calls = 0;
  globalThis.fetch = async (input: any, init?: any) => {
    calls++;
    const headers = new Headers(input instanceof Request ? input.headers : init?.headers);
    if (!headers.get('payment-signature')) return challenge();
    return new Response('{"ok":true}', { status: 200 });
  };
  return () => calls;
}
function ledgerRows(): any[] {
  if (!existsSync(LEDGER)) return [];
  return readFileSync(LEDGER, 'utf8').split('\n').filter((l) => l.trim() !== '').map((l) => JSON.parse(l));
}
async function call(args: Record<string, unknown>): Promise<any> {
  return JSON.parse((await handler()({ url: 'https://example.invalid', ...args })).content[0].text);
}
/** A refusal sent nothing, wrote no row and moved no counter. */
function assertRefusedBeforeSend(result: any, sends: any[], code: string): void {
  assert.ok((result.reasons ?? []).some((r: any) => r.code === code) || String(result.error).includes(code), `expected ${code}: ${JSON.stringify(result)}`);
  assert.equal(sends.length, 0, 'nothing was sent');
  assert.equal(ledgerRows().length, 0, 'no payment row for a refusal');
  assert.equal(nanoBudget.getDailySpent(), 0n, 'the Nano counter did not move');
}

// ---- per-call price -------------------------------------------------------

it('nano limits: max_price_usd on the raw-priced Nano rail is PER_CALL_LIMIT_UNSUPPORTED before any send', async () => {
  enableNano(); const sends = fakeSender(); server();
  assertRefusedBeforeSend(await call({ max_price_usd: 1000 }), sends, 'PER_CALL_LIMIT_UNSUPPORTED');
});

it('nano limits: an offer above NANO_MAX_PAYMENT_PER_CALL is refused before any send', async () => {
  enableNano('0.0005'); const sends = fakeSender(); server();
  const result = await call({});
  assert.match(result.error, /Nano per-call budget exceeded/);
  assert.equal(sends.length, 0); assert.equal(ledgerRows().length, 0);
});

it('nano limits: a malformed max_price_usd is PER_CALL_LIMIT_INVALID, never ignored', async () => {
  enableNano(); const sends = fakeSender(); server();
  assertRefusedBeforeSend(await call({ max_price_usd: -1 }), sends, 'PER_CALL_LIMIT_INVALID');
});

// ---- recipient -------------------------------------------------------------

it('nano limits: expected_pay_to unequal to the selected Nano payTo is PAY_TO_MISMATCH before any send', async () => {
  enableNano(); const sends = fakeSender(); server();
  assertRefusedBeforeSend(await call({ expected_pay_to: PAY_TO.slice(0, -1) + '4' }), sends, 'PAY_TO_MISMATCH');
});

it('nano limits: expected_pay_to equal to the selected Nano payTo pays once', async () => {
  enableNano(); const sends = fakeSender(); server();
  const result = await call({ expected_pay_to: PAY_TO });
  assert.equal(result.paid, true); assert.equal(sends.length, 1);
});

it('nano limits: a policy recipient allowlist that omits the Nano payTo refuses with RECIPIENT_NOT_ALLOWED before any send', async () => {
  enableNano(); const sends = fakeSender(); server();
  const policyPath = join(dir, 'policy-recipients.json');
  writeFileSync(policyPath, JSON.stringify({
    payments: { enabled: true, maxPerRequest: 0.5, maxDaily: 10 },
    networks: { allowed: ['base', 'solana', 'casper', 'nano'] },
    tokens: { allowed: ['USDC', 'wCSPR', 'XNO'] },
    recipients: { mode: 'allowlist', allowed: ['0x833589fcd6edb6e08f4c7c32d4f71b54bda02913'], perService: {}, known: {} },
  }), 'utf8');
  process.env.POLICY_CONFIG_PATH = policyPath;
  const result = await call({});
  assert.notEqual(result.policy_decision, 'ALLOW', JSON.stringify(result));
  assertRefusedBeforeSend(result, sends, 'RECIPIENT_NOT_ALLOWED');
});

// ---- chain -----------------------------------------------------------------

it('nano limits: allowed_chains without nano refuses an auto-detected Nano offer with CHAIN_NOT_ALLOWED', async () => {
  enableNano(); const sends = fakeSender(); server();
  assertRefusedBeforeSend(await call({ allowed_chains: ['base', 'solana'] }), sends, 'CHAIN_NOT_ALLOWED');
});

it('nano limits: allowed_chains without nano refuses a forced Nano call with CHAIN_NOT_ALLOWED', async () => {
  enableNano(); const sends = fakeSender(); server();
  assertRefusedBeforeSend(await call({ chain: 'nano', allowed_chains: ['casper'] }), sends, 'CHAIN_NOT_ALLOWED');
});

it('nano limits: allowed_chains listing nano pays exactly once', async () => {
  enableNano(); const sends = fakeSender(); server();
  const result = await call({ allowed_chains: ['nano'] });
  assert.equal(result.paid, true); assert.equal(sends.length, 1);
});

it('nano limits: the policy chain allowlist without nano refuses with CHAIN_NOT_ALLOWED before any send', async () => {
  enableNano(); process.env.X402_POLICY_NETWORKS = 'base,solana,casper';
  const sends = fakeSender(); server();
  const result = await call({});
  assert.equal(result.policy_decision, 'DENY');
  assertRefusedBeforeSend(result, sends, 'CHAIN_NOT_ALLOWED');
});

// ---- network mode ------------------------------------------------------------

it('nano limits: devnet mode refuses the nano:mainnet offer with CHAIN_NOT_ALLOWED before any send', async () => {
  enableNano(); process.env.X402_NETWORK_MODE = 'devnet';
  const sends = fakeSender(); server();
  const result = await call({});
  assertRefusedBeforeSend(result, sends, 'CHAIN_NOT_ALLOWED');
});

it('nano limits: no network mode with a configured Nano wallet refuses with NETWORK_NOT_CONFIGURED before the probe', async () => {
  enableNano(); delete process.env.X402_NETWORK_MODE;
  process.env.NANO_WALLET_ID = '<test-wallet-id>';
  const sends = fakeSender(); const calls = server();
  const result = await call({});
  assertRefusedBeforeSend(result, sends, 'NETWORK_NOT_CONFIGURED');
  assert.equal(calls(), 0, 'refused before the probe');
});

it('nano limits: no network mode refuses the Nano leg even when the sender is injected', async () => {
  enableNano(); delete process.env.X402_NETWORK_MODE;
  const sends = fakeSender(); server();
  assertRefusedBeforeSend(await call({}), sends, 'NETWORK_NOT_CONFIGURED');
});

// ---- counted-spend ledger ------------------------------------------------------

it('nano limits: a paid Nano call is a counted row in the shared ledger and a restart rebuilds the daily cap from it', async () => {
  enableNano('0.001', '0.001'); const sends = fakeSender(); server();
  const usdBefore = getDailySpent();
  const result = await call({});
  assert.equal(result.paid, true); assert.equal(sends.length, 1);
  const rows = ledgerRows();
  // The write-ahead row (before the send) and the outcome row share a send_id.
  assert.equal(rows.length, 2);
  assert.equal(rows[0].write_ahead, true); assert.equal(rows[0].status, 'authorized_unserved');
  assert.equal(rows[0].send_id, rows[1].send_id);
  assert.equal(rows[1].chain, 'nano'); assert.equal(rows[1].status, 'success');
  assert.equal(rows[1].amount_raw, ONE_MILLI_XNO); assert.equal(typeof rows[1].amount_raw, 'string');
  assert.equal(isCountedSpend(rows[1], Date.now()), true, 'the shared predicate counts the row');
  assert.equal(getDailySpent(), usdBefore, 'XNO never enters the USD counters');
  // A restart: the in-memory counter is gone, the ledger is not.
  _resetNanoBudgetForTests();
  assert.equal(nanoBudget.getDailySpent(), BigInt(ONE_MILLI_XNO));
  const second = await call({});
  assert.match(second.error, /Nano daily budget exceeded/);
  assert.equal(sends.length, 1, 'the daily cap held across the restart');
});

it('nano limits: a published send without confirmation is authorized_unserved, counts, and gates the next call', async () => {
  enableNano('0.001', '0.001'); const sends = fakeSender('publish-then-fail'); server();
  const result = await call({});
  assert.equal(result.paid, 'unknown'); assert.equal(result.authorization_sent, true);
  const rows = ledgerRows();
  assert.equal(rows.length, 2); assert.equal(rows[0].write_ahead, true); assert.equal(rows[0].send_id, rows[1].send_id);
  assert.equal(rows[1].status, 'authorized_unserved'); assert.equal(rows[1].expires_at, undefined);
  assert.equal(rows[1].tx_hash, HASH);
  assert.equal(isCountedSpend(rows[1], Date.now() + 2 * 60 * 60 * 1000), true, 'counts past any intent TTL');
  _resetNanoBudgetForTests();
  const second = await call({});
  assert.match(second.error, /Nano daily budget exceeded/);
  assert.equal(sends.length, 1);
});

it('nano limits: a confirmed send the server does not serve is settled_unserved and stays counted', async () => {
  enableNano(); fakeSender();
  globalThis.fetch = async (input: any, init?: any) => {
    const headers = new Headers(input instanceof Request ? input.headers : init?.headers);
    if (headers.get('payment-signature')) return new Response('{"error":"unknown block"}', { status: 500 });
    return challenge();
  };
  const result = await call({});
  assert.equal(result.paid, true); assert.equal(result.accepted, false);
  const row = ledgerRows().at(-1);
  assert.equal(row.status, 'settled_unserved'); assert.equal(row.http_status, 500);
  assert.equal(isCountedSpend(row, Date.now()), true);
});

// ---- cross-chain ceiling and the budget registry -----------------------------------

it('nano limits: MAX_DAILY_SPEND_TOTAL_USD refuses the unpriceable Nano rail with RAIL_DISABLED_NO_RATE before any send', async () => {
  enableNano(); process.env.MAX_DAILY_SPEND_TOTAL_USD = '100';
  const sends = fakeSender(); server();
  const result = await call({});
  assert.match(result.error, /RAIL_DISABLED_NO_RATE/);
  assert.equal(sends.length, 0); assert.equal(ledgerRows().length, 0);
});

it('nano limits: X402_RATE_XNO_USD does not lift the ceiling refusal (a 30-decimal rail cannot be priced into the USD total)', async () => {
  enableNano(); process.env.MAX_DAILY_SPEND_TOTAL_USD = '100'; process.env.X402_RATE_XNO_USD = '1';
  const sends = fakeSender(); server();
  const result = await call({});
  assert.match(result.error, /RAIL_DISABLED_NO_RATE/);
  assert.equal(sends.length, 0); assert.equal(ledgerRows().length, 0);
});
