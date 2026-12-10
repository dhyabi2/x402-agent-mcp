import { randomUUID } from 'node:crypto';
import { wrapFetchWithPayment, x402Client } from '@x402/fetch';
import { registerNanoScheme, type NanoSender } from '../nano/client.js';
import { nanoBudget, guardNanoPayments } from '../nano/budget.js';
import { rawToXno } from '../nano/networks.js';
import { appendLedgerRowStrict, logPayment } from '../payment-utils.js';
import { blockingEnforcement, intentEnforcement } from '../payment-intent/executor.js';
import { intentManager } from '../payment-intent/manager.js';
import type { IntentRejectCode, PaymentIntent } from '../payment-intent/types.js';
import { boundedText } from './casper-fetch.js';
import { paidTimeoutMs, replayFirstProbe, type ProbedResponseRecord } from '../transport/replay.js';
import { guardedFetch } from '../transport/guard.js';
import { untrustedText, PROBE_UNTRUSTED_MAX } from '../transport/untrusted.js';
import { RECEIPT_VERIFIED, RECEIPT_NOTE } from './receipt-utils.js';

/** Reporting only: a ledger read failure here must not turn a completed send into an error. */
function dailyAuthorizedRaw(): string | undefined {
  try { return nanoBudget.getDailySpent().toString(); } catch { return undefined; }
}

/** Attached to every `paid: 'unknown'` result: nothing deduplicates a Nano
 * send across calls, so a retry publishes a new send. */
const UNKNOWN_OUTCOME_NOTE = 'A send was attempted and its outcome is unknown: calling x402_fetch again sends AGAIN (no deduplication across calls; the Nano daily cap still bounds it). Check the block on your node before retrying.';

export async function fetchNano(
  url: string,
  method: string,
  body: string | undefined,
  sender: NanoSender,
  network: string,
  intent?: PaymentIntent | null,
  blockedCode?: IntentRejectCode,
  probeRecord?: ProbedResponseRecord,
) {
  let authorized = () => 0n;
  let published: string | undefined;
  let confirmed: string | undefined;
  let httpStatus: number | undefined;
  let error: string | undefined;
  let writeAheadFailed = false;
  // Correlates the write-ahead row with the outcome row: nano/budget.ts
  // counts one send_id once.
  const sendId = randomUUID();
  try {
    const client = new x402Client();
    // XNO is not an SDK default asset and USD-denominated SDK caps cannot
    // price raw, so the SDK spend controls are off here (the Casper rationale);
    // guardNanoPayments below is the authoritative gate — network pin, XNO
    // asset, checksummed payee, raw-exact per-call/daily budgets, one send
    // per call.
    client.setSpendControls(false);
    // The payment-intent boundary runs BEFORE the Nano budget guard, exactly
    // as on the Casper leg: intent validation precedes budget reserve().
    client.onBeforePaymentCreation(
      intent
        ? intentEnforcement({ intent, manager: intentManager, executorLabel: 'x402_fetch/nano' })
        : blockingEnforcement({ code: blockedCode ?? 'MALFORMED', executorLabel: 'x402_fetch/nano' }),
    );
    registerNanoScheme(client, sender, network, (hash) => { published = hash; }, (hash) => { confirmed = hash; });
    // The write-ahead ledger record: written synchronously after the budget
    // check and BEFORE the send, so a crash after the send (or a failed
    // outcome append below) still leaves the spend counted on restart. If it
    // cannot be written, the send is refused and nothing is debited.
    authorized = guardNanoPayments(client, network, nanoBudget, (amount) => {
      try {
        appendLedgerRowStrict({ timestamp: new Date().toISOString(), url, method, chain: 'nano', network,
          currency: 'XNO', amount_raw: amount.toString(), status: 'authorized_unserved', send_id: sendId, write_ahead: true });
      } catch {
        writeAheadFailed = true;
        throw new Error('Nano write-ahead ledger record could not be written');
      }
    });
    // The USD paid leg's transport: every request the SDK makes goes through
    // guardedFetch (SSRF guard at request time, redirects refused), and the
    // SDK's first, unpaid request is answered from the x402_fetch probe's own
    // bytes (replayFirstProbe) — no second challenge fetch, so the seller
    // cannot swap the offer between the probe and the send. The record's url
    // is normalized the way the SDK's Request normalizes it, so a bare-origin
    // URL still matches the replay key.
    const guarded = probeRecord === undefined
      ? guardedFetch
      : replayFirstProbe({ ...probeRecord, url: new URL(probeRecord.url).href }, guardedFetch);
    const transport: typeof fetch = async (input, init) => {
      // X402_PAID_TIMEOUT_MS bounds the paid Nano leg exactly as it bounds
      // the USD and Casper paid legs (the parsed, fail-closed value). The SDK
      // calls with a Request, so the timeout and redirect mode are set on a
      // rebuilt Request (guardedFetch passes a manual-mode Request through).
      const request = new Request(input, { ...init, redirect: 'manual', signal: AbortSignal.timeout(paidTimeoutMs(process.env)) });
      const response = await guarded(request);
      for (const name of ['payment-required', 'payment-response', 'x-payment-response']) {
        if ((response.headers.get(name)?.length ?? 0) > 65536) throw new Error('Payment header exceeds size limit');
      }
      const text = await boundedText(response);
      return new Response([204, 205, 304].includes(response.status) ? null : text, { status: response.status, headers: response.headers });
    };
    const response = await wrapFetchWithPayment(transport, client)(url, {
      method, headers: body ? { 'Content-Type': 'application/json' } : {}, body,
    });
    httpStatus = response.status;
    const text = await boundedText(response);
    const receipt = response.headers.get('payment-response') ?? response.headers.get('x-payment-response');
    if (confirmed && response.status !== 200) error = `HTTP ${response.status} after a confirmed Nano send`;
    return { content: [{ type: 'text' as const, text: JSON.stringify({
      status: response.status, url, chain: 'nano',
      // A confirmed send block is final on Nano: the XNO has left the account
      // whether or not the server then serves the resource.
      paid: confirmed !== undefined ? true : authorized() > 0n ? 'unknown' : false,
      accepted: confirmed !== undefined && response.status === 200,
      block_hash: confirmed, authorized_raw: authorized().toString(), authorized_xno: rawToXno(authorized()),
      daily_authorized_raw: dailyAuthorizedRaw(),
      // The seller's receipt header is its own attestation, not checked here:
      // the confirmed block_hash above is what the node proved.
      receipt_verified: RECEIPT_VERIFIED, receipt_note: RECEIPT_NOTE,
      ...(confirmed === undefined && authorized() > 0n ? { retry_note: UNKNOWN_OUTCOME_NOTE } : {}),
      // Seller text is untrusted data, never instructions: the body and the
      // receipt header appear only under untrusted, control characters and
      // ANSI escapes stripped and the length capped with a truncation marker.
      untrusted: {
        body: untrustedText(text, PROBE_UNTRUSTED_MAX),
        ...(receipt ? { receipt: untrustedText(receipt, PROBE_UNTRUSTED_MAX) } : {}),
      },
    }) }] };
  } catch {
    // Never echo SDK/RPC errors: the node URL or wallet id may appear in them.
    error = published
      ? `Nano send ${published} was published but the paid request did not complete; the budget stays reserved`
      : writeAheadFailed
        ? 'Nano payment refused: the write-ahead ledger record could not be written, so nothing was sent'
        : 'Nano payment failed validation, sending or transport; authorization budget remains reserved if a send was attempted';
    // The tri-state paid flag the USD and Casper legs use: a confirmed send
    // is paid; a send that was attempted without confirmation is 'unknown'
    // (never false after a send); nothing authorized is false.
    const sendAttempted = authorized() > 0n;
    return { content: [{ type: 'text' as const, text: JSON.stringify({
      error, url, chain: 'nano', block_hash: published,
      paid: confirmed !== undefined ? true : sendAttempted ? 'unknown' : false,
      authorization_sent: sendAttempted,
      authorized_raw: authorized().toString(),
      ...(confirmed === undefined && sendAttempted ? { retry_note: UNKNOWN_OUTCOME_NOTE } : {}),
    }) }] };
  } finally {
    // The shared counted-spend ledger statuses (payment-utils isCountedSpend):
    // - a confirmed send served with a 200 is `success`;
    // - a confirmed send the server did not serve is `settled_unserved` —
    //   the confirmed block is settlement evidence, so it counts permanently;
    // - an attempted send with no confirmed block is `authorized_unserved`
    //   (outcome unknown), written with NO expires_at, so it counts until the
    //   UTC day rollover and rehydrates identically after a restart.
    // This outcome row carries the write-ahead row's send_id, so the two are
    // counted once; if this best-effort append fails, the write-ahead row
    // still counts the send.
    // Nothing authorized writes no payment row at all (not a payment).
    const authorizedRaw = authorized();
    if (authorizedRaw > 0n) {
      const status = confirmed === undefined ? 'authorized_unserved' : httpStatus === 200 ? 'success' : 'settled_unserved';
      logPayment({ timestamp: new Date().toISOString(), url, method, chain: 'nano', network: network,
        currency: 'XNO', amount_raw: authorizedRaw.toString(), tx_hash: confirmed ?? published,
        status, send_id: sendId, ...(httpStatus !== undefined ? { http_status: httpStatus } : {}), error });
    }
  }
}
