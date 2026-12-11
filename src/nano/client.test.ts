import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import {
  _setNanoSenderForTests, createNanoScheme, createRpcWalletSender, httpNanoRpc, resolveNanoSender, type NanoRpc,
} from "./client.js";

const SOURCE = "nano_1111111111111111111111111111111111111111111111111111hifc8npp";
const DEST = "nano_3t6k35gi95xu6tergt6p69ck76ogmitsa8mnijtpxm9fkcm736xtoncuohr3";
const WALLET = "00".repeat(32);
const HASH = "AB".repeat(32);
const AMOUNT = 10n ** 27n;

/** A scripted node: records every call, answers send + block_info. */
function node(info: (call: number) => any, sendReply: any = { block: HASH }) {
  const calls: any[] = [];
  let infoCalls = 0;
  const rpc: NanoRpc = async (body) => {
    calls.push(body);
    if (body.action === "send") return sendReply;
    if (body.action === "block_info") return info(++infoCalls);
    throw new Error("unexpected action");
  };
  return { rpc, calls };
}
const blockInfo = (confirmed: string, changes: any = {}) => ({
  block_account: SOURCE, amount: AMOUNT.toString(), subtype: "send", confirmed,
  contents: { type: "state", link_as_account: DEST }, ...changes,
});
const fast = { sleep: async () => {}, pollIntervalMs: 1 };

describe("node wallet RPC sender", () => {
  it("sends exact raw with an idempotency id and returns the confirmed hash", async () => {
    const { rpc, calls } = node((n) => blockInfo(n < 3 ? "false" : "true"));
    const sender = createRpcWalletSender({ rpc, wallet: WALLET, source: SOURCE, ...fast });
    let published = "";
    const hash = await sender.send({ destination: DEST, amountRaw: AMOUNT, id: "x402-test", onPublished: (h) => { published = h; } });
    assert.equal(hash, HASH);
    assert.equal(published, HASH);
    assert.deepEqual(calls[0], { action: "send", wallet: WALLET, source: SOURCE, destination: DEST, amount: AMOUNT.toString(), id: "x402-test" });
    assert.equal(calls.filter((c) => c.action === "block_info").length, 3);
  });
  it("refuses a block that does not match the requested payment", async () => {
    for (const changes of [{ amount: "1" }, { subtype: "receive" }, { block_account: DEST }, { contents: { link_as_account: SOURCE } }]) {
      const { rpc } = node(() => blockInfo("true", changes));
      const sender = createRpcWalletSender({ rpc, wallet: WALLET, source: SOURCE, ...fast });
      await assert.rejects(sender.send({ destination: DEST, amountRaw: AMOUNT, id: "x" }), /does not match/);
    }
  });
  it("fails when confirmation does not arrive in time, after reporting the published hash", async () => {
    let t = 0;
    const { rpc } = node(() => blockInfo("false"));
    const sender = createRpcWalletSender({ rpc, wallet: WALLET, source: SOURCE, confirmTimeoutMs: 5, now: () => t++, ...fast });
    let published = "";
    await assert.rejects(sender.send({ destination: DEST, amountRaw: AMOUNT, id: "x", onPublished: (h) => { published = h; } }), /not confirmed in time/);
    assert.equal(published, HASH);
  });
  it("surfaces a node send error without a hash", async () => {
    const { rpc } = node(() => blockInfo("true"), { error: "Insufficient balance" });
    const sender = createRpcWalletSender({ rpc, wallet: WALLET, source: SOURCE, ...fast });
    await assert.rejects(sender.send({ destination: DEST, amountRaw: AMOUNT, id: "x" }), /did not return a send block hash/);
  });
  it("validates its own configuration", () => {
    const { rpc } = node(() => ({}));
    assert.throws(() => createRpcWalletSender({ rpc, wallet: WALLET, source: "nano_bad" }), /NANO_SOURCE_ACCOUNT/);
    assert.throws(() => createRpcWalletSender({ rpc, wallet: "xyz", source: SOURCE }), /NANO_WALLET_ID/);
  });
});

describe("nano exact scheme", () => {
  it("pays the offer's payTo the offer's raw amount and returns {blockHash}", async () => {
    const seen: any[] = [];
    const scheme = createNanoScheme({ send: async (req) => { seen.push(req); return HASH; } });
    const result = await scheme.createPaymentPayload(2, { scheme: "exact", network: "nano:mainnet", asset: "XNO", payTo: DEST, amount: AMOUNT.toString() });
    assert.deepEqual(result, { x402Version: 2, payload: { blockHash: HASH } });
    assert.equal(seen[0].destination, DEST);
    assert.equal(seen[0].amountRaw, AMOUNT);
    assert.match(seen[0].id, /^x402-/);
  });
  it("rejects a sender that returns something other than a block hash", async () => {
    const scheme = createNanoScheme({ send: async () => "not-a-hash" });
    await assert.rejects(scheme.createPaymentPayload(2, { network: "nano:mainnet", payTo: DEST, amount: "1" }), /invalid block hash/);
  });
});

/** A local node stand-in: `handler` writes the reply; resolves to its base URL. */
async function rpcServer(handler: (req: IncomingMessage, res: ServerResponse) => void) {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/`,
    close: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }),
  };
}

describe("node RPC transport", () => {
  it("refuses a plain-http RPC URL that is not loopback, before any request", () => {
    for (const url of [
      "http://192.168.1.10:7076", "http://10.0.0.5:7076/", "http://node.example.com:7076",
      "http://[fd00::1]:7076", "http://127.0.0.1.example.com:7076",
    ]) {
      assert.throws(() => httpNanoRpc(url), /NANO_RPC_URL must use https/, url);
    }
  });
  it("refuses credentials in the URL, other schemes and unparseable URLs", () => {
    assert.throws(() => httpNanoRpc("https://user:pass@node.example.com"), /must not contain a username or password/);
    assert.throws(() => httpNanoRpc("http://user@127.0.0.1:7076"), /must not contain a username or password/);
    assert.throws(() => httpNanoRpc("ftp://node.example.com"), /NANO_RPC_URL must use https/);
    assert.throws(() => httpNanoRpc("not a url"), /NANO_RPC_URL is not a valid URL/);
  });
  it("accepts https anywhere and plain http on loopback only", () => {
    for (const url of [
      "https://node.example.com", "https://192.168.1.10:7076", "http://127.0.0.1:7076",
      "http://127.8.9.10:7076", "http://localhost:7076", "http://LOCALHOST:7076", "http://[::1]:7076",
    ]) {
      assert.equal(typeof httpNanoRpc(url), "function", url);
    }
  });
  it("resolveNanoSender refuses a non-loopback http NANO_RPC_URL from env", () => {
    const saved = { url: process.env.NANO_RPC_URL, wallet: process.env.NANO_WALLET_ID, source: process.env.NANO_SOURCE_ACCOUNT };
    _setNanoSenderForTests(undefined);
    process.env.NANO_RPC_URL = "http://192.168.1.10:7076";
    process.env.NANO_WALLET_ID = WALLET;
    process.env.NANO_SOURCE_ACCOUNT = SOURCE;
    try {
      assert.throws(() => resolveNanoSender(), /NANO_RPC_URL must use https/);
    } finally {
      for (const [key, value] of [["NANO_RPC_URL", saved.url], ["NANO_WALLET_ID", saved.wallet], ["NANO_SOURCE_ACCOUNT", saved.source]] as const) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
    }
  });
  it("parses a normal reply", async () => {
    const srv = await rpcServer((_req, res) => { res.setHeader("Content-Type", "application/json"); res.end(JSON.stringify({ block: HASH })); });
    try {
      assert.deepEqual(await httpNanoRpc(srv.url, 5000)({ action: "send" }), { block: HASH });
    } finally { await srv.close(); }
  });
  it("stops reading once the streamed body passes the size cap, without waiting for the end", async () => {
    let closed!: () => void;
    const serverSawClose = new Promise<void>((resolve) => { closed = resolve; });
    const srv = await rpcServer((_req, res) => {
      res.on("close", () => closed());
      res.writeHead(200, { "Content-Type": "application/json" });
      // 80 KiB in 8 KiB chunks, then the reply never ends.
      for (let i = 0; i < 10; i++) res.write("x".repeat(8192));
    });
    try {
      const started = Date.now();
      await assert.rejects(httpNanoRpc(srv.url, 3000)({ action: "send" }), /Nano RPC response exceeds size limit/);
      assert.ok(Date.now() - started < 2500, "rejected on the cap, not on the timeout");
      await serverSawClose; // the stream was cancelled, so the connection is released
    } finally { await srv.close(); }
  });
  it("refuses a declared Content-Length above the cap before reading the body", async () => {
    const srv = await rpcServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json", "Content-Length": String(1024 * 1024) });
      res.write("{");  // and then nothing more
    });
    try {
      const started = Date.now();
      await assert.rejects(httpNanoRpc(srv.url, 3000)({ action: "send" }), /Nano RPC response exceeds size limit/);
      assert.ok(Date.now() - started < 2500, "rejected on the header, not on the timeout");
    } finally { await srv.close(); }
  });
  it("accepts a body of exactly the cap and refuses one byte more", async () => {
    const reply = (size: number) => JSON.stringify({ pad: "y".repeat(size - 10) }); // {"pad":""} is 10 bytes
    for (const [size, ok] of [[65536, true], [65537, false]] as const) {
      const srv = await rpcServer((_req, res) => { res.writeHead(200, { "Content-Type": "application/json" }); res.end(reply(size)); });
      try {
        const call = httpNanoRpc(srv.url, 5000)({ action: "send" });
        if (ok) assert.equal((await call).pad.length, size - 10);
        else await assert.rejects(call, /Nano RPC response exceeds size limit/);
      } finally { await srv.close(); }
    }
  });
});
