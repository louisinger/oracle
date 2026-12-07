import { Extension, Transaction, UnknownPacket } from "@arkade-os/sdk";
import { hex } from "@scure/base";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DiaOracle, RENEW_TEMPLATE, decodeQuotePacket, quotePacket, readQuote } from "../../src/dia-oracle";
import { ExecutorError } from "../../src/executor";
import { scriptNum } from "../../src/adapt";
import { assetArgument } from "../../src/oracle";
import { PARAMS, conn } from "./fake";

describe("quotePacket", () => {
  it("is a version byte, the price in cents and the time, 8 bytes each, little-endian", () => {
    const p = quotePacket({ price: 6_000_000, time: 1_800_000_000 });
    expect(hex.encode(p.serialize())).toBe("01808d5b000000000000d2496b00000000");
  });
});

describe("assetArgument", () => {
  it("binds an asset id as the reversed issuance txid and the group index", () => {
    const txid = "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff";
    expect(assetArgument(`${txid}0100`, "btc")).toEqual({ "btc.txid": hex.decode(txid).reverse(), "btc.gidx": 1n });
  });
});

describe("scriptNum", () => {
  it.each([
    [0n, ""],
    [1n, "01"],
    [127n, "7f"],
    [128n, "8000"],
    [255n, "ff00"],
    [256n, "0001"],
    [1_795_538_283n, "6bbd056b"],
  ])("%d", (n, want) => {
    expect(hex.encode(scriptNum(n))).toBe(want);
  });
});

describe("renewWith", () => {
  const oracle = new DiaOracle(conn, PARAMS);

  const executor = (has: boolean, templateId = RENEW_TEMPLATE) => {
    const calls: string[] = [];
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      const path = url.replace("http://executor/v1/", "");
      calls.push(`${init?.method ?? "GET"} ${path.split("/")[0]}`);
      if (!init) return new Response("{}", { status: has ? 200 : 404 });
      const body = JSON.parse(String(init.body)) as { document?: string; templateId?: string };
      if (path === "artifact") expect(JSON.parse(body.document ?? "").contractName).toBe("DiaBtcUsdOracle");
      if (path === "template") expect(JSON.parse(body.document ?? "").type).toBe("proof");
      if (path === "delegation") expect(body.templateId).toBe(RENEW_TEMPLATE);
      return new Response(JSON.stringify({ template: { id: templateId } }));
    });
    return calls;
  };
  afterEach(() => vi.unstubAllGlobals());

  it("only registers the delegation when the executor has the template", async () => {
    const calls = executor(true);
    await oracle.renewWith("http://executor");
    expect(calls).toEqual(["GET template", "POST delegation"]);
  });

  it("gives the executor the contract and the template first when it lacks them", async () => {
    const calls = executor(false);
    await oracle.renewWith("http://executor");
    expect(calls).toEqual(["GET template", "POST artifact", "POST template", "POST delegation"]);
  });

  it("stops when the executor names the template otherwise", async () => {
    executor(false, "00".repeat(32));
    await expect(oracle.renewWith("http://executor")).rejects.toThrow(ExecutorError);
  });

  it("reports an executor that refuses templates", async () => {
    vi.stubGlobal("fetch", async (_url: string, init?: RequestInit) =>
      init ? new Response("registration is disabled", { status: 403 }) : new Response("{}", { status: 404 }),
    );
    await expect(oracle.renewWith("http://executor")).rejects.toThrow("refused the artifact");
  });
});

describe("decodeQuotePacket", () => {
  it("reads what quotePacket writes", () => {
    const body = quotePacket({ price: 6_000_000, time: 1_800_000_000 }).serialize();
    expect(decodeQuotePacket(body)).toEqual({ price: 6_000_000, time: 1_800_000_000 });
  });

  it("refuses anything else", () => {
    expect(decodeQuotePacket(new Uint8Array(17))).toBeUndefined();
    expect(decodeQuotePacket(Uint8Array.of(1, 2, 3))).toBeUndefined();
  });
});

describe("readQuote", () => {
  const tx = (...packets: UnknownPacket[]) => {
    const t = new Transaction({ allowUnknownOutputs: true });
    t.addOutput({ script: Uint8Array.of(0x51), amount: 1_000n });
    if (packets.length) t.addOutput(Extension.create(packets).txOut());
    return t;
  };

  it("reads the price a transaction carries in packet 34", () => {
    const quote = quotePacket({ price: 6_543_210, time: 1_800_000_000 });
    expect(readQuote(tx(new UnknownPacket(35, Uint8Array.of(1)), quote))).toEqual({ price: 6_543_210, time: 1_800_000_000 });
  });

  it("is undefined for a transaction that read no price", () => {
    expect(readQuote(tx())).toBeUndefined();
    expect(readQuote(tx(new UnknownPacket(35, Uint8Array.of(1))))).toBeUndefined();
  });
});
