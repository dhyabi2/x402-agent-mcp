// Issue #67 — x402_inspect: WHAT WILL THIS PAY? — answered without paying.
//
// A 402 challenge (or a bare offer / accepts array) goes IN, a complete
// per-offer report comes OUT: exact atomic amounts and unit-priced strings,
// the USD value when the per-network asset table prices it (issue #62's
// vocabulary: asset_not_listed / asset_no_usd_rate when it does not), the
// deterministic selection's verdict with the same rejection tokens
// (issues #61/#62), a budget verdict for the chosen leg against the live
// caps and the optional cross-chain ceiling (issues #62/#65), and — for
// Casper offers — the mote rail's verdict (RAIL_DISABLED_NO_RATE while an
// active ceiling finds no configured rate, issue #65 req 4) — and for Nano
// offers the raw rail's verdict (the x402_fetch Nano branch's own policy,
// mode, validation, budget and ceiling checks, read-only).
//
// The selection and the per-candidate policy gate come from the SAME
// extracted wiring the paid flow uses (src/tools/offer-evaluation.ts) — one
// wiring, two callers, no drift between what is inspected and what would be
// paid. The inspection is READ-ONLY: no reservation hold, no signature, no
// ledger write, and no payment attempt of any kind. Offer paths — payload
// passed in — make ZERO network calls. When only `url` is given (issue #67
// req 1), the tool performs the SAME guarded probe the paid flow's probe
// makes (probePaymentChallenge over guardedFetch — the shared transport
// guard: private hosts refused PRIVATE_HOST_REFUSED, redirects refused
// REDIRECT_REFUSED, per-call timeout, oversized payment data refused), and
// the fetched challenge feeds the SAME evaluation; refusals are REPORTED,
// never thrown into the framework, and never a payment attempt.
// Seller-controlled text is stripped/capped and never rendered raw (issue #63
// discipline).

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { selectOffer, DEFAULT_CHAIN_ORDER, type RejectedOffer, type SelectOfferResult } from "./offer-selection.js";
import { seamUsdOf, seamPolicyFor, nanoPolicyEvaluation } from "./offer-evaluation.js";
import { loadPolicyConfig } from "../policy/config.js";
import { modeAllowsNetwork, resolveNetworkMode } from "../networks.js";
import type { NetworkMode } from "../networks.js";
import { probePaymentChallenge, parseChainFromNetwork } from "./probe-utils.js";
import { CASPER_CHAIN } from "../casper/networks.js";
import { selectCasperAccept, casperAmountMotes } from "../casper/accepts.js";
import { casperBudget } from "../casper/budget.js";
import { NANO_CHAIN, NANO_MAINNET_CAIP2, XNO_DECIMALS } from "../nano/networks.js";
import { selectNanoAccept, assertPayableNanoAccept, nanoAmountRaw, XNO_ASSET, type NanoAccept } from "../nano/accepts.js";
import { nanoBudget } from "../nano/budget.js";
import { nanoSenderConfigured } from "../nano/client.js";
import { getBudgets, usdValueOf, railSpendUsd } from "../budget-registry.js";
import { ceilingState, dailyTotalCeilingUsd, railSpendTotalUsd, reservedUsd, TOTAL_USD_SCOPE } from "../reservations.js";
import { checkSpendingLimit, spendBucketForNetwork } from "../payment-utils.js";
import { exactUsdString, formatAtomic } from "./accounting.js";
import { budgetSnapshotOutput } from "./status.js";
import { stripUntrusted, untrustedText, CHALLENGE_UNTRUSTED_MAX } from "../transport/untrusted.js";

/** Accepts-extraction bound: the same order of magnitude the paid flow
 * parses (the payment-required header/body cap is 64 KiB there). */
const OFFER_INPUT_MAX = 65_536;

/** The guarded probe's default timeout — the probe stack's own default
 * (probePaymentChallenge's 10000). The caller may pass a bounded
 * `timeout_ms` (never wider than the paid flow's own 30 s probe timeout). */
const PROBE_TIMEOUT_DEFAULT_MS = 10_000;
const PROBE_TIMEOUT_MAX_MS = 30_000;

const CEILING_REFUSAL_CODE = "RAIL_DISABLED_NO_RATE" as const;

/** One accept entry's seller-controlled fields, stripped and capped — never
 * rendered raw (issue #63). */
function strippedOfferFields(raw: unknown): { network: string; asset: string; payTo: string; scheme: string } {
  const entry = (raw ?? {}) as Record<string, unknown>;
  const s = (value: unknown, cap: number) => (typeof value === "string" ? stripUntrusted(value, cap) : "");
  return {
    scheme: s(entry.scheme, 32),
    network: s(entry.network, 64),
    asset: s(entry.asset, 100),
    payTo: s(entry.payTo, 100),
  };
}

/** Normalize ANY inspector input to the accepts array (or null when nothing
 * parseable was given). The offer may be:
 *   - a JSON string (the whole payment-required payload, an accepts array or
 *     a single offer) — parsed bounded; a malformed string is not an
 *     exception, it is a reported empty report,
 *   - an object with accepts/accept (the whole payload),
 *   - an accepts array,
 *   - a single offer object. */
function normalizeOfferInput(offer: unknown): { accepts: unknown[] | null; malformedInput: boolean } {
  let parsed: unknown = offer;
  if (typeof offer === "string") {
    if (offer.length > OFFER_INPUT_MAX) return { accepts: null, malformedInput: true };
    try {
      parsed = JSON.parse(offer);
    } catch {
      return { accepts: null, malformedInput: true };
    }
  }
  if (Array.isArray(parsed)) return { accepts: parsed, malformedInput: false };
  if (parsed !== null && typeof parsed === "object") {
    const obj = parsed as Record<string, unknown>;
    for (const key of ["accepts", "accept"]) {
      const value = obj[key];
      if (Array.isArray(value)) return { accepts: value, malformedInput: false };
      if (value !== null && typeof value === "object") return { accepts: [value], malformedInput: false };
    }
    return { accepts: [parsed], malformedInput: false };
  }
  return { accepts: null, malformedInput: true };
}

/** The USD-rail budget verdict for a USD-chains candidate, computed with the
 * SAME reads the paid flow makes (checkSpendingLimit's per-call + daily
 * read; reserveSpend's ceiling rule) — as pure reads, no hold is inserted,
 * nothing is credited or debited. */
function usdBudgetVerdict(amountUsd: number, network: string): { verdict: "within" | "refused"; reason?: string; rail: "usd" } {
  const spend = checkSpendingLimit(amountUsd, spendBucketForNetwork(network));
  if (!spend.allowed) {
    return { verdict: "refused", reason: spend.reason, rail: "usd" };
  }
  // The optional cross-chain ceiling (issue #65 req 4/5) — the same verdict
  // reserveSpend makes, evaluated read-only here (settled rails' spend +
  // every outstanding 'total-usd' hold + this amount under the ceiling).
  const ceiling = dailyTotalCeilingUsd();
  if (ceiling !== undefined) {
    const ceilingHeld = reservedUsd(TOTAL_USD_SCOPE);
    const totalSpend = railSpendTotalUsd();
    if (totalSpend + ceilingHeld + amountUsd > ceiling + 1e-9) {
      return {
        verdict: "refused",
        reason: `Payment $${amountUsd} would exceed the cross-chain daily ceiling MAX_DAILY_SPEND_TOTAL_USD $${ceiling} (total spent $${totalSpend.toFixed(4)} + held $${ceilingHeld.toFixed(4)} across rails)`,
        rail: "usd",
      };
    }
  }
  return { verdict: "within", rail: "usd" };
}

/** The Casper rail's read-only verdict for a mote amount: the SAME check the
 * paid flow runs before any signature (budgets, then the ceiling's
 * RAIL_DISABLED_NO_RATE refusal with its one stderr line) — check() never
 * debits (only reserve() does), so this stays side-effect free. A thrown
 * refusal is caught and REPORTED, never surfaced as an exception. */
function casperBudgetVerdict(motes: bigint): { verdict: "within" | "refused"; reason?: string; code?: typeof CEILING_REFUSAL_CODE } {
  try {
    casperBudget.check(motes);
    return { verdict: "within" };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      verdict: "refused",
      reason: message,
      ...(message.includes(CEILING_REFUSAL_CODE) ? { code: CEILING_REFUSAL_CODE } : {}),
    };
  }
}

/** The Nano leg's read-only verdict: the SAME checks, in the SAME order, the
 * x402_fetch Nano branch runs before anything is sent — the policy gate
 * (the shared nanoPolicyEvaluation wiring), the nano:mainnet accept pin, the
 * explicit-mainnet mode boundary, the offer validation, the raw budgets
 * (check() never debits; while MAX_DAILY_SPEND_TOTAL_USD is set it refuses
 * with RAIL_DISABLED_NO_RATE) and a configured Nano sender. No payment
 * intent is created and nothing is reserved; every refusal is REPORTED. */
function nanoInspectVerdict(
  acceptsList: unknown[],
  url: string,
  serviceHost: string,
  networkMode: NetworkMode | null,
): { accept: NanoAccept | undefined; verdict: "within" | "refused"; reason?: string; code?: string } {
  const accept = selectNanoAccept({ accepts: acceptsList }, NANO_MAINNET_CAIP2);
  const policy = nanoPolicyEvaluation(url, serviceHost, accept?.payTo);
  if (policy.decision !== "ALLOW") {
    return { accept, verdict: "refused", reason: `Payment refused by policy (${policy.reasons.map((r) => r.code).join(", ")})`, code: "policy_refused" };
  }
  if (!accept) {
    return { accept, verdict: "refused", reason: "No matching exact Nano payment offer", code: "malformed" };
  }
  if (!networkMode || !modeAllowsNetwork(networkMode, NANO_MAINNET_CAIP2)) {
    return networkMode
      ? { accept, verdict: "refused", reason: `network <${NANO_MAINNET_CAIP2}> is not the registered network of X402_NETWORK_MODE=${networkMode} — Nano pays on nano:mainnet in mainnet mode only`, code: "CHAIN_NOT_ALLOWED" }
      : { accept, verdict: "refused", reason: "set X402_NETWORK_MODE=mainnet to pay on nano:mainnet", code: "NETWORK_NOT_CONFIGURED" };
  }
  try {
    assertPayableNanoAccept(accept);
    nanoBudget.check(nanoAmountRaw(accept));
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { accept, verdict: "refused", reason: message, ...(message.includes(CEILING_REFUSAL_CODE) ? { code: CEILING_REFUSAL_CODE } : {}) };
  }
  if (!nanoSenderConfigured()) {
    return { accept, verdict: "refused", reason: "NANO_RPC_URL, NANO_WALLET_ID and NANO_SOURCE_ACCOUNT not set. Cannot pay on Nano.", code: "no_key" };
  }
  return { accept, verdict: "within" };
}

interface InspectOfferEntry {
  index: number;
  chain: string;
  scheme: string;
  network: string;
  asset: string;
  payTo: string;
  amount_atomic: string | null;
  /** The amount in the asset's OWN unit at the table's real decimals —
   * exact via the atomic formatter (#67 "clear amounts", never toFixed). */
  amount_unit: string | null;
  /** The table's priced USD value, or null with a reason when unpriced. */
  usd_estimate: number | null;
  usd_estimate_note?: string;
  symbol: string | null;
  selectable: boolean;
  reject?: RejectedOffer["reject"];
  rail_budget?: { verdict: "within" | "refused"; reason?: string; code?: string; usd_value?: number };
}

export function registerInspectTool(server: McpServer): void {
  server.tool(
    "x402_inspect",
    "Inspect what a 402 payment would be WITHOUT paying. Pass the payment-required payload in `offer` (a whole payload, an accepts array or a single offer object — no request is made) and get the deterministic selection's verdict for every listed offer (the SAME wiring as x402_fetch), the exact atomic and unit amounts, the USD value when the asset table prices it, the rejection token for every offer the flow would skip, a budget verdict for the chosen leg (per-call cap, daily cap, the optional MAX_DAILY_SPEND_TOTAL_USD cross-chain ceiling — an unpriced rail reports RAIL_DISABLED_NO_RATE) and a snapshot of every registered budget rail. With `url` and NO `offer`, the tool itself performs the same guarded probe x402_fetch's probe performs — ONE credential-less request through the shared transport guard (private hosts refused PRIVATE_HOST_REFUSED, redirects refused REDIRECT_REFUSED, per-call timeout, oversized payment data refused with the paid flow's own size caps); the fetched challenge feeds the same report and refusals are REPORTED, never a payment attempt. If both are given, `offer` wins and NO request is made. Read-only: this tool never signs, never reserves budget and never pays.",
    {
      // Issue #77: optional — a real client passing ONLY `url` must reach the
      // handler and its guarded-probe path (a non-optional `offer` rejected the
      // call with a -32602 input-validation error before the handler ever ran;
      // an explicit null never helped: it counted as supplied and fell into the
      // offline not-parseable path). Still ANY JSON shape: the offer payload
      // itself is normalized at runtime, not by the schema.
      offer: z.unknown().optional().describe("The 402 payment-required payload (object with accepts/accept), an accepts array, a single offer object, or any of those as a JSON string; omitted together with `url` when the tool should probe the endpoint itself"),
      url: z.string().optional().describe("The endpoint to inspect — with `offer` supplied it only sharpens per-service policy inputs (the same rule x402_fetch enforces); with NO `offer` it is probed directly with the same guarded request x402_fetch's probe makes (never a payment attempt)"),
      timeout_ms: z.number().int().min(1).max(PROBE_TIMEOUT_MAX_MS).optional().describe("Probe timeout in milliseconds for the url-only path (1–30000, default 10000; never wider than the paid flow's own 30s probe timeout)"),
    },
    async ({ offer, url, timeout_ms }) => {
      const inspectUrl = typeof url === "string" && url.trim() !== "" ? url.trim() : "";
      let serviceHost = "";
      try { serviceHost = new URL(inspectUrl).hostname.toLowerCase(); } catch { serviceHost = ""; }

      // Precedence (documented in the tool description; issue #67 req 1):
      // an OFFER supplied is the payload the caller already holds — it wins
      // and NO request is made, whatever `url` also says (today's offline
      // behaviour exactly, ZERO network calls). Only `url` WITHOUT `offer`
      // triggers the guarded probe.
      const offerSupplied = offer !== undefined;
      const { accepts, malformedInput } = normalizeOfferInput(offer);
      const missingReason = malformedInput
        ? "offer is not parseable x402 payment data (a JSON string, whole payload, accepts array or single offer object)"
        : "offer contains no accepts entries";

      if (accepts === null && offerSupplied) {
        return {
          content: [{
            type: "text" as const,
            text: JSON.stringify({
              error: missingReason,
              offers: [],
              selection: { code: "NO_PAYABLE_OFFER", rejected: [] },
              note: "Read-only inspection — nothing was signed, reserved, paid or fetched.",
            }, null, 2),
          }],
        };
      }

      let probeBlock: Record<string, unknown> | undefined;
      let liveNote: string | undefined;
      let probeAccepts: unknown[] | null | undefined = undefined;
      if (accepts === null) {
        if (inspectUrl === "") {
          // Neither an offer payload nor a url (issue #77): one clear report —
          // naming BOTH inputs — and ZERO network requests.
          return {
            content: [{
              type: "text" as const,
              text: JSON.stringify({
                error: "url or offer is required — pass the payment-required payload in `offer` (an object with accepts/accept, an accepts array, a single offer object, or any of those as a JSON string; no request is made) or the endpoint to probe in `url`",
                offers: [],
                selection: { code: "NO_PAYABLE_OFFER", rejected: [] },
                note: "Read-only inspection — nothing was signed, reserved, paid or fetched.",
              }, null, 2),
            }],
          };
        }
        // `url` without `offer` — issue #67 req 1: make the SAME guarded
        // request the paid flow's probe makes (the existing shared stack:
        // probePaymentChallenge → guardedFetch; private-host guard, redirect
        // refusal, timeout, the paid flow's payment-data size caps). Nothing
        // here ever signs, reserves or pays: refusals are REPORTED, never a
        // throw into the framework and never a payment attempt.
        const probe = await probePaymentChallenge(inspectUrl, typeof timeout_ms === "number" && Number.isFinite(timeout_ms) ? Math.min(Math.max(1, Math.floor(timeout_ms)), PROBE_TIMEOUT_MAX_MS) : PROBE_TIMEOUT_DEFAULT_MS);
        probeBlock = {
          kind: probe.kind,
          latency_ms: probe.latency_ms,
          ...(probe.error !== undefined ? { error: probe.error } : {}),
          ...(probe.error_code !== undefined ? { error_code: probe.error_code } : {}),
        };
        if (probe.kind === "error") {
          return {
            content: [{
              type: "text" as const,
              text: JSON.stringify({
                error: probe.error_code ?? probe.error,
                ...(probe.error_code !== undefined ? { detail: probe.error } : {}),
                url: inspectUrl,
                probe: probeBlock,
                offers: [],
                selection: { code: "NO_PAYABLE_OFFER", rejected: [] },
                note: "The guarded probe refused the request — reported, not thrown — before any response was read. Read-only inspection: nothing was signed, reserved, paid or fetched.",
              }, null, 2),
            }],
          };
        }
        if (probe.kind === "no_402") {
          return {
            content: [{
              type: "text" as const,
              text: JSON.stringify({
                url: inspectUrl,
                probe: probeBlock,
                offers: [],
                selection: { code: "NO_PAYABLE_OFFER", rejected: [] },
                note: "The endpoint answered without a 402 PAYMENT-REQUIRED challenge — nothing to inspect. Read-only inspection: nothing was signed, reserved, paid or fetched.",
              }, null, 2),
            }],
          };
        }
        // live_402 — the fetched challenge feeds the SAME offer-evaluation
        // wiring below. A challenge with no parseable offer data is an empty
        // report, not an error.
        const fromChallenge = normalizeOfferInput(probe.challenge);
        if (fromChallenge.accepts === null) {
          return {
            content: [{
              type: "text" as const,
              text: JSON.stringify({
                url: inspectUrl,
                probe: probeBlock,
                error: "the 402 probe answered but its payment-required payload carried no parseable x402 offer data (an accepts/accept array or a single offer object is expected)",
                offers: [],
                selection: { code: "NO_PAYABLE_OFFER", rejected: [] },
                note: "The 402 answered but its payload carried no parseable x402 offer data (a decodable payment-required header or a JSON body with an accepts/accept array is expected). Read-only inspection: nothing was signed, reserved, paid or fetched.",
              }, null, 2),
            }],
          };
        }
        liveNote = "The guarded probe made ONE credential-less request (transport guard: private hosts refused, redirects refused, bounded) and read only the 402 answer; nothing was signed, reserved or paid. x402_fetch governs every leg the same way at pay time.";
        probeAccepts = fromChallenge.accepts;
      }
      // The accepts list the evaluation runs on: the caller's offer payload,
      // or the list extracted from the fetched live challenge.
      const acceptsList = (probeAccepts ?? accepts) as unknown[];

      // The live context, read fresh per call — the same state the paid flow
      // reads at its seam (config, mode, keys, table extensions).
      const policyState = loadPolicyConfig();
      const networkMode = resolveNetworkMode().mode ?? null;
      const keysLoaded = {
        solana: !!process.env.SOLANA_PRIVATE_KEY,
        evm: !!(process.env.EVM_PRIVATE_KEY || process.env.BASE_PRIVATE_KEY),
      };
      const pricer = seamUsdOf(policyState.config.assets.extensions);
      const policyFor = seamPolicyFor(inspectUrl || "x402://inspect", serviceHost);

      // Split the accepts exactly as the paid flow splits them: the
      // deterministic selection runs on the USD-chains entries; Casper
      // entries are inspected through the mote rail (the paid flow never
      // runs them through this selector either — it selects via
      // selectCasperAccept over the same list). Nano entries are inspected
      // through the raw rail the same way (the paid flow selects them via
      // selectNanoAccept with the nano:mainnet pin).
      const usdIndices: number[] = [];
      let casperAccept: ReturnType<typeof selectCasperAccept> = undefined;
      let hasNano = false;
      for (let index = 0; index < acceptsList.length; index++) {
        const fields = strippedOfferFields(acceptsList[index]);
        const entryChain = parseChainFromNetwork(fields.network);
        if (entryChain === CASPER_CHAIN) {
          if (casperAccept === undefined) {
            casperAccept = selectCasperAccept({ accepts: acceptsList }, undefined);
          }
          continue;
        }
        if (entryChain === NANO_CHAIN) {
          hasNano = true;
          continue;
        }
        usdIndices.push(index);
      }

      // The deterministic selection over the USD entries, re-indexed onto the
      // ORIGINAL accept indices afterwards.
      let selection: SelectOfferResult | undefined = undefined;
      const usdBySelectionIndex = new Map<number, number>();
      if (usdIndices.length > 0) {
        selection = selectOffer({
          accepts: usdIndices.map((i) => acceptsList[i]),
          keysLoaded,
          allowedNetworks: policyState.configErrors.length > 0 ? [] : policyState.config.networks.allowed,
          networkAllowed: (network) => !networkMode || modeAllowsNetwork(networkMode, network),
          usdOf: pricer,
          policyFor,
          chainOrder: DEFAULT_CHAIN_ORDER,
        });
        usdIndices.forEach((originalIndex, selectionIndex) => usdBySelectionIndex.set(selectionIndex, originalIndex));
      }
      const rejectByIndex = new Map<number, RejectedOffer>();
      if (selection) {
        for (const r of selection.rejected) {
          const original = usdBySelectionIndex.get(r.index) ?? r.index;
          if (!rejectByIndex.has(original)) rejectByIndex.set(original, { ...r, index: original });
        }
      } else if (casperAccept === undefined) {
        // Nothing entered the selection (all Casper/malformed): the whole
        // list rejects (the table/policy/mode vocabulary is evaluated below
        // per entry for the report).
      }
      const chosenIndex = selection?.ok ? (usdBySelectionIndex.get(selection.chosen.index) ?? selection.chosen.index) : undefined;

      // Casper verdict (read-only) — the selected accept participates; it is
      // the same entry object from the accepts list, so identity finds it.
      const casperMotes = casperAccept ? casperAmountMotes(casperAccept) : null;
      const casperVerdict = casperAccept ? casperBudgetVerdict(casperMotes!) : undefined;

      // Nano verdict (read-only) — the x402_fetch Nano branch's own checks.
      // x402_fetch reaches that branch only when no USD offer is selectable
      // and accepts[0] is a Nano entry (the auto-detection reads accepts[0]),
      // so only then is the Nano offer the leg the flow would pay.
      const nano = hasNano ? nanoInspectVerdict(acceptsList, inspectUrl || "x402://inspect", serviceHost, networkMode) : undefined;
      const nanoAccept = nano?.accept;
      const nanoRaw = nanoAccept && nano?.verdict === "within" ? nanoAmountRaw(nanoAccept) : null;
      const nanoIsFetchLeg = chosenIndex === undefined && acceptsList.length > 0
        && parseChainFromNetwork(strippedOfferFields(acceptsList[0]).network) === NANO_CHAIN;
      const nanoPayable = nanoIsFetchLeg && nano?.verdict === "within";

      // Per-offer report: exact amounts, table pricing when priced, the
      // rejection token, and the mote-rail verdict for the selected Casper
      // offer (the rail's configured rate prices the motes to USD when one
      // exists — never an assumed value).
      const casperRail = getBudgets().find((r) => r.id === "casper");
      const casperRate = casperRail?.usdRate() ?? null;
      const casperUsd = casperRate === null || casperMotes === null ? null : usdValueOf(casperMotes.toString(), 9, casperRate) ?? null;
      const entries: InspectOfferEntry[] = acceptsList.map((raw, index) => {
        const fields = strippedOfferFields(raw);
        const isCasper = parseChainFromNetwork(fields.network) === CASPER_CHAIN;
        const isNano = parseChainFromNetwork(fields.network) === NANO_CHAIN;
        let amountAtomic: string | null = null;
        let amountUnit: string | null = null;
        let usd: number | null = null;
        let usdNote: string | undefined;
        let symbol: string | null = null;
        const rawEntry = (raw ?? {}) as Record<string, unknown>;
        const rawAmount = typeof rawEntry.amount === "string" ? rawEntry.amount : typeof rawEntry.maxAmountRequired === "string" ? rawEntry.maxAmountRequired : null;
        if (rawAmount !== null && /^\d+$/.test(rawAmount) && BigInt(rawAmount) > 0n) {
          amountAtomic = rawAmount;
          if (isCasper) {
            amountUnit = formatAtomic(BigInt(rawAmount), 9);
            symbol = "wCSPR";
          } else if (isNano) {
            // XNO has no USD price at this layer: the exact raw amount at 30
            // decimals, never an assumed USD value.
            amountUnit = formatAtomic(BigInt(rawAmount), XNO_DECIMALS);
            symbol = XNO_ASSET;
          } else if (typeof rawEntry.asset === "string" && fields.network !== "") {
            const priced = pricer(rawEntry.asset, fields.network, rawAmount);
            if (priced.ok === true) {
              amountUnit = formatAtomic(BigInt(rawAmount), priced.decimals);
              usd = priced.usd;
              symbol = priced.symbol;
            } else {
              usdNote = priced.code; // asset_not_listed | asset_no_usd_rate
            }
          }
        }
        return {
          index,
          chain: isCasper ? CASPER_CHAIN : isNano ? NANO_CHAIN : parseChainFromNetwork(fields.network) || "unknown",
          scheme: fields.scheme,
          network: fields.network,
          asset: fields.asset,
          payTo: fields.payTo,
          amount_atomic: amountAtomic,
          amount_unit: amountUnit,
          usd_estimate: usd,
          ...(usdNote ? { usd_estimate_note: usdNote } : {}),
          symbol,
          selectable: chosenIndex === index || (casperAccept !== undefined && casperAccept === raw && casperVerdict?.verdict === "within") || (nanoPayable && nanoAccept === raw),
          ...(rejectByIndex.get(index)?.reject !== undefined ? { reject: rejectByIndex.get(index)!.reject } : {}),
          ...(isCasper && casperAccept === raw && casperVerdict
            ? {
                rail_budget: {
                  ...casperVerdict,
                  ...(casperUsd !== null && casperVerdict.verdict === "within" ? { usd_value: casperUsd } : {}),
                },
              }
            : {}),
          ...(isNano && nano && nanoAccept === raw
            ? { rail_budget: { verdict: nano.verdict, ...(nano.reason !== undefined ? { reason: nano.reason } : {}), ...(nano.code !== undefined ? { code: nano.code } : {}) } }
            : {}),
        } satisfies InspectOfferEntry;
      });

      // The selection block: which offer the flow would sign — or why none.
      let selectionBlock: Record<string, unknown>;
      if (selection?.ok) {
        const chosen = selection.chosen;
        const verdict = usdBudgetVerdict(chosen.usd, chosen.network);
        selectionBlock = {
          chosen_index: chosenIndex,
          chain: chosen.chain,
          network: chosen.network,
          symbol: chosen.symbol,
          decimals: chosen.decimals,
          amount_atomic: chosen.amountAtomic,
          // The priced USD as an EXACT unit string at the table decimals —
          // the same number the ranking used, rendered through the atomic
          // formatter (issue #67: clear amounts, never a toFixed surprise).
          amount_unit: exactUsdString(chosen.usd, chosen.decimals),
          usd: chosen.usd,
          budget: verdict,
        };
      } else if (nanoPayable) {
        selectionBlock = {
          chosen_index: acceptsList.indexOf(nanoAccept),
          chain: NANO_CHAIN,
          network: NANO_MAINNET_CAIP2,
          symbol: XNO_ASSET,
          decimals: XNO_DECIMALS,
          amount_atomic: nanoRaw!.toString(),
          amount_unit: formatAtomic(nanoRaw!, XNO_DECIMALS),
          budget: { verdict: "within", rail: "nano" },
          // x402_inspect takes no per-call limits; x402_fetch still applies
          // max_price_usd / expected_pay_to / allowed_chains when given.
          note: "Per-call limits passed to x402_fetch still apply: max_price_usd is refused on this raw-priced rail (PER_CALL_LIMIT_UNSUPPORTED); expected_pay_to must equal this payTo; allowed_chains must list 'nano'.",
        };
      } else if (nanoIsFetchLeg && nano?.verdict === "refused") {
        // accepts[0] is the Nano leg x402_fetch would take, and it refuses.
        selectionBlock = {
          code: "NO_PAYABLE_OFFER",
          rejected: [
            ...[...rejectByIndex.values()].map((r) => ({ index: r.index, chain: r.chain, reject: r.reject as string })),
            { index: nanoAccept ? acceptsList.indexOf(nanoAccept) : 0, chain: NANO_CHAIN, reject: nano.code ?? "nano_rail_refused" },
          ].sort((a, b) => a.index - b.index),
        };
      } else if (casperVerdict?.verdict === "within") {
        const casperIndex = acceptsList.indexOf(casperAccept);
        selectionBlock = {
          chosen_index: casperIndex,
          chain: CASPER_CHAIN,
          network: stripUntrusted(String((casperAccept as any)?.network ?? ""), 64),
          symbol: "wCSPR",
          decimals: 9,
          amount_atomic: casperMotes!.toString(),
          amount_unit: formatAtomic(casperMotes!, 9),
          budget: { verdict: "within", rail: "casper" },
        };
      } else if (casperVerdict?.verdict === "refused") {
        selectionBlock = {
          code: "NO_PAYABLE_OFFER",
          rejected: rejectsForReport(rejectByIndex, acceptsList, casperAccept, casperVerdict),
        };
      } else {
        selectionBlock = {
          code: "NO_PAYABLE_OFFER",
          rejected: [...rejectByIndex.values()].map((r) => ({ index: r.index, chain: r.chain, reject: r.reject })),
        };
      }

      // The whole-registry snapshot — the shared free-tools listing
      // (x402_status's, via budgetSnapshotOutput) so all three free tools
      // show one word list, one shape.
      const snapshot = budgetSnapshotOutput();

      const output = {
        ...(inspectUrl === "" ? {} : { url: inspectUrl }),
        ...(probeBlock !== undefined ? { probe: probeBlock } : {}),
        network_mode: networkMode ?? null,
        untrusted_challenge: untrustedText(JSON.stringify(acceptsList), CHALLENGE_UNTRUSTED_MAX),
        offers: entries,
        selection: selectionBlock,
        budget_snapshot: snapshot,
        note: liveNote ?? "Read-only inspection — nothing was signed, reserved, paid or fetched. x402_fetch governs every leg the same way at pay time.",
      };
      return {
        content: [{ type: "text" as const, text: JSON.stringify(output, null, 2) }],
      };
    },
  );
}

/** Rejections for the report: the USD entries' tokens plus the Casper
 * verdict's token so a refused mote leg names its stable code too. */
function rejectsForReport(
  rejectByIndex: Map<number, RejectedOffer>,
  acceptsList: unknown[],
  casperAccept: unknown,
  casperVerdict: { verdict: string; code?: typeof CEILING_REFUSAL_CODE },
): Array<{ index: number; chain: string; reject: string }> {
  const list: Array<{ index: number; chain: string; reject: string }> = [...rejectByIndex.values()].map((r) => ({
    index: r.index,
    chain: r.chain,
    reject: r.reject,
  }));
  if (casperVerdict.code) {
    list.push({
      index: acceptsList.indexOf(casperAccept),
      chain: CASPER_CHAIN,
      reject: casperVerdict.code,
    });
  }
  return list.sort((a, b) => a.index - b.index);
}