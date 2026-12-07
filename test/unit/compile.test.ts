import { readFileSync } from "node:fs";
import { join } from "node:path";
import { arkade } from "@arkade-os/sdk";
import { describe, expect, it } from "vitest";
import { ARTIFACTS_DIR, ENTRIES, sources } from "../../scripts/contracts";
import { CompileError, DIA_LIBRARY, compileContract } from "../../src/compile";

describe("the committed artifacts", () => {
  it.each(ENTRIES)("%s compiles to artifacts/%s", async (entry, file) => {
    const committed = JSON.parse(readFileSync(join(ARTIFACTS_DIR, file), "utf8"));
    expect(await compileContract({ entry, files: sources() })).toEqual(committed);
  });

  it("are written for the two-key operator, with nothing executord refuses", async () => {
    const text = readFileSync(join(ARTIFACTS_DIR, "dia_btc_usd_oracle.json"), "utf8");
    expect(text).not.toContain("OPERATOR_KEY");
    expect(text).not.toContain("codeHash");
    for (const token of text.match(/"\d+"/g) ?? []) {
      expect(BigInt(token.slice(1, -1)) <= BigInt(Number.MAX_SAFE_INTEGER)).toBe(true);
    }
  });
});

describe("compileContract", () => {
  it("compiles a consumer that imports the oracle's library, for the two-key operator", async () => {
    const artifact = await compileContract({
      entry: "gate.ark",
      files: {
        "gate.ark": `pragma arkade ^0.1.0;
import "dia_btc_usd_cents.ark";
contract Gate(AssetId oracleId, int minPrice, pubkey owner) {
  function open() {
    PriceQuote quote = DiaBtcUsdCents.readPrice(oracleId);
    require(quote.price >= minPrice, "price");
  }
}
`,
      },
    });
    expect(artifact.contractName).toBe("Gate");
    const text = JSON.stringify(artifact);
    expect(text).not.toContain("OPERATOR_KEY");
    expect(text).toContain("<EMULATOR_KEY:open>");
    expect(() => arkade.programFromArtifact(artifact)).not.toThrow();
  });

  it("names the error", async () => {
    await expect(compileContract({ entry: "bad.ark", files: { "bad.ark": "contract {" } })).rejects.toThrow(CompileError);
  });

  it("ships the library consumers import", () => {
    expect(DIA_LIBRARY["dia_btc_usd_cents.ark"]).toContain("library DiaBtcUsdCents");
  });
});
