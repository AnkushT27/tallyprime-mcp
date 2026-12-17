/* tallyprime-mcp landing page interactions. All data below was recorded from the real
   tallyprime-mcp v0.2.0 server talking to a live TallyPrime 7.2 (company "Agnetify Test Co"). */
(function () {
  "use strict";
  var reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  /* ---------- toast + copy ---------- */
  var toast = document.getElementById("toast");
  var toastTimer;
  function say(msg) {
    toast.textContent = msg;
    toast.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { toast.classList.remove("show"); }, 2400);
  }
  function copyText(text, btn, label) {
    function done() {
      var prev = btn.textContent;
      btn.textContent = "Copied";
      btn.classList.add("done");
      say(label || "Copied to clipboard");
      setTimeout(function () { btn.textContent = prev; btn.classList.remove("done"); }, 1800);
    }
    function fallback() {
      var ta = document.createElement("textarea");
      ta.value = text; ta.setAttribute("readonly", "");
      ta.style.position = "fixed"; ta.style.opacity = "0";
      document.body.appendChild(ta); ta.select();
      var ok = false;
      try { ok = document.execCommand("copy"); } catch (e) { ok = false; }
      document.body.removeChild(ta);
      if (ok) done(); else say("Copy failed. Select the text and copy it manually.");
    }
    if (navigator.clipboard && window.isSecureContext) {
      navigator.clipboard.writeText(text).then(done, fallback);
    } else fallback();
  }
  document.querySelectorAll("[data-copy]").forEach(function (b) {
    b.addEventListener("click", function () { copyText(b.getAttribute("data-copy"), b, "Install command copied"); });
  });

  /* ---------- mobile menu ---------- */
  var menuBtn = document.querySelector(".menu-btn");
  var menu = document.getElementById("mobile-menu");
  function setMenu(open) {
    menuBtn.setAttribute("aria-expanded", String(open));
    menuBtn.setAttribute("aria-label", open ? "Close menu" : "Open menu");
    if (open) { menu.hidden = false; requestAnimationFrame(function () { menu.classList.add("open"); }); document.body.style.overflow = "hidden"; }
    else { menu.classList.remove("open"); menu.hidden = true; document.body.style.overflow = ""; }
  }
  menuBtn.addEventListener("click", function () { setMenu(menuBtn.getAttribute("aria-expanded") !== "true"); });
  menu.querySelectorAll("a").forEach(function (a) { a.addEventListener("click", function () { setMenu(false); }); });
  document.addEventListener("keydown", function (e) { if (e.key === "Escape" && !menu.hidden) setMenu(false); });

  /* ---------- scroll reveal ---------- */
  var reveals = document.querySelectorAll(".reveal");
  if ("IntersectionObserver" in window) {
    var ro = new IntersectionObserver(function (entries) {
      entries.forEach(function (en) { if (en.isIntersecting) { en.target.classList.add("in"); ro.unobserve(en.target); } });
    }, { rootMargin: "0px 0px -10% 0px", threshold: 0.08 });
    reveals.forEach(function (el) { ro.observe(el); });
  } else reveals.forEach(function (el) { el.classList.add("in"); });

  /* ---------- tagline word reveal ---------- */
  var tag = document.getElementById("tagline");
  (function () {
    var html = tag.innerHTML.split(/(<br\s*\/?>)/i).map(function (part) {
      if (/^<br/i.test(part)) return part;
      return part.split(/(\s+)/).map(function (w) { return w.trim() ? '<span class="word">' + w + "</span>" : w; }).join("");
    }).join("");
    tag.innerHTML = html;
  })();
  var words = Array.prototype.slice.call(tag.querySelectorAll(".word"));
  if (reduce) { tag.classList.add("done"); }
  else {
    var ticking = false;
    function updateWords() {
      ticking = false;
      var vh = window.innerHeight;
      var start = vh * 0.88, end = vh * 0.42;
      var r = tag.getBoundingClientRect();
      var progress = (start - r.top) / (start - end + r.height * 0.5);
      progress = Math.max(0, Math.min(1, progress));
      var n = Math.round(progress * words.length);
      words.forEach(function (w, i) { w.classList.toggle("on", i < n); });
    }
    function onScroll() { if (!ticking) { ticking = true; requestAnimationFrame(updateWords); } }
    window.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("resize", onScroll);
    updateWords();
  }

  /* ---------- nav current section ---------- */
  var navLinks = document.querySelectorAll(".nav-links a[data-nav]");
  if ("IntersectionObserver" in window) {
    var so = new IntersectionObserver(function (entries) {
      entries.forEach(function (en) {
        if (en.isIntersecting) {
          navLinks.forEach(function (a) {
            if (a.getAttribute("data-nav") === en.target.id) a.setAttribute("aria-current", "true");
            else a.removeAttribute("aria-current");
          });
        }
      });
    }, { rootMargin: "-40% 0px -55% 0px" });
    ["playground", "skills", "setup", "benchmark", "faq"].forEach(function (id) { var s = document.getElementById(id); if (s) so.observe(s); });
  }

  /* ---------- playground ---------- */
  var discover = {"company":{"name":"Agnetify Test Co","financial_year_start":"2026-04-01","current_financial_year":{"from":"2026-04-01","to":"2027-03-31"},"last_voucher_date":"2026-12-02"},"ledgers":{"cash":["Cash"],"bank":["Bench HDFC Bank"],"sales":["Agnetify Test Sales"],"purchase":["Bench Purchase"]},"tax_ledgers":{"CGST":["Bench CGST 9%"],"SGST":["Bench SGST 9%"],"IGST":[],"TDS":[]},"parties":{"sundry_debtors":{"count":10,"bill_wise_count":4,"with_gstin":1},"sundry_creditors":{"count":7,"bill_wise_count":1,"with_gstin":0}},"inventory":{"stock_item_count":1,"units":["Nos"],"godowns":["Main Location"],"sample_items":[{"name":"Agnetify Test Widget","unit":"Nos","closing_quantity":10}]},"suggested_defaults":{"cash_ledger":"Cash","bank_ledger":"Bench HDFC Bank","sales_ledger":"Agnetify Test Sales","purchase_ledger":"Bench Purchase","cgst_ledger":"Bench CGST 9%","sgst_ledger":"Bench SGST 9%","igst_ledger":null},"counts":{"groups":28,"ledgers":24},"warnings":[]};
  var tb = {"company":"Agnetify Test Co","report":"Trial Balance","detailed":false,"line_count":4,"lines":[{"name":"Current Liabilities","kind":"group","debit":0,"credit":5180},{"name":"Current Assets","kind":"group","debit":11398,"credit":0},{"name":"Sales Accounts","kind":"group","debit":0,"credit":9718},{"name":"Purchase Accounts","kind":"group","debit":5000,"credit":0}],"totals":{"debit":16398,"credit":14898,"difference":1500,"balanced":false},"notes":["Trial Balance does not tally by 1500.00 (Dr excess). In Tally this is usually a 'Difference in opening balances' (e.g. opening stock or ledger opening balances entered without a matching capital/opening entry)."]};
  var invoice = {"dry_run":true,"would":"create","company":"Agnetify Test Co","writes_enabled":false,"voucher":{"voucher_type":"Sales","date":"2026-12-01","party_ledger":"Bench Customer Alpha","narration":"[ref:INV-1042]","total":472,"entries":[{"ledger":"Bench Customer Alpha","type":"debit","amount":472,"bill_allocations":[{"type":"New Ref","name":"INV-1042","amount":472,"credit_days":30}]},{"ledger":"Bench CGST 9%","type":"credit","amount":36},{"ledger":"Bench SGST 9%","type":"credit","amount":36}],"inventory_entries":[{"item":"Agnetify Test Widget","quantity":2,"rate":200,"hsn_code":"8471","gst_rate":18,"amount":400,"unit":"Nos","ledger":"Agnetify Test Sales"}],"mode":"item_invoice"},"warnings":[],"xml":"<ENVELOPE><HEADER><TALLYREQUEST>Import Data</TALLYREQUEST></HEADER><BODY><IMPORTDATA><REQUESTDESC><REPORTNAME>Vouchers</REPORTNAME><STATICVARIABLES><SVCURRENTCOMPANY>Agnetify Test Co</SVCURRENTCOMPANY></STATICVARIABLES></REQUESTDESC><REQUESTDATA><TALLYMESSAGE xmlns:UDF=\"TallyUDF\"><VOUCHER VCHTYPE=\"Sales\" ACTION=\"Create\" OBJVIEW=\"Invoice Voucher View\"><DATE>20261201</DATE><VOUCHERTYPENAME>Sales</VOUCHERTYPENAME><PARTYLEDGERNAME>Bench Customer Alpha</PARTYLEDGERNAME><NARRATION>[ref:INV-1042]</NARRATION><PERSISTEDVIEW>Invoice Voucher View</PERSISTEDVIEW><ISINVOICE>Yes</ISINVOICE><LEDGERENTRIES.LIST><LEDGERNAME>Bench Customer Alpha</LEDGERNAME><ISDEEMEDPOSITIVE>Yes</ISDEEMEDPOSITIVE><ISPARTYLEDGER>Yes</ISPARTYLEDGER><AMOUNT>-472</AMOUNT><BILLALLOCATIONS.LIST><NAME>INV-1042</NAME><BILLTYPE>New Ref</BILLTYPE><BILLCREDITPERIOD JD=\"46386\" P=\"30 Days\">30 Days</BILLCREDITPERIOD><AMOUNT>-472</AMOUNT></BILLALLOCATIONS.LIST></LEDGERENTRIES.LIST><LEDGERENTRIES.LIST><LEDGERNAME>Bench CGST 9%</LEDGERNAME><ISDEEMEDPOSITIVE>No</ISDEEMEDPOSITIVE><AMOUNT>36</AMOUNT></LEDGERENTRIES.LIST><LEDGERENTRIES.LIST><LEDGERNAME>Bench SGST 9%</LEDGERNAME><ISDEEMEDPOSITIVE>No</ISDEEMEDPOSITIVE><AMOUNT>36</AMOUNT></LEDGERENTRIES.LIST><ALLINVENTORYENTRIES.LIST><STOCKITEMNAME>Agnetify Test Widget</STOCKITEMNAME><ISDEEMEDPOSITIVE>No</ISDEEMEDPOSITIVE><GSTHSNNAME>8471</GSTHSNNAME><RATE>200/Nos</RATE><AMOUNT>400</AMOUNT><ACTUALQTY> 2 Nos</ACTUALQTY><BILLEDQTY> 2 Nos</BILLEDQTY><ACCOUNTINGALLOCATIONS.LIST><LEDGERNAME>Agnetify Test Sales</LEDGERNAME><ISDEEMEDPOSITIVE>No</ISDEEMEDPOSITIVE><AMOUNT>400</AMOUNT></ACCOUNTINGALLOCATIONS.LIST></ALLINVENTORYENTRIES.LIST></VOUCHER></TALLYMESSAGE></REQUESTDATA></IMPORTDATA></BODY></ENVELOPE>"};
  var outstanding = {"company":"Agnetify Test Co","receivables":{"group":"Sundry Debtors","party_count":6,"total_outstanding":6960,"parties":[{"name":"Bench Customer Alpha","outstanding":2160,"closing_balance":{"amount":2160,"type":"Dr"}},{"name":"E2E Customer MXRIJJBV","outstanding":1300,"closing_balance":{"amount":1300,"type":"Dr"}},{"name":"E2E Customer MXRIMHH5","outstanding":1000,"closing_balance":{"amount":1000,"type":"Dr"}},{"name":"E2E Customer MXRPTQQL","outstanding":1000,"closing_balance":{"amount":1000,"type":"Dr"}},{"name":"E2E Customer MXRPXPOB","outstanding":1000,"closing_balance":{"amount":1000,"type":"Dr"}},{"name":"Agnetify Test Customer","outstanding":500,"closing_balance":{"amount":500,"type":"Dr"}}]},"payables":{"group":"Sundry Creditors","party_count":1,"total_outstanding":5000,"parties":[{"name":"Bench Supplier Beta","outstanding":5000,"closing_balance":{"amount":5000,"type":"Cr"}}]},"net_position":1960};
  var skills = {"resultType":"complete","skills":[
    {"uri":"skill://create-gst-sales-invoice/SKILL.md","frontmatter":{"name":"create-gst-sales-invoice","metadata":{"title":"Create a GST sales invoice","mcp-prompt":"create_gst_sales_invoice"}},"resources":[{"uri":"skill://create-gst-sales-invoice/SKILL.md","digest":"sha256:5e0f217c55ed89a675789adba676399c6c47a82da32576ccb8e09686e02eb6a4","size":3118}]},
    {"uri":"skill://daily-cash-bank-summary/SKILL.md","frontmatter":{"name":"daily-cash-bank-summary","metadata":{"title":"Daily cash & bank summary","mcp-prompt":"daily_cash_bank_summary"}},"resources":[{"uri":"skill://daily-cash-bank-summary/SKILL.md","digest":"sha256:66dc03f66a299c5e4dd4dd605c336779a5af4c7d94f8c16fb658b5df71928a8c","size":2249}]},
    {"uri":"skill://gst-summary-check/SKILL.md","frontmatter":{"name":"gst-summary-check","metadata":{"title":"GST summary & filing readiness","mcp-prompt":"gst_summary_check"}},"resources":[{"uri":"skill://gst-summary-check/SKILL.md","digest":"sha256:6ab4a460b78d3b98250bbfb75afeb2b3fd73316f2af6e91b36d08a026b2b4dc8","size":2216}]},
    {"uri":"skill://monthly-financial-review/SKILL.md","frontmatter":{"name":"monthly-financial-review","metadata":{"title":"Monthly financial review","mcp-prompt":"monthly_financial_review"}},"resources":[{"uri":"skill://monthly-financial-review/SKILL.md","digest":"sha256:5cac720d3cc43131f789698213997a05768ecb63192b514fd6fa680ea76e3866","size":2254}]},
    {"uri":"skill://overdue-receivables-followup/SKILL.md","frontmatter":{"name":"overdue-receivables-followup","metadata":{"title":"Overdue receivables follow-up","mcp-prompt":"overdue_receivables_followup"}},"resources":[{"uri":"skill://overdue-receivables-followup/SKILL.md","digest":"sha256:9c84f07856e44f4440d2e7d5066caf4b2697de71e82e3c3f5389baaaf054e52e","size":2191}]},
    {"uri":"skill://reconcile-party-ledger/SKILL.md","frontmatter":{"name":"reconcile-party-ledger","metadata":{"title":"Reconcile a party ledger","mcp-prompt":"reconcile_party_ledger"}},"resources":[{"uri":"skill://reconcile-party-ledger/SKILL.md","digest":"sha256:8e2c7e59cec61379f089d1e3f88c63abbdf9db47f8776e1e17809ebc80294995","size":2185}]}
  ],"ttlMs":300000,"cacheScope":"public"};

  function esc(s) { return String(s).replace(/[&<>"]/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]; }); }
  function inr(n) { return Number(n).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 }); }
  function highlight(json) {
    return esc(json).replace(/("(?:\\.|[^"\\])*")(\s*:)?|\b(true|false|null)\b|-?\b\d+(?:\.\d+)?\b/g, function (m, str, colon, lit) {
      if (str) return colon ? '<span class="k">' + str + "</span>" + colon : '<span class="s">' + str + "</span>";
      if (lit) return '<span class="t">' + lit + "</span>";
      return '<span class="n">' + m + "</span>";
    });
  }
  function head(title, right) { return '<div class="lv-head title-4"><b>' + title + '</b><span class="caption-4">' + right + "</span></div>"; }

  var scenarios = {
    F2: {
      prompt: "“Before we start, learn how this company’s books are set up.”",
      call: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "tally_discover_setup", arguments: {} } },
      raw: discover,
      note: "With this profile the agent uses your real ledger names, such as “Bench CGST 9%”, instead of guessing.",
      ledger: function () {
        var d = discover.suggested_defaults, rows = [
          ["Financial year", "1-Apr-2026 to 31-Mar-2027"], ["Cash ledger", d.cash_ledger], ["Bank ledger", d.bank_ledger],
          ["Sales ledger", d.sales_ledger], ["Purchase ledger", d.purchase_ledger], ["CGST / SGST ledgers", d.cgst_ledger + " · " + d.sgst_ledger],
          ["IGST ledger", d.igst_ledger === null ? "none found" : d.igst_ledger],
          ["Sundry debtors", "10 ledgers · 4 bill by bill · 1 with GSTIN"], ["Sundry creditors", "7 ledgers · 1 bill by bill"],
          ["Stock", "1 item · unit Nos · Main Location"], ["Masters", "28 groups · 24 ledgers"]];
        return head("Setup profile", "Agnetify Test Co") + '<table class="lv-table"><tbody>' + rows.map(function (r) { return '<tr><td class="k">' + r[0] + '</td><td class="mono">' + esc(r[1]) + "</td></tr>"; }).join("") + "</tbody></table>";
      }
    },
    F3: {
      prompt: "“Show me the trial balance.”",
      call: { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "tally_get_financial_report", arguments: { report: "trial_balance" } } },
      raw: tb,
      note: "The server passes Tally’s own report through and says plainly when it does not tally, rather than hiding the ₹1,500.00 difference.",
      ledger: function () {
        var h = '<table class="lv-table"><thead><tr><th>Particulars</th><th class="num">Debit</th><th class="num">Credit</th></tr></thead><tbody>';
        tb.lines.forEach(function (l) { h += "<tr><td>" + esc(l.name) + '</td><td class="num">' + (l.debit ? inr(l.debit) : "") + '</td><td class="num">' + (l.credit ? inr(l.credit) : "") + "</td></tr>"; });
        h += '<tr class="total"><td>Total</td><td class="num">' + inr(tb.totals.debit) + '</td><td class="num">' + inr(tb.totals.credit) + "</td></tr>";
        h += '<tr class="warn"><td>Difference</td><td class="num">' + inr(tb.totals.difference) + ' Dr</td><td class="num">balanced: false</td></tr></tbody></table>';
        return head("Trial Balance", "Agnetify Test Co · current period") + h;
      }
    },
    F4: {
      prompt: "“Bill Bench Customer Alpha for 2 Widgets at ₹200 + 18% GST, 30 days credit. Show me first.”",
      call: { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "tally_create_voucher", arguments: { voucher_type: "Sales", date: "2026-12-01", dry_run: true, entries: [{ ledger: "Bench Customer Alpha", type: "debit", amount: 472, bill_allocations: [{ type: "New Ref", name: "INV-1042", credit_days: 30 }] }, { ledger: "Bench CGST 9%", type: "credit", amount: 36 }, { ledger: "Bench SGST 9%", type: "credit", amount: 36 }], inventory_entries: [{ item: "Agnetify Test Widget", quantity: 2, rate: 200, hsn_code: "8471", gst_rate: 18 }], idempotency_key: "INV-1042" } } },
      raw: invoice,
      rawLabel: "Dry run result, including the exact Tally XML",
      note: "Writes are off on this server, yet the dry run still validates and returns the XML. With writes on, posting the same key twice returns duplicate: true.",
      ledger: function () {
        var h = '<table class="lv-table"><thead><tr><th>Particulars</th><th class="num">Debit</th><th class="num">Credit</th></tr></thead><tbody>';
        h += '<tr><td><b>Bench Customer Alpha</b> <span class="tag-dr">Dr</span><br><span class="caption-5">New Ref INV-1042 · 30 Days</span></td><td class="num">472.00</td><td class="num"></td></tr>';
        h += '<tr class="lvl1"><td>Agnetify Test Widget · 2 Nos × 200.00/Nos · HSN 8471</td><td class="num"></td><td class="num">400.00</td></tr>';
        h += '<tr class="lvl1"><td>Bench CGST 9%</td><td class="num"></td><td class="num">36.00</td></tr>';
        h += '<tr class="lvl1"><td>Bench SGST 9%</td><td class="num"></td><td class="num">36.00</td></tr>';
        h += '<tr class="total"><td>Total</td><td class="num">472.00</td><td class="num">472.00</td></tr></tbody></table>';
        h += '<div class="lv-head caption-4"><span>Narration: [ref:INV-1042] · mode: item_invoice</span><span class="stamp">Dry run</span></div>';
        return head("Sales · Item Invoice", "would: create · writes_enabled: false") + h;
      },
      rawText: function () { var o = JSON.parse(JSON.stringify(invoice)); var xml = o.xml; delete o.xml; return JSON.stringify(o, null, 2) + "\n\n<!-- xml, formatted -->\n" + xml.replace(/></g, ">\n<"); }
    },
    F5: {
      prompt: "“Who owes us money, and how much do we owe suppliers?”",
      call: { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "tally_get_outstanding", arguments: {} } },
      raw: outstanding,
      note: "Balances come back as { amount, type }, so the agent never has to guess Tally’s sign convention.",
      ledger: function () {
        var h = '<table class="lv-table"><thead><tr><th>Party</th><th>Group</th><th class="num">Outstanding</th></tr></thead><tbody>';
        outstanding.receivables.parties.forEach(function (p) { h += "<tr><td>" + esc(p.name) + "</td><td>Sundry Debtors</td><td class=\"num\">" + inr(p.outstanding) + ' <span class="tag-dr">Dr</span></td></tr>'; });
        h += '<tr class="total"><td>Receivables</td><td>6 parties</td><td class="num">' + inr(6960) + ' Dr</td></tr>';
        h += '<tr><td>Bench Supplier Beta</td><td>Sundry Creditors</td><td class="num">' + inr(5000) + ' <span class="tag-cr">Cr</span></td></tr>';
        h += '<tr class="total"><td>Payables</td><td>1 party</td><td class="num">' + inr(5000) + " Cr</td></tr>";
        h += '<tr class="total"><td>Net position</td><td></td><td class="num">' + inr(1960) + ' Dr</td></tr></tbody></table>';
        return head("Outstanding", "Agnetify Test Co") + h;
      }
    },
    F6: {
      prompt: "“What accounting workflows do you know how to do?”",
      call: { jsonrpc: "2.0", id: 5, method: "skills/list", params: {} },
      raw: skills,
      note: "Each digest pins the exact SKILL.md bytes served at that skill:// URI through resources/read. An unknown skill URI returns JSON-RPC error -32602.",
      ledger: function () {
        var h = '<table class="lv-table"><thead><tr><th>Skill</th><th class="num">Bytes</th><th>sha256</th></tr></thead><tbody>';
        skills.skills.forEach(function (s) { var d = s.resources[0].digest.replace("sha256:", ""); h += "<tr><td><b>" + esc(s.frontmatter.metadata.title) + '</b><br><span class="caption-5 mono">' + esc(s.uri) + '</span></td><td class="num">' + s.resources[0].size.toLocaleString("en-IN") + '</td><td class="mono caption-5">' + d.slice(0, 10) + "…" + d.slice(-4) + "</td></tr>"; });
        h += '</tbody></table><div class="lv-head caption-4"><span>ttlMs: 300000</span><span>cacheScope: public</span></div>';
        return head("skills/list", "io.modelcontextprotocol/skills") + h;
      }
    }
  };

  var tabs = Array.prototype.slice.call(document.querySelectorAll(".fkey"));
  var elPrompt = document.getElementById("p-prompt"), elCall = document.getElementById("p-call"), elLedger = document.getElementById("p-ledger"), elRaw = document.getElementById("p-raw"), elNote = document.getElementById("p-note"), panel = document.getElementById("play-panel");
  var view = "ledger", current = "F2";
  function render(animate) {
    var s = scenarios[current];
    elPrompt.textContent = s.prompt;
    elCall.innerHTML = highlight(JSON.stringify(s.call, null, 2));
    elLedger.innerHTML = s.ledger();
    elRaw.innerHTML = highlight(s.rawText ? s.rawText() : JSON.stringify(s.raw, null, 2));
    elNote.textContent = s.note;
    elLedger.hidden = view !== "ledger";
    elRaw.hidden = view !== "raw";
    if (animate && !reduce) { panel.classList.remove("fade-swap"); void panel.offsetWidth; panel.classList.add("fade-swap"); }
  }
  function select(key, focus) {
    if (!scenarios[key]) return;
    current = key;
    tabs.forEach(function (t) { var on = t.getAttribute("data-key") === key; t.setAttribute("aria-selected", String(on)); t.tabIndex = on ? 0 : -1; if (on) { panel.setAttribute("aria-labelledby", t.id); if (focus) t.focus(); } });
    render(true);
  }
  tabs.forEach(function (t, i) {
    t.addEventListener("click", function () { select(t.getAttribute("data-key")); });
    t.addEventListener("keydown", function (e) {
      var n = null;
      if (e.key === "ArrowRight") n = (i + 1) % tabs.length;
      if (e.key === "ArrowLeft") n = (i - 1 + tabs.length) % tabs.length;
      if (n !== null) { e.preventDefault(); select(tabs[n].getAttribute("data-key"), true); }
    });
  });
  document.addEventListener("keydown", function (e) {
    if (!/^F[2-6]$/.test(e.key) || e.ctrlKey || e.metaKey || e.altKey) return;
    var t = e.target;
    if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA")) return;
    e.preventDefault();
    select(e.key);
    var play = document.getElementById("play");
    var r = play.getBoundingClientRect();
    if (r.top < 64 || r.top > window.innerHeight * 0.6) play.scrollIntoView({ behavior: reduce ? "auto" : "smooth", block: "start" });
  });
  document.querySelectorAll(".seg-btn").forEach(function (b) {
    b.addEventListener("click", function () {
      view = b.getAttribute("data-view");
      document.querySelectorAll(".seg-btn").forEach(function (x) { x.setAttribute("aria-pressed", String(x === b)); });
      render(false);
    });
  });
  render(false);

  /* ---------- setup switcher ---------- */
  var snippets = {
    claude: { file: "claude_desktop_config.json", note: "The same JSON works in Cursor’s ~/.cursor/mcp.json, and in Windsurf or VS Code MCP settings.", json: true },
    cursor: { file: "~/.cursor/mcp.json", note: "Cursor reads the same mcpServers format as Claude Desktop. Reload MCP servers after saving.", json: true },
    codex: { file: "~/.codex/config.toml", note: "Codex CLI reads MCP servers from config.toml.", toml: true },
    chatgpt: { file: "Terminal, next to TallyPrime", note: "Then in ChatGPT open Settings → Apps & Connectors → Advanced → Developer mode, create a connector and point it at https://<random-name>.trycloudflare.com/mcp. With OpenAI’s Secure MCP Tunnel, point the tunnel at http://localhost:3000/mcp instead. The ChatGPT connector screen supports OAuth or no auth, so protect the endpoint with the tunnel provider and keep it read only.", shell: true }
  };
  function snippetText(id, writes) {
    var s = snippets[id];
    if (s.json) {
      var args = writes ? '["-y", "github:AnkushT27/tallyprime-mcp", "--allow-writes"]' : '["-y", "github:AnkushT27/tallyprime-mcp"]';
      return '{\n  "mcpServers": {\n    "tallyprime": {\n      "command": "npx",\n      "args": ' + args + ',\n      "env": {\n        "TALLY_URL": "http://localhost:9000",\n        "TALLY_COMPANY": "My Company Pvt Ltd"\n      }\n    }\n  }\n}';
    }
    if (s.toml) {
      var a = writes ? '["-y", "github:AnkushT27/tallyprime-mcp", "--allow-writes"]' : '["-y", "github:AnkushT27/tallyprime-mcp"]';
      return '[mcp_servers.tallyprime]\ncommand = "npx"\nargs = ' + a + '\nenv = { TALLY_URL = "http://localhost:9000" }';
    }
    return "# 1) Start the server (" + (writes ? "writes enabled" : "read only") + "), listening on 127.0.0.1:3000/mcp\nnpx -y github:AnkushT27/tallyprime-mcp --http --port 3000" + (writes ? " --allow-writes" : "") + "\n\n# 2) Expose it over HTTPS with a free Cloudflare quick tunnel\ncloudflared tunnel --url http://localhost:3000\n#    -> https://<random-name>.trycloudflare.com";
  }
  var ctabs = Array.prototype.slice.call(document.querySelectorAll(".client-tab"));
  var cpanel = document.getElementById("client-panel"), cfile = document.getElementById("client-file"), ccode = document.getElementById("client-code"), cnote = document.getElementById("client-note"), writesToggle = document.getElementById("writes-toggle"), ccopy = document.getElementById("client-copy");
  var client = "claude";
  function renderClient() {
    var id = client, text = snippetText(id, writesToggle.checked);
    cfile.textContent = snippets[id].file;
    cnote.textContent = snippets[id].note;
    ccode.textContent = text;
    ccopy.setAttribute("data-text", text);
    writesToggle.disabled = false;
  }
  function selectClient(id, focus) {
    client = id;
    ctabs.forEach(function (t) { var on = t.id === "ct-" + id; t.setAttribute("aria-selected", String(on)); t.tabIndex = on ? 0 : -1; if (on) { cpanel.setAttribute("aria-labelledby", t.id); if (focus) t.focus(); } });
    renderClient();
  }
  ctabs.forEach(function (t, i) {
    t.addEventListener("click", function () { selectClient(t.id.replace("ct-", "")); });
    t.addEventListener("keydown", function (e) {
      var n = null;
      if (e.key === "ArrowRight") n = (i + 1) % ctabs.length;
      if (e.key === "ArrowLeft") n = (i - 1 + ctabs.length) % ctabs.length;
      if (n !== null) { e.preventDefault(); selectClient(ctabs[n].id.replace("ct-", ""), true); }
    });
  });
  writesToggle.addEventListener("change", renderClient);
  ccopy.addEventListener("click", function () { copyText(ccopy.getAttribute("data-text") || "", ccopy, "Configuration copied"); });
  renderClient();
})();
