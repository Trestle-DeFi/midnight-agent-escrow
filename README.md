# AgentShield Midnight Escrow — Akindo Buildathon Entry


Privacy-preserving conditional escrow on **Midnight** using zero-knowledge Compact contracts and Midnight's dual-ledger model, allowing autonomous agents and counterparties to lock and settle funds while keeping release conditions in private state.

## Buildathon & License
* **Track:** Build Privacy-First Apps on Midnight (Wave 3)
* **Submission Window:** Active through November 30, 2026 (Judging through December 15, 2026)

## Architecture & Circuits
* **Compact Circuits:** `createEscrow`, `releaseEscrow`, `refundEscrow`, and `storeMessage`
* **Dual-Ledger Model:** Public ledger tracks outcome flags (`escrowCreated`, `escrowReleased`, `escrowRefunded`) while release conditions remain in private state

## Links & Demo
* **Live Demo:** https://midnight-agent-escrow.pages.dev/
* **Demo Video:** https://youtu.be/Obj5bhDBTkI

---

## Current Scope (honest)

- Public ledger flags: `escrowCreated`, `escrowReleased`, `escrowRefunded`.
- Circuits: `storeMessage` (regression), `createEscrow`, `releaseEscrow`,
  `refundEscrow` with guards.
- Tests: deploy + storeMessage + create/release/refund transitions.
- **Not yet implemented:** real DUST locking, payer/payee roles, amounts,
  private release condition, full frontend. These are roadmap items.

## Build

```bash
yarn install
compact compile contracts/escrow.compact contracts/managed/escrow
```

## Try It (Local Devnet)

```bash
yarn env:up
yarn wait:dust
yarn test:local
yarn env:down
```

## License

Apache 2.0
