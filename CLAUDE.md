# CLAUDE.md

- No comments by default: names, types and structure carry the meaning. Allowed: a one-line file
  header, doc comments on exports stating their contract and units, and a line on behavior forced
  by something outside this code (arkd, the emulator, executord, DIA).
- Keep it small: no dependency, file or option that a user does not need.
- `pnpm test`, `pnpm typecheck` and `pnpm build` pass before every commit. `artifacts/` is rebuilt
  with `pnpm build:contracts` and the unit tests check it matches `contracts/`.
- Changing `contracts/dia_btc_usd_oracle.ark`, comments included, changes the artifact hash in
  `templates/`: existing oracles and executors' renewal templates no longer match.
- `src/sighash.ts` must match the emulator's `CalcArkadeScriptSignatureHash`; its vectors in
  `test/unit/testdata/sighash.json` come from the emulator's Go code.
