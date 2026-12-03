// x402_inspect and x402_fetch must agree on a Nano offer: the inspector runs
// the Nano branch's own checks (the shared policy wiring, the explicit
// mainnet mode boundary, offer validation, the raw budgets, the
// RAIL_DISABLED_NO_RATE refusal under MAX_DAILY_SPEND_TOTAL_USD, a configured
// sender) read-only, so an offer it reports payable is one x402_fetch pays,
// and an offer it reports refused is one x402_fetch refuses before any send.
// Also: the free listings carry the Nano rail (unregistered_rails), and an
// unknown-outcome Nano result says a retry sends again. Hermetic: an injected
// recording sender (no node, no money), mocked fetch, temp ledger/state.
import { strict as assert } from 'node:assert';
import { after, afterEach, beforeEach, it } from 'node:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const dir = mkdtempSync(join(tmpdir(), 'x402-nano-inspect-'));
process.env.X402_NETWORK_MODE = 'mainnet';
const env = { ...process.env };
const LEDGER = join(dir, 'ledger.jsonl');
const DIRECTORY = join(dir, 'endpoints.json');
const STATE = join(dir, 'state');
process.env.PAYMENT_LOG_PATH = LEDGER;
process.env.X402_DIRECTORY_PATH = DIRECTORY;
process.env.X402_STATE_DIR = STATE;
writeFileSync(DIRECTORY, JSON.stringify({ endpoints: [], categories: [], last_updated: '2026-12-03' }), 'utf8');
const { registerFetchTool } = await import('./fetch.js');
const { registerInspectTool } = await import('./inspector.js');
const { registerStatusTool } = await import('./status.js');
const { registerCheckPaymentTool } = await import('./check-payment.js');
const { _setNanoSenderForTests } = await import('../nano/client.js');
const { _resetNanoBudgetForTests } = await import('../nano/budget.js');

const originalFetch = globalThis.fetch;
function restoreEnv(): void {
  process.env = { ...env, PAYMENT_LOG_PATH: LEDGER, X402_DIRECTORY_PATH: DIRECTORY, X402_STATE_DIR: STATE };
}
beforeEach(() => { rmSync(LEDGER, { force: true }); _resetNanoBudgetForTests(); });
afterEach(() => { globalThis.fetch = originalFetch; _setNanoSenderForTests(undefined); restoreEnv(); });
after(() => { process.env = env; rmSync(dir, { recursive: true, force: true }); });

function capture(register: (server: any) => void): (args: any) => Promise<any> {
  let callback: any;
  register({ tool: (_n: unknown, _d: unknown, _s: unknown, fn: unknown) => { callback = fn; } });
  return callback;
}
const URL_ = 'https://example.invalid';
// A checksum-valid nano_ address used only as a fixture payee.
const PAY_TO = 'nano_3t6k35gi95xu6tergt6p69ck76ogmitsa8mnijtpxm9fkcm736xtoncuohr3';
const ONE_MILLI_XNO = '1000000000000000000000000000'; // 0.001 XNO in raw
const HASH = 'C0FFEE'.repeat(10) + 'ABCD';
const offer = { scheme: 'exact', network: 'nano:mainnet', asset: 'XNO', payTo: PAY_TO, amount: ONE_MILLI_XNO, maxTimeoutSeconds: 60, extra: {} };
function payload() {
  return { x402Version: 2, resource: { url: URL_, description: '', mimeType: 'text/plain' }, accepts: [offer] };
}
function enableNano(call = '0.001', daily = '0.01'): void {
  process.env.X402_POLICY_NETWORKS = 'base,solana,casper,nano';
  process.env.X402_POLICY_TOKENS = 'USDC,wCSPR,XNO';
  process.env.NANO_MAX_PAYMENT_PER_CALL = call;
  process.env.NANO_MAX_DAILY_SPEND = daily;
}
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
function server(): void {
  globalThis.fetch = async (input: any, init?: any) => {
    const headers = new Headers(input instanceof Request ? input.headers : init?.headers);
    if (!headers.get('payment-signature')) {
      const text = JSON.stringify(payload());
      return new Response(text, { status: 402, headers: { 'payment-required': Buffer.from(text).toString('base64') } });
    }
    return new Response('{"ok":true}', { status: 200 });
  };
}
function ledgerRows(): any[] {
  if (!existsSync(LEDGER)) return [];
  return readFileSync(LEDGER, 'utf8').split('\n').filter((l) => l.trim() !== '').map((l) => JSON.parse(l));
}
/** Inspect the offer payload with a network tripwire: the inspector never fetches. */
async function inspect(): Promise<any> {
  const saved = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async () => { calls++; throw new Error('x402_inspect must make no request for an offer payload'); }) as any;
  try {
    const result = JSON.parse((await capture(registerInspectTool)({ url: URL_, offer: payload() })).content[0].text);
    assert.equal(calls, 0, 'no network call');
    return result;
  } finally {
    globalThis.fetch = saved;
  }
}
async function pay(args: Record<string, unknown> = {}): Promise<any> {
  return JSON.parse((await capture(registerFetchTool)({ url: URL_, ...args })).content[0].text);
}
/** Inspect reports the offer refused with `code`; fetch refuses it before any send. */
async function assertBothRefuse(code: string, fetchMatch: RegExp, sends: any[]): Promise<void> {
  const inspected = await inspect();
  assert.equal(inspected.offers[0].chain, 'nano');
  assert.equal(inspected.offers[0].selectable, false);
  assert.equal(inspected.selection.code, 'NO_PAYABLE_OFFER');
  assert.ok(inspected.selection.rejected.some((r: any) => r.chain === 'nano' && r.reject === code), JSON.stringify(inspected.selection));
  assert.equal(sends.length, 0, 'inspect sent nothing');
  const paid = await pay();
  assert.match(JSON.stringify(paid), fetchMatch);
  assert.notEqual(paid.paid, true);
  assert.equal(sends.length, 0, 'fetch refused before any send');
  assert.equal(ledgerRows().length, 0, 'no payment row');
}

it('nano inspect: a payable nano:mainnet offer is reported payable, and x402_fetch pays it', async () => {
  enableNano(); const sends = fakeSender(); server();
  const inspected = await inspect();
  const entry = inspected.offers[0];
  assert.equal(entry.chain, 'nano');
  assert.equal(entry.symbol, 'XNO');
  assert.equal(entry.amount_atomic, ONE_MILLI_XNO);
  assert.equal(entry.amount_unit, '0.001000000000000000000000000000', 'exact 30-decimal rendering');
  assert.equal(entry.usd_estimate, null, 'XNO is never given an assumed USD value');
  assert.equal(entry.selectable, true);
  assert.equal(entry.rail_budget.verdict, 'within');
  assert.equal(inspected.selection.chain, 'nano');
  assert.equal(inspected.selection.chosen_index, 0);
  assert.equal(inspected.selection.amount_atomic, ONE_MILLI_XNO);
  assert.equal(inspected.selection.budget.rail, 'nano');
  assert.equal(sends.length, 0, 'inspect sent nothing');
  assert.equal(ledgerRows().length, 0, 'inspect wrote nothing');
  const paid = await pay();
  assert.equal(paid.paid, true);
  assert.equal(sends.length, 1);
});

it('nano inspect: MAX_DAILY_SPEND_TOTAL_USD — both report RAIL_DISABLED_NO_RATE', async () => {
  enableNano(); process.env.MAX_DAILY_SPEND_TOTAL_USD = '100';
  const sends = fakeSender(); server();
  await assertBothRefuse('RAIL_DISABLED_NO_RATE', /RAIL_DISABLED_NO_RATE/, sends);
  const inspected = await inspect();
  assert.equal(inspected.offers[0].rail_budget.code, 'RAIL_DISABLED_NO_RATE');
});

it('nano inspect: a policy chain allowlist without nano — both refuse by policy', async () => {
  enableNano(); process.env.X402_POLICY_NETWORKS = 'base,solana,casper';
  const sends = fakeSender(); server();
  await assertBothRefuse('policy_refused', /CHAIN_NOT_ALLOWED/, sends);
});

it('nano inspect: devnet mode — both refuse with CHAIN_NOT_ALLOWED', async () => {
  enableNano(); process.env.X402_NETWORK_MODE = 'devnet';
  const sends = fakeSender(); server();
  await assertBothRefuse('CHAIN_NOT_ALLOWED', /CHAIN_NOT_ALLOWED/, sends);
});

it('nano inspect: no network mode — both refuse with NETWORK_NOT_CONFIGURED', async () => {
  enableNano(); delete process.env.X402_NETWORK_MODE;
  const sends = fakeSender(); server();
  await assertBothRefuse('NETWORK_NOT_CONFIGURED', /NETWORK_NOT_CONFIGURED/, sends);
});

it('nano inspect: an offer above NANO_MAX_PAYMENT_PER_CALL — both refuse on the per-call budget', async () => {
  enableNano('0.0005'); const sends = fakeSender(); server();
  await assertBothRefuse('nano_rail_refused', /Nano per-call budget exceeded/, sends);
  const inspected = await inspect();
  assert.match(inspected.offers[0].rail_budget.reason, /Nano per-call budget exceeded/);
});

it('nano inspect: Nano budgets unset — both refuse (fail closed)', async () => {
  enableNano(); delete process.env.NANO_MAX_PAYMENT_PER_CALL; delete process.env.NANO_MAX_DAILY_SPEND;
  const sends = fakeSender(); server();
  await assertBothRefuse('nano_rail_refused', /configure both Nano budgets/, sends);
});

it('nano inspect: no Nano sender configured — both refuse', async () => {
  enableNano(); server();
  const sends: any[] = [];
  await assertBothRefuse('no_key', /NANO_RPC_URL, NANO_WALLET_ID and NANO_SOURCE_ACCOUNT not set/, sends);
});

it('nano status: x402_status and x402_check_payment list the Nano rail caps and today\'s spend', async () => {
  enableNano('0.001', '0.01'); fakeSender(); server();
  assert.equal((await pay()).paid, true);
  _resetNanoBudgetForTests();
  const status = JSON.parse((await capture(registerStatusTool)({})).content[0].text);
  const nano = status.unregistered_rails.find((r: any) => r.rail === 'nano');
  assert.ok(nano, JSON.stringify(status.unregistered_rails));
  assert.equal(nano.unit, 'XNO');
  assert.equal(nano.per_call_cap, '0.001000000000000000000000000000');
  assert.equal(nano.daily_cap, '0.010000000000000000000000000000');
  assert.equal(nano.spent_today, '0.001000000000000000000000000000', 'rebuilt from the shared ledger');
  assert.equal(nano.remaining_today, '0.009000000000000000000000000000');
  assert.equal(nano.disabled, false);
  assert.ok(!status.rails.some((r: any) => r.rail === 'nano'), 'Nano stays out of the registry (the ceiling cannot price it)');
  const checked = JSON.parse((await capture(registerCheckPaymentTool)({ url: URL_, chain: 'nano', token: 'XNO' })).content[0].text);
  assert.deepEqual(checked.budget.unregistered_rails, status.unregistered_rails, 'both free tools render the same listing');
  process.env.MAX_DAILY_SPEND_TOTAL_USD = '100';
  const ceiling = JSON.parse((await capture(registerStatusTool)({})).content[0].text);
  const disabled = ceiling.unregistered_rails.find((r: any) => r.rail === 'nano');
  assert.equal(disabled.disabled, true);
  assert.equal(disabled.disabled_code, 'RAIL_DISABLED_NO_RATE');
});

it('nano fetch: an unknown-outcome result says a retry sends again', async () => {
  enableNano(); const sends = fakeSender('publish-then-fail'); server();
  const result = await pay();
  assert.equal(result.paid, 'unknown');
  assert.equal(sends.length, 1);
  assert.match(result.retry_note, /sends AGAIN/);
});
