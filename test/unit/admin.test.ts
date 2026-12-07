import { describe, expect, it } from "vitest";
import { migrate } from "../../src/admin";
import { DiaOracle } from "../../src/dia-oracle";
import { ADMIN_SECRET, PARAMS, conn, signerKey } from "./fake";

describe("migrate", () => {
  const from = new DiaOracle(conn, PARAMS);
  const to = new DiaOracle(conn, { ...PARAMS, oraclePk: signerKey(6) });

  it("refuses a key that is not the oracle's admin", async () => {
    await expect(migrate(from, to, new Uint8Array(32).fill(7))).rejects.toThrow("not the one this oracle names");
  });

  it("refuses to move an oracle to the rules it has", async () => {
    await expect(migrate(from, new DiaOracle(conn, PARAMS), ADMIN_SECRET)).rejects.toThrow("already has");
  });

  it("refuses to move an oracle to another asset", async () => {
    const other = new DiaOracle(conn, { ...PARAMS, assetId: `${"22".repeat(32)}0000` });
    await expect(migrate(from, other, ADMIN_SECRET)).rejects.toThrow("same asset");
  });

  it("returns once no output is left at the old address", async () => {
    expect(await migrate(from, to, ADMIN_SECRET)).toEqual([]);
  });
});
