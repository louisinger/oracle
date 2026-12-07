import { UnknownPacket, type arkade } from "@arkade-os/sdk";
import { describe, expect, it } from "vitest";
import { Oracle, type OracleOutput, spend } from "../../src/oracle";
import { conn } from "./fake";

interface Call {
  method: string;
  args: unknown[];
}

class FakeTx {
  calls: Call[] = [];
  constructor(private readonly refuse: (picked: string[]) => Error | undefined = () => undefined) {}
  record(method: string, args: unknown[]) {
    this.calls.push({ method, args });
    return this;
  }
  from(...args: unknown[]) {
    return this.record("from", args);
  }
  to(...args: unknown[]) {
    return this.record("to", args);
  }
  withAsset(...args: unknown[]) {
    return this.record("withAsset", args);
  }
  withPacket(...args: unknown[]) {
    return this.record("withPacket", args);
  }
  picked() {
    return this.calls.filter((c) => c.method === "from").map((c) => (c.args[0] as OracleOutput).txid);
  }
  async send() {
    const error = this.refuse(this.picked());
    if (error) throw error;
    return { txid: "sent" };
  }
}

class FakeOracle extends Oracle<number> {
  constructor(
    readonly name: string,
    readonly live: OracleOutput[],
  ) {
    super(conn, `${"11".repeat(32)}0000`, { pkScript: Uint8Array.of(0x51), address: name } as arkade.ArkadeContract);
  }
  quote() {
    return Promise.resolve(this.name.length);
  }
  verify() {
    return this.name as unknown as arkade.ArkadeUnlocker;
  }
  packets(quote: number) {
    return [new UnknownPacket(40 + quote, new Uint8Array(0))];
  }
  override outputs() {
    return Promise.resolve(this.live);
  }
}

const output = (txid: string): OracleOutput => ({ txid, vout: 0, value: 1_000, script: "51", expiresAt: 0 });

describe("spend", () => {
  it("puts oracle k at input k + 1 and output k, and hands each quote to finish", async () => {
    const tx = new FakeTx();
    const btc = new FakeOracle("btc", [output("a")]);
    const eth = new FakeOracle("ethusd", [output("b")]);
    const { quotes } = await spend(
      [btc, eth],
      () => tx as unknown as arkade.ArkadeTransactionBuilder,
      (t, [q1, q2]) => t.to(Uint8Array.of(q1, q2), 0n),
    );
    expect(quotes).toEqual([3, 6]);
    const assets = tx.calls.filter((c) => c.method === "withAsset").map((c) => c.args[0]);
    expect(assets).toMatchObject([
      { inputs: [{ vin: 1 }], outputs: [{ vout: 0 }] },
      { inputs: [{ vin: 2 }], outputs: [{ vout: 1 }] },
    ]);
    expect(tx.calls.filter((c) => c.method === "from").map((c) => c.args[1])).toEqual(["btc", "ethusd"]);
  });

  it("tries another output of the oracle whose output was taken", async () => {
    const txs: FakeTx[] = [];
    const takenOutput = (picked: string[]) =>
      picked.includes("taken") ? new Error("INVALID_PSBT_INPUT (ALREADY_SPENT): taken:0") : undefined;
    await spend(
      [new FakeOracle("btc", [output("btc")]), new FakeOracle("eth", [output("taken"), output("free")])],
      () => {
        txs.push(new FakeTx(takenOutput));
        return txs[txs.length - 1] as unknown as arkade.ArkadeTransactionBuilder;
      },
      (t) => t,
    );
    expect(txs[txs.length - 1].picked()).toEqual(["btc", "free"]);
    expect(txs.length).toBeLessThanOrEqual(2);
  });

  it("gives up on any other error", async () => {
    const tx = new FakeTx(() => new Error("boom"));
    await expect(
      spend([new FakeOracle("btc", [output("btc")])], () => tx as unknown as arkade.ArkadeTransactionBuilder, (t) => t),
    ).rejects.toThrow("boom");
  });
});
