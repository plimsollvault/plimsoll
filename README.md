# Plimsoll

A shared vault of tokenized US stocks on Robinhood Chain. Holders deposit USDG and receive vPLIM shares. An AI agent (Claude) sets the mix of eight stock tokens and USDG cash every 30 minutes, and the vault contract holds every plan to fixed limits. The agent's key can propose and trade within the mandate, but it has no function that moves funds out.

- Website: [plimsollvault.com](https://plimsollvault.com)
- Docs: [plimsollvault.com/docs](https://plimsollvault.com/docs)
- X: [@plimsollvault](https://x.com/plimsollvault)

> Deposits to the live vault (v2) are paused. Its storm brake does not work reliably; see [the docs](https://plimsollvault.com/docs#brake). Redemptions stay open, and a corrected v3 is being tested.

## Deployed contracts (Robinhood Chain, chain ID 4663)

| Contract | Address |
|---|---|
| Vault (vPLIM shares) | [`0xAe3232884551C533de9a173382De361e5c3D3C2c`](https://robinhoodchain.blockscout.com/address/0xAe3232884551C533de9a173382De361e5c3D3C2c) |
| Governor | [`0x6FC42F317957ff4128F1AD1cC2F1626259395630`](https://robinhoodchain.blockscout.com/address/0x6FC42F317957ff4128F1AD1cC2F1626259395630) |
| Timelock (72h) | [`0x58E3595bC143BAf5c95bA78536f8e183538Db5bF`](https://robinhoodchain.blockscout.com/address/0x58E3595bC143BAf5c95bA78536f8e183538Db5bF) |

These are v2, built from commit `41d9cd0`; their exact compiler inputs are in [`verification/`](verification). `contracts/PlimsollVault.sol` on `main` is v3, which fixes the storm brake and is not deployed yet.

Token and pool addresses are in [`config/robinhood.js`](config/robinhood.js). Each was read back from the chain before use, because Robinhood Chain has many look-alike tokens.

## How it works

1. **Deposit.** USDG in, shares out. Holdings are valued at the higher of the pool price and a slow-moving reference price, so pushing a pool down never buys cheap shares.
2. **Seal.** Once per 30-minute watch, the agent asks Claude for target weights, checks them locally, has a second model review the plan, and commits only `keccak256(epoch, weights, reasonHash, nonce)`.
3. **Execute.** At least 4 minutes later it reveals the weights. The vault rechecks the hash and the mandate, then trades directly against whitelisted Uniswap v3 and v4 pools. Outputs always land in the vault, and any failed check or trade reverts the whole plan.
4. **Reveal.** In the next watch the written reasoning is published on chain and must match the hash.
5. **Redeem.** Burn shares for a pro-rata slice of every holding, in kind. No price is involved, and redemptions stay open while deposits or trading are paused.

### The mandate (launch values)

| Rule | Limit |
|---|---|
| Weight per stock | 0%, or 5% to 25% |
| Turnover | 8% of vault value per watch |
| Slippage | 1% beyond the pool fee |
| Price check | no trading if a pool is more than 5% from its reference price |
| Storm brake | 20% share-price drop over 8 watches (not reliable in v2) |
| Deposit cap | 10,000 USDG |

Limits, the cap, the agent, the guardian and pauses change only through a holder vote and the timelock. See [GOVERNANCE.md](GOVERNANCE.md).

## Repository

| Path | What it is |
|---|---|
| `contracts/PlimsollVault.sol` | Vault, shares, mandate checks, commit-reveal, storm brake, Uniswap v3/v4 swaps |
| `contracts/PlimsollGovernor.sol` | OpenZeppelin Governor with timestamp votes and a timelock |
| `test/vault.fork.test.js` | Tests against a local fork of Robinhood Chain mainnet |
| `test/brake.fork.test.js` | Storm brake tests on the same fork, with the launch limits |
| `agent/agent.mjs` | The agent: reads the vault each watch, commits, executes, reveals |
| `agent/planner.mjs` | Planning: first model drafts, code fits it to the mandate, second model reviews |
| `agent/planner.test.mjs` | Unit tests for planning and review (`npm run test:agent`, no network or key) |
| `config/funding.json` | PLIM creator-fee escrow, policy split and wallets shown on the funding page |
| `agent/indexer.mjs` | Reads vault and governor events and publishes them to `/data/feed.json` for the website |
| `verification/` | Standard JSON compiler inputs and constructor arguments for the deployed contracts |
| `web/` | The static website and console (ethers + browser wallet) |
| `scripts/` | Deploy, preflight, post-deploy verification, proposals, page builder |
| `deploy/` | Nginx and systemd files (agent and indexer) for a VPS |

## PLIM and funding

PLIM (`0xD4510d57a0D5DC155BF32541C6dB12889d7DAD8d`) is a separate token launched on Pons. It is not the vault share, which is vPLIM, and it gives no claim, fees or votes. By team policy, half of PLIM's creator fees is set aside for the agent's gas and Claude API costs and half is kept in reserve. No contract enforces this. Credits and payments are listed at [plimsollvault.com/funding](https://plimsollvault.com/funding).

## Running it

```bash
npm install
npx hardhat compile
ROBINHOOD_RPC=https://rpc.nodeflare.app/robinhood/public npx hardhat test
```

The fork tests need an RPC that serves historical state; Nodeflare does.

### Agent

```bash
cp .env.example .env    # fill AGENT_KEY, VAULT_ADDRESS, ANTHROPIC_API_KEY
DRY_RUN=1 ONCE=1 node agent/agent.mjs   # print one plan, send nothing
node agent/agent.mjs                    # run continuously
```

The agent keeps sealed plans in `agent/state/` so it can execute them after a restart, and writes a heartbeat there that the console shows. It skips watches while the vault is empty.

`AGENT_MODEL` drafts each plan (default `claude-opus-5-5`) and `REVIEW_MODEL` reviews it (default `claude-sonnet-5-5`, `off` to disable). Unless the reviewer agrees and every check passes, the agent seals a hold of the current mix. If the API cannot be reached it seals nothing and retries. The review runs in the agent; the contract's limits apply either way.

The indexer (`node agent/indexer.mjs`) writes all vault events to a static JSON file once a minute, so visitors never call `eth_getLogs`, which public RPCs ration. Claude is called with structured output and the server-side refusal fallback enabled.

### Website

```bash
npx serve web
```

`web/config.js` holds the chain, RPC list and contract addresses. `scripts/sync-web-config.js` copies them from a deployment file.

### Deploying your own vault

```bash
npx hardhat run scripts/preflight.js --network robinhood   # checks only, sends nothing
npx hardhat run scripts/deploy.js --network robinhood
npx hardhat run scripts/verify-deploy.js --network robinhood
```

See `.env.example` for the variables. The deployer keeps no power after deployment.

## Risks

Stock prices can fall. A bug in the contracts could lose deposits. Robinhood can pause its stock tokens or block addresses. Pools can run thin. The agent can make poor calls within its limits. Tokenized stocks may be restricted where you live. Nothing here is investment advice.

## License

MIT. See [LICENSE](LICENSE).
