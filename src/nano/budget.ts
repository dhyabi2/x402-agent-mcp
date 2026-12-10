import { existsSync, readFileSync } from 'node:fs';
import type { x402Client } from '@x402/fetch';
import { MAX_RAW, toNanoCaip2, xnoToRaw } from './networks.js';
import { assertPayableNanoAccept, nanoAmountRaw } from './accepts.js';
// The SAME ledger resolution and the SAME counted-spend predicate every other
// accounting consumer reads (src/ledger-path.ts, payment-utils isCountedSpend):
// the Nano rail rebuilds its counter from exactly the rows the Casper rail and
// the USD counters read, with no private copy of the status rule.
import { resolveLedger } from '../ledger-path.js';
import { isCountedSpend } from '../payment-utils.js';
// The shared stable refusal code for a rail the cross-chain ceiling cannot price.
import { RAIL_DISABLED_NO_RATE } from '../budget-registry.js';
// The optional cross-chain ceiling: a rail the ceiling cannot price is refused
// outright while it is set (RAIL_DISABLED_NO_RATE).
import { dailyTotalCeilingUsd } from '../reservations.js';

// The ledger location resolves through src/ledger-path.ts, captured once at
// module load exactly like payment-utils (the writer) and casper/budget.ts.
const LEDGER = resolveLedger();
const LEDGER_FILES: string[] = [LEDGER.legacyReadOnly, LEDGER.primary].filter((p): p is string => typeof p === 'string' && p !== '');

const RAW_STRING = /^\d{1,39}$/;

/**
 * Sum the raw counted on Nano on one UTC day, from the shared JSONL ledger.
 *
 * A nano row counts when its timestamp falls on `date` and the shared
 * counted-spend predicate (isCountedSpend) counts it: `success` and
 * `settled_unserved` permanently, `authorized_unserved` (a send was attempted
 * and its outcome is unknown) for the rest of its UTC day, `failed` never.
 * Amounts are parsed as BigInt only. Malformed lines and rows with a
 * malformed amount are skipped; they can only fail to add, never subtract.
 * A missing ledger is zero spend; a ledger that exists but cannot be read
 * throws, so the caller fails closed.
 *
 * One send, one count: x402_fetch writes a write-ahead `authorized_unserved`
 * row BEFORE the send and its outcome row after it, both carrying the same
 * `send_id`. The first counted row of a send_id counts and later rows of the
 * same send_id are skipped, so a crash right after the send still counts the
 * write-ahead row and a completed send is never counted twice. Rows without a
 * send_id (written before the write-ahead record existed) count one by one.
 */
export function nanoSpentFromLedger(paths: string | readonly string[], date: string, nowMs = Date.now()): bigint {
  let total = 0n;
  const countedSends = new Set<string>();
  for (const path of typeof paths === 'string' ? [paths] : paths) {
    if (!existsSync(path)) continue;
    const text = readFileSync(path, 'utf-8');
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      let entry: any;
      try { entry = JSON.parse(line); } catch { continue; }
      if (!entry || typeof entry !== 'object' || entry.chain !== 'nano') continue;
      if (typeof entry.timestamp !== 'string' || entry.timestamp.slice(0, 10) !== date) continue;
      if (!isCountedSpend(entry, nowMs)) continue;
      if (typeof entry.amount_raw !== 'string' || !RAW_STRING.test(entry.amount_raw)) continue;
      const amount = BigInt(entry.amount_raw);
      if (amount > MAX_RAW) continue;
      if (typeof entry.send_id === 'string' && entry.send_id !== '') {
        if (countedSends.has(entry.send_id)) continue;
        countedSends.add(entry.send_id);
      }
      total += amount;
    }
  }
  return total;
}

// The Nano rail's own raw counter (the Casper rail pattern): XNO has no USD
// price at this layer, so the raw per-call/daily budgets are the rail's spend
// binding. Debit before the send block is created, not after an untrusted
// HTTP response. A Nano send is final the moment it confirms, so ambiguous
// failures keep the debit.
//
// The counter is rebuilt from the shared ledger on first use and at every UTC
// day change, so a restart does not reset the daily cap. If the ledger cannot
// be read, getDailySpent() throws and every check() refuses (fail closed),
// retrying the read on the next call.
export class NanoBudget {
  private date = '';
  private spent = 0n;
  constructor(
    private readonly now = () => new Date().toISOString().slice(0, 10),
    private readonly ledgerPaths: () => string | readonly string[] = () => LEDGER_FILES,
  ) {}
  getDailySpent(): bigint {
    const date = this.now();
    if (date !== this.date) {
      let fromLedger: bigint;
      try {
        fromLedger = nanoSpentFromLedger(this.ledgerPaths(), date);
      } catch (err) {
        throw new Error(`Paid Nano requests disabled: cannot read the payment ledger to rebuild today's Nano spend (${(err as Error)?.message ?? err})`);
      }
      this.date = date;
      this.spent = fromLedger;
    }
    return this.spent;
  }
  check(amount: bigint): void {
    // The optional cross-chain ceiling cannot price a 30-decimal unit (the
    // shared USD conversion stops at 18 decimals), so while
    // MAX_DAILY_SPEND_TOTAL_USD is set the Nano rail is refused outright with
    // the shared stable code, before any budget or amount check.
    if (dailyTotalCeilingUsd() !== undefined) {
      throw new Error(`Paid Nano requests disabled while MAX_DAILY_SPEND_TOTAL_USD is set: the ceiling cannot price XNO (code ${RAIL_DISABLED_NO_RATE})`);
    }
    const perCall = process.env.NANO_MAX_PAYMENT_PER_CALL;
    const daily = process.env.NANO_MAX_DAILY_SPEND;
    if (!perCall?.trim() || !daily?.trim()) throw new Error('Paid Nano requests disabled: configure both Nano budgets');
    // Parse operator input as decimal strings; never round or convert to USD.
    const callLimit = xnoToRaw(perCall);
    const dailyLimit = xnoToRaw(daily);
    if (amount <= 0n || callLimit <= 0n || dailyLimit <= 0n) throw new Error('Nano amounts and budgets must be positive');
    if (amount > callLimit) throw new Error('Nano per-call budget exceeded');
    if (this.getDailySpent() + amount > dailyLimit) throw new Error('Nano daily budget exceeded');
  }
  /** Check, then debit. `beforeDebit` runs between the check and the debit,
   * synchronously (the write-ahead ledger record): if it throws, nothing is
   * debited and the throw refuses the send. */
  reserve(amount: bigint, beforeDebit?: () => void): void {
    this.check(amount);
    beforeDebit?.();
    this.spent += amount; // synchronous check+debit prevents concurrent bypass
  }
}

export const nanoBudget = new NanoBudget();

/** Test hook: clear the singleton's in-memory spend and day (the next read
 * rebuilds from the ledger exactly as a restart would). Not part of the
 * runtime surface. */
export function _resetNanoBudgetForTests(): void {
  const budget = nanoBudget as unknown as { date: string; spent: bigint };
  budget.date = '';
  budget.spent = 0n;
}

// The Nano rail is deliberately NOT registered in the budget registry: the
// registry's cross-chain ceiling converts atomic spend to USD only up to 18
// decimals, so a 30-decimal XNO rail could never be priced into
// MAX_DAILY_SPEND_TOTAL_USD. Instead check() above refuses every paid Nano
// call while that ceiling is set (RAIL_DISABLED_NO_RATE), so no Nano spend
// can ever accrue unseen under the ceiling, and the ceiling's own totals and
// disabled-rail listing stay exactly as they are for the other rails. The
// free tools (x402_status, x402_check_payment, x402_inspect) still list this
// rail's caps and today's spend, under unregistered_rails (tools/status.ts).

/** Guard the requirements actually selected by x402, not just the earlier probe.
 * `writeAhead` (synchronous) records the authorized amount durably after the
 * budget check and before the send; if it throws, nothing is debited and the
 * send is refused (fail closed). */
export function guardNanoPayments(client: x402Client, network: string, budget = nanoBudget, writeAhead?: (amount: bigint) => void) {
  let authorized = 0n;
  client.onBeforePaymentCreation(async ({ paymentRequired, selectedRequirements }) => {
    if (paymentRequired.x402Version !== 2) throw new Error('Nano requires x402 v2');
    if (toNanoCaip2(selectedRequirements.network) !== toNanoCaip2(network)) throw new Error('Nano network changed after probe');
    assertPayableNanoAccept(selectedRequirements);
    const amount = nanoAmountRaw(selectedRequirements);
    // At most one send per fetch, including SDK recovery attempts.
    if (authorized !== 0n) throw new Error('Nano payment already authorized for this call');
    budget.reserve(amount, writeAhead && (() => writeAhead(amount)));
    authorized = amount;
  });
  return () => authorized;
}
