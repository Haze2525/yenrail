// Local development only (served by templates/run.cjs): wallets backed by the local chain's test accounts, a clock
// you can move, and balances. Delete this file and its <script> tag when you deploy; buyers then use their own
// wallet app or the passkey wallet (pass wallet: '<passkey wallet URL>' to the button).
(function () {
  const rpc = Yenrail.httpProvider('/rpc');
  let accounts = null;
  const list = async () => (accounts ??= await rpc.request({ method: 'eth_accounts' }));
  window.dev = {
    accounts: list,
    /** an EIP-1193 provider that is test account i */
    wallet(i) {
      return {
        async request(a) {
          const me = (await list())[i];
          if (a.method === 'eth_requestAccounts' || a.method === 'eth_accounts') return [me];
          return rpc.request(a);
        },
      };
    },
    async balance(addr) {
      const cfg = await (await fetch('/config.json')).json();
      const data = '0x70a08231' + addr.slice(2).toLowerCase().padStart(64, '0');
      return Yenrail.formatUnits(BigInt(await rpc.request({ method: 'eth_call', params: [{ to: cfg.token, data }, 'latest'] })), 18);
    },
    /** fills a <table> with [label, value] rows and the event list under it (local only) */
    async show(table, rows, log) {
      const fmt = (v) => (/^[0-9.]+$/.test(String(v)) ? Number(v).toLocaleString() + ' JPYC' : String(v));
      table.replaceChildren(...rows.map(([k, v]) => { const tr = document.createElement('tr'); tr.innerHTML = '<td></td><td></td>'; tr.cells[0].textContent = k; tr.cells[1].textContent = fmt(v); return tr; }));
      if (log) log.replaceChildren(...(await (await fetch('/dev/events')).json()).map((e) => Object.assign(document.createElement('li'), { textContent: e })));
    },
    async skip(days) {
      await fetch('/dev/time', { method: 'POST', body: JSON.stringify({ days }) });
    },
  };
})();
