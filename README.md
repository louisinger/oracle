# dia-oracle

Oracles for Arkade contracts. An oracle is a set of coins anyone can spend with a fresh signed quote;
the spend writes the quote into the transaction, where your contract reads it. DIA's BTC/USD price
comes built in, and any other oracle plugs into the same API.

**Unaudited.** A contract that reads an oracle trusts its signer and its admin key.

## Read DIA's price in your contract

```sh
npm i @louisinger/dia-oracle @arkade-os/sdk@0.5.13 @arkade-os/compiler@0.1.0
```

```
pragma arkade ^0.1.0;
import "dia_btc_usd_cents.ark";

contract Gate(AssetId oracleId, int minPrice) {
  function open() {
    PriceQuote quote = DiaBtcUsdCents.readPrice(oracleId); // USD cents, unix time
    require(quote.price >= minPrice, "price");
  }
}
```

```ts
import { arkade } from "@arkade-os/sdk";
import { DiaOracle, NETWORKS, connect, spend } from "@louisinger/dia-oracle";
import { compileContract } from "@louisinger/dia-oracle/compile";

const conn = await connect(NETWORKS.mutinynet);
const oracle = new DiaOracle(conn, params); // { assetId, oraclePk, adminPk }, from the oracle's operator
await oracle.audit();

const artifact = await compileContract({ entry: "gate.ark", files: { "gate.ark": source } });
const gate = conn.client.contract(arkade.programFromArtifact(artifact), {
  ...oracle.argument("oracleId"),
  minPrice: 5_000_000n,
});

const { txid, quotes } = await spend(
  [oracle],
  () => conn.client.transaction().from(coin, gate.unlock.open()),
  (tx) => tx.to(payout, BigInt(coin.value)),
);
```

`spend` adds an oracle coin and its latest quote to your transaction, and retries if someone else
took that coin first.

## Other and combined oracles

Extend `Oracle` with three methods: `quote()` fetches a signed quote, `verify(quote)` unlocks the
oracle contract with it, and `packets(quote)` writes it into the transaction. `audit`, `spend`,
`deploy` and `migrate` then work as they do for DIA.

`spend([a, b], …)` reads several oracles in one transaction: oracle k sits at input k + 1 and
output k, and `finish` receives each quote. Their contracts must accept those positions.

## Run a DIA oracle

```sh
npm i -g @louisinger/dia-oracle

dia-oracle key admin.key                                            # keep it offline
dia-oracle deploy --network mutinynet --admin-key admin.key --out oracle.json
dia-oracle status --network mutinynet --params oracle.json
dia-oracle migrate --network mutinynet --params oracle.json --admin-key admin.key --signer second
dia-oracle signer                                                   # which DIA key is publishing
```

`deploy` prints an address to fund (its key is kept in `funding.key`), creates the oracle and has
the network's executor renew its coins. `migrate` moves the oracle to another signer or admin key;
contracts keep working, since they bind the oracle's asset, not its address. `dia-oracle help`
lists every option.

## Develop

```sh
pnpm install
pnpm test               # unit tests
pnpm test:e2e           # needs the regtest stack of arkade-os/executor: `make regtest-up`
pnpm build:contracts    # after editing contracts/
```

## License

MIT
