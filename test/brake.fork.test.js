// Storm brake on a local fork of Robinhood Chain mainnet, with the launch limits. Nothing is sent to the real network.
const { expect } = require("chai");
const { ethers, network } = require("hardhat");
const cfg = require("../config/robinhood");

const E = 1800;
const USD = 10n ** 6n;
const mix = (...w) => { const a = Array(8).fill(0); w.forEach((x, i) => { a[i] = x; }); return [...a, 10000 - a.reduce((s, x) => s + x, 0)]; };
const CASH = mix();

describe("Storm brake on a Robinhood Chain mainnet fork", function () {
  let vault, usdg, deployer, agent, alice, bob, guardian, whale, clean;

  const nextEpoch = async () => {
    const b = await ethers.provider.getBlock("latest");
    await network.provider.send("evm_setNextBlockTimestamp", [(Math.floor(b.timestamp / E) + 1) * E + 5]);
    await network.provider.send("evm_mine");
  };
  const impersonate = async (a) => {
    await network.provider.request({ method: "hardhat_impersonateAccount", params: [a] });
    await network.provider.send("hardhat_setBalance", [a, "0x56BC75E2D63100000"]);
    return ethers.getSigner(a);
  };
  async function errorOf(p) {
    try { await p; return null; } catch (e) {
      if (e.revert) return e.revert.name;
      try { return vault.interface.parseError(e.data?.data || e.data).name; } catch { return e.message; }
    }
  }
  // seal and execute one plan in a fresh watch; returns null or the error name
  async function run(w) {
    await nextEpoch();
    const e = await vault.currentEpoch(), rh = ethers.id("r");
    await (await vault.connect(agent).commit(ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(["uint256", "uint16[]", "bytes32", "bytes32"], [e, w, rh, ethers.ZeroHash])))).wait();
    await network.provider.send("evm_increaseTime", [245]); await network.provider.send("evm_mine");
    const err = await errorOf(vault.connect(agent).execute.staticCall(w, rh, ethers.ZeroHash));
    if (!err) await (await vault.connect(agent).execute(w, rh, ethers.ZeroHash)).wait();
    return err;
  }
  const check = async () => (await vault.connect(bob).checkBrake()).wait(); // any account
  // make the vault lose cash, which lowers the share price without moving any pool
  const lose = async (pct) => {
    const v = await impersonate(vault.target), nav = await vault.navSpot();
    await (await usdg.connect(v).transfer(deployer.address, (nav * BigInt(pct)) / 100n)).wait();
  };
  const deposit = async (who, usd) => {
    await (await usdg.connect(who).approve(vault.target, usd * USD)).wait();
    return vault.connect(who).deposit(usd * USD, 0, who.address);
  };
  const setLimits = async (l) => {
    await (await vault.connect(deployer).setLimits({ ...cfg.limits, ...l })).wait();
  };

  before(async function () {
    [deployer, agent, alice, bob, guardian] = await ethers.getSigners();
    usdg = await ethers.getContractAt("@openzeppelin/contracts/token/ERC20/IERC20.sol:IERC20", cfg.usdg);
    whale = await impersonate(cfg.uniswap.poolManager);
    for (const a of [alice, bob]) await (await usdg.connect(whale).transfer(a.address, 20_000n * USD)).wait();
    const V = await ethers.getContractFactory("PlimsollVault");
    vault = await V.deploy(cfg.usdg, cfg.uniswap.poolManager, cfg.uniswap.stateView, cfg.assetConfigs(), cfg.limits, 10_000n * USD, deployer.address, guardian.address, agent.address);
    await vault.waitForDeployment();
    await (await deposit(alice, 5_000n)).wait();
  });
  beforeEach(async () => { clean = await network.provider.send("evm_snapshot"); });
  afterEach(async () => { await network.provider.send("evm_revert", [clean]); });

  it("fits in the contract size limit", async function () {
    expect(((await ethers.provider.getCode(vault.target)).length - 2) / 2).to.be.at.most(24576);
  });

  it("anyone can trip it, without a trade, and the result stays recorded", async function () {
    await nextEpoch(); await check();
    await lose(25);
    await nextEpoch();
    const rc = await check();
    expect(rc.logs.some((l) => vault.interface.parseLog(l)?.name === "BrakeTripped")).to.equal(true);
    await nextEpoch();
    expect(await vault.brakeTripped()).to.equal(true);
    expect(await errorOf(vault.connect(bob).deposit.staticCall(USD, 0, bob.address))).to.equal("Paused");
    await (await vault.connect(alice).redeem((await vault.balanceOf(alice.address)) / 2n, alice.address)).wait();
  });

  it("does not trip below the threshold", async function () {
    await nextEpoch(); await check();
    await lose(19);
    await nextEpoch(); await check();
    expect(await vault.brakeTripped()).to.equal(false);
  });

  it("does nothing while the vault is empty", async function () {
    await (await vault.connect(alice).redeem(await vault.balanceOf(alice.address), alice.address)).wait();
    await nextEpoch(); await check();
    expect(await vault.lastNavEpoch()).to.equal(0n);
  });

  it("records the share price once per watch, with or without a trade", async function () {
    await nextEpoch(); await check();
    const e = await vault.currentEpoch();
    expect(await vault.lastNavEpoch()).to.equal(e);
    await lose(10); await check(); await check(); // repeats in the same watch add no new samples
    for (let i = 0; i < 7; i++) { await nextEpoch(); await check(); } // seven more: the first peak is still in the window
    expect(await vault.brakeTripped()).to.equal(false);
    await lose(12); // 10% then 12% is about 21% below the first sample
    await check();
    expect(await vault.brakeTripped()).to.equal(true);
  });

  it("forgets peaks older than the eight-watch window", async function () {
    await nextEpoch(); await check();
    await lose(10);
    for (let i = 0; i < 8; i++) { await nextEpoch(); await check(); }
    await lose(12);
    await check();
    expect(await vault.brakeTripped()).to.equal(false);
  });

  it("a trade in the same watch does not add a second sample", async function () {
    await nextEpoch(); await check();
    expect(await run(mix(700))).to.equal(null);
    expect(await vault.lastNavEpoch()).to.equal(await vault.currentEpoch());
    await check();
  });

  const stockShare = async () => {
    const cash = await usdg.balanceOf(vault.target), nav = await vault.navSpot();
    return Number(((nav - cash) * 10000n) / nav);
  };
  // build a mix in one go, then trip the brake with a loss of cash
  async function tripWith(w) {
    await setLimits({ maxTurnoverBps: 10000 });
    expect(await run(w)).to.equal(null);
    await setLimits({ brakeDrawdownBps: 500 });
    await nextEpoch(); await check();
    await lose(8);
    await nextEpoch(); await check();
    expect(await vault.brakeTripped()).to.equal(true);
  }

  it("before the brake, 8% per watch and the price check still apply", async function () {
    await setLimits({ maxTurnoverBps: 10000 });
    expect(await run(mix(1100, 1100))).to.equal(null);
    await setLimits({});
    expect(await run(CASH)).to.equal("TurnoverTooHigh");
    expect(await run(mix(1100, 300))).to.equal("BadWeights");
  });

  it("with the brake on, a vault at 60% sells to cash in steps of at most 25%", async function () {
    await tripWith(mix(1500, 1500, 1500, 1500));
    expect(await run(CASH), "all at once").to.equal("TurnoverTooHigh");
    let steps = 0, share = await stockShare();
    console.log("      stocks at the trip:", share / 100, "%");
    while (share > 5 && steps < 10) {
      const each = Math.max(0, Math.floor((share - 2300) / 4));
      expect(await run(mix(each, each, each, each))).to.equal(null);
      const now = await stockShare();
      expect(share - now).to.be.at.most(2510);
      share = now; steps++;
      console.log("      step", steps, "->", share / 100, "%");
    }
    expect(steps).to.equal(3);
    expect(share).to.be.at.most(5);
  });

  it("with the brake on, it never buys, whatever the plan says", async function () {
    await tripWith(mix(1500, 1500));
    const bal = async () => Promise.all(cfg.assets.map(async (a) => (await ethers.getContractAt("@openzeppelin/contracts/token/ERC20/IERC20.sol:IERC20", a.token)).balanceOf(vault.target)));
    const before = await bal();
    expect(await run(mix(2500, 2500, 2500))).to.equal(null); // all buys: nothing moves
    expect(await bal()).to.deep.equal(before);
    expect(await run(mix(1000, 2500, 2500))).to.equal(null); // one sale, two refused buys
    const after = await bal();
    expect(after[0] < before[0]).to.equal(true);
    expect(after.slice(1)).to.deep.equal(before.slice(1));
    expect(await errorOf(vault.connect(bob).deposit.staticCall(USD, 0, bob.address))).to.equal("Paused");
    await (await vault.connect(alice).redeem(await vault.balanceOf(alice.address), alice.address)).wait();
  });

  it("a brake tripped inside execute() stays tripped after the call", async function () {
    await setLimits({ maxTurnoverBps: 10000 });
    expect(await run(mix(1500, 1500))).to.equal(null);
    await setLimits({ brakeDrawdownBps: 500 });
    await nextEpoch(); await check();
    await lose(8); // nobody calls checkBrake() after this: only execute() can notice the fall
    expect(await vault.brakeTripped()).to.equal(false);

    const from = (await ethers.provider.getBlockNumber()) + 1;
    expect(await run(mix(1500, 1500, 800)), "execute succeeds instead of reverting").to.equal(null);
    const [trip, done] = await Promise.all(["BrakeTripped", "Executed"].map((n) => vault.queryFilter(vault.filters[n](), from)));
    expect([trip.length, done.length]).to.deep.equal([1, 1]);
    expect(trip[0].transactionHash, "tripped in the execute transaction").to.equal(done[0].transactionHash);
    expect(await vault.brakeTripped()).to.equal(true);

    // the purchase in that plan did not happen, deposits are refused, and the state survives later watches
    const t = await ethers.getContractAt("@openzeppelin/contracts/token/ERC20/IERC20.sol:IERC20", cfg.assets[2].token);
    expect(await t.balanceOf(vault.target)).to.equal(0n);
    expect(await errorOf(vault.connect(bob).deposit.staticCall(USD, 0, bob.address))).to.equal("Paused");
    await nextEpoch();
    expect(await vault.brakeTripped()).to.equal(true);
    expect(await run(CASH), "a 30% sale is over the step limit").to.equal("TurnoverTooHigh");
    expect(await run(mix(700, 700)), "a smaller step sells").to.equal(null);
    expect(await vault.brakeTripped()).to.equal(true);
    await (await vault.connect(alice).redeem(await vault.balanceOf(alice.address), alice.address)).wait();
  });

  it("with the brake on, a stock whose price is off does not block selling the others", async function () {
    await tripWith(mix(1500, 1500));
    const ref = await vault.refPrice(0);
    await (await mover()).up(3_000_000n);
    const aapl = await ethers.getContractAt("@openzeppelin/contracts/token/ERC20/IERC20.sol:IERC20", cfg.assets[0].token);
    const nvda = await ethers.getContractAt("@openzeppelin/contracts/token/ERC20/IERC20.sol:IERC20", cfg.assets[1].token);
    const [a, n] = [await aapl.balanceOf(vault.target), await nvda.balanceOf(vault.target)];
    expect(await run(mix(0, 0))).to.equal(null);
    expect(await aapl.balanceOf(vault.target)).to.equal(a);
    expect((await nvda.balanceOf(vault.target)) < n).to.equal(true);
    expect(await vault.refPrice(0), "the bad price is not adopted").to.equal(ref);
  });

  // moves the AAPL pool (Uniswap v4); up = buy AAPL with USDG, down = sell AAPL
  async function mover() {
    const M = await ethers.getContractFactory("PoolMover");
    const m = await M.deploy(cfg.uniswap.poolManager), key = cfg.assetConfigs()[0].key;
    const aapl = await ethers.getContractAt("@openzeppelin/contracts/token/ERC20/IERC20.sol:IERC20", cfg.assets[0].token);
    const usdgIs0 = cfg.usdg.toLowerCase() === key.currency0.toLowerCase();
    return {
      up: async (usd) => { await (await usdg.connect(whale).transfer(m.target, usd * USD)).wait(); await (await m.buy(key, usdgIs0, usd * USD)).wait(); },
      release: async () => { await (await m.buy(key, !usdgIs0, await aapl.balanceOf(m.target))).wait(); },
      down: async (part) => { const n = (await aapl.balanceOf(whale.address)) / part; await (await aapl.connect(whale).transfer(m.target, n)).wait(); await (await m.buy(key, !usdgIs0, n)).wait(); },
    };
  }

  it("a momentary push of a pool does not trip it, up or down", async function () {
    await setLimits({ maxTurnoverBps: 5000 });
    expect(await run(mix(2500))).to.equal(null);
    await setLimits({ brakeDrawdownBps: 500 });
    const start = await vault.spotPrice(0), m = await mover();
    await nextEpoch();
    await m.up(3_000_000n);
    expect((await vault.spotPrice(0)) * 100n > start * 130n, "pushed up by more than 30%").to.equal(true);
    await check(); // recorded while inflated
    await m.release();
    await nextEpoch(); await check();
    expect(await vault.brakeTripped(), "after a push up").to.equal(false);
    await m.down(2n);
    expect((await vault.spotPrice(0)) * 100n < start * 75n, "pushed down by more than 25%").to.equal(true);
    await nextEpoch(); await check();
    expect(await vault.brakeTripped(), "after a push down").to.equal(false);
  });

  it("a fall that lasts trips it as the reference price follows", async function () {
    await setLimits({ maxTurnoverBps: 5000 });
    expect(await run(mix(2500))).to.equal(null);
    await setLimits({ brakeDrawdownBps: 500 });
    await nextEpoch(); await check();
    await (await mover()).down(2n);
    let watches = 0;
    while (!(await vault.brakeTripped()) && watches < 8) { await nextEpoch(); await (await vault.connect(bob).syncRefPrice(0)).wait(); await check(); watches++; }
    console.log("      tripped after", watches, "watches");
    expect(await vault.brakeTripped()).to.equal(true);
    expect(watches).to.be.greaterThan(2);
  });

  it("only governance resets it, and the old peak does not trip it again", async function () {
    await nextEpoch(); await check(); await lose(25); await nextEpoch(); await check();
    expect(await errorOf(vault.connect(guardian).resetBrake.staticCall())).to.equal("NotGovernance");
    await (await vault.connect(deployer).resetBrake()).wait();
    await check(); await nextEpoch(); await check();
    expect(await vault.brakeTripped()).to.equal(false);
    await (await deposit(bob, 10n)).wait();
  });
});
