import { readFileSync } from "node:fs";

export function fixture(name: string): string {
  return readFileSync(new URL("../fixtures/" + name, import.meta.url), "utf8");
}

export interface MockTally {
  fetch: typeof fetch;
  requests: string[];
  imports: string[];
  /** Override responses: matcher on request body -> response body. */
  routes: Array<{ match: (body: string) => boolean; respond: (body: string) => string | Uint8Array; contentType?: string }>;
}

/** A fake fetch that answers like TallyPrime using recorded fixtures. */
export function mockTally(opts: { importResponses?: string[]; vouchersFixture?: string } = {}): MockTally {
  const requests: string[] = [];
  const imports: string[] = [];
  const importQueue = [...(opts.importResponses ?? [])];
  const m: MockTally = {
    requests,
    imports,
    routes: [],
    fetch: (async (_url: any, init?: any) => {
      const body = String(init?.body ?? "");
      if ((init?.method ?? "GET") === "GET") {
        return new Response("<RESPONSE>TallyPrime Server is Running</RESPONSE>", { status: 200, headers: { "content-type": "text/xml; charset=utf-8" } });
      }
      requests.push(body);
      for (const r of m.routes) {
        if (r.match(body)) {
          const out = r.respond(body);
          return new Response(out as any, { status: 200, headers: { "content-type": r.contentType ?? "text/xml; charset=utf-8" } });
        }
      }
      let out: string;
      if (body.includes("<TALLYREQUEST>Import Data</TALLYREQUEST>")) {
        imports.push(body);
        out = importQueue.shift() ?? fixture("import-ledger-created.xml");
      } else if (body.includes("<ID>AgnCompanies</ID>")) out = fixture("companies.xml");
      else if (/<SVCURRENTCOMPANY>(?!Agnetify Test Co<)/.test(body)) out = fixture("unknown-company-ledgers.xml");
      else if (body.includes("<ID>AgnGroups</ID>")) out = fixture("groups.xml");
      else if (body.includes("<ID>AgnLedgers</ID>")) out = fixture("ledgers.xml");
      else if (body.includes("<ID>AgnVouchers</ID>")) out = fixture(body.includes("<FILTER>") ? "vouchers-filtered-empty.xml" : opts.vouchersFixture ?? "vouchers.xml");
      else if (body.includes("<ID>AgnStockItems</ID>")) out = fixture("stock-items.xml");
      else out = fixture("unknown-request.xml");
      return new Response(out, { status: 200, headers: { "content-type": "text/xml; charset=utf-8" } });
    }) as typeof fetch,
  };
  return m;
}
