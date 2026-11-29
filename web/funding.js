const $ = (s) => document.querySelector(s);
const EXP = "https://robinhoodchain.blockscout.com";
const eth = (x) => Number(x).toLocaleString("en-US", { maximumFractionDigits: 5 }) + " ETH";
const link = (path, text) => { const a = document.createElement("a"); a.href = EXP + path; a.target = "_blank"; a.rel = "noopener"; a.className = "addr"; a.textContent = text; return a; };

async function load() {
  let f = null, feed = null;
  try { feed = await (await fetch("/data/feed.json", { cache: "no-store" })).json(); f = feed.funding; } catch {}
  if (!f) { for (const id of ["#fCredited", "#fClaimed", "#fPending", "#fOps", "#fRes"]) $(id).textContent = "unavailable"; return; }
  $("#fCredited").textContent = `${eth(f.credited)} in ${f.credits} sweeps`;
  $("#fClaimed").textContent = eth(f.claimed);
  $("#fPending").textContent = eth(f.pending);
  $("#fOps").textContent = eth(Number(f.credited) * f.policy.operationsPct / 100);
  $("#fRes").textContent = eth(Number(f.credited) * f.policy.reservePct / 100);
  $("#fNote").textContent = `Read ${new Date(feed.updatedAt * 1000).toISOString().slice(0, 16).replace("T", " ")} UTC, block ${feed.block.toLocaleString("en-US")}`;
  for (const [k, id] of [["operations", "#fOpsW"], ["reserve", "#fResW"]]) {
    if (!f[k].address) continue;
    const el = $(id); el.textContent = "";
    el.append(link("/address/" + f[k].address, f[k].address), ` holds ${eth(f[k].balance)}`);
  }
}

async function ledger() {
  try {
    const rows = await (await fetch("/funding-ledger.json", { cache: "no-store" })).json();
    if (!rows.length) return;
    const body = $("#fLedger"); body.textContent = "";
    for (const r of rows) {
      const tr = document.createElement("tr");
      for (const t of [r.date, r.what, r.amount]) { const td = document.createElement("td"); td.textContent = t; tr.append(td); }
      const td = document.createElement("td"); td.append(r.tx ? link("/tx/" + r.tx, r.tx.slice(0, 12) + "…") : "off chain"); tr.append(td); body.append(tr);
    }
  } catch {}
}

load(); ledger(); setInterval(load, 60000);
