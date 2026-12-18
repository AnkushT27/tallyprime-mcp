import { XMLParser } from "fast-xml-parser";

/**
 * Escape a string for safe inclusion in XML text nodes AND attribute values.
 * Also removes characters that are illegal in XML 1.0 so a malicious or
 * corrupted value can never break out of (or corrupt) the Tally envelope.
 */
export function escapeXml(value: unknown): string {
  const s = String(value ?? "");
  return stripInvalidXmlChars(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/** Remove raw characters that are not allowed in XML 1.0 documents. */
export function stripInvalidXmlChars(s: string): string {
  // Allowed: #x9 | #xA | #xD | [#x20-#xD7FF] | [#xE000-#xFFFD] | [#x10000-#x10FFFF]
  return s.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, "");
}

function isInvalidCodePoint(cp: number): boolean {
  if (cp === 0x9 || cp === 0xa || cp === 0xd) return false;
  if (cp < 0x20) return true;
  if (cp >= 0xd800 && cp <= 0xdfff) return true;
  if (cp === 0xfffe || cp === 0xffff) return true;
  return cp > 0x10ffff;
}

/**
 * Tally sometimes emits numeric character references for control characters
 * (e.g. "&#4; Primary" for top-level groups) which strict XML parsers reject.
 * Strip those references and any raw control characters.
 */
export function sanitizeTallyXml(xml: string): string {
  return stripInvalidXmlChars(
    xml
      .replace(/^\uFEFF/, "")
      .replace(/&#(x[0-9a-fA-F]+|[0-9]+);/g, (m, ref: string) => {
        const cp = ref[0] === "x" || ref[0] === "X" ? parseInt(ref.slice(1), 16) : parseInt(ref, 10);
        return Number.isFinite(cp) && isInvalidCodePoint(cp) ? "" : m;
      }),
  );
}

/**
 * Decode a Tally HTTP response body. Tally can answer in UTF-8, UTF-16LE, or
 * UTF-16BE (Unicode mode) depending on configuration and request headers.
 */
export function decodeTallyBody(buf: Uint8Array, contentType?: string | null): string {
  const ct = (contentType ?? "").toLowerCase();
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    return new TextDecoder("utf-16le").decode(buf.subarray(2));
  }
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    return new TextDecoder("utf-16be").decode(buf.subarray(2));
  }
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    return new TextDecoder("utf-8").decode(buf.subarray(3));
  }
  if (ct.includes("utf-16")) {
    return new TextDecoder(ct.includes("utf-16be") ? "utf-16be" : "utf-16le").decode(buf);
  }
  // Heuristic for UTF-16LE / UTF-16BE without BOM (including leading whitespace).
  if (buf.length >= 4 && buf.length % 2 === 0) {
    const sampleLen = Math.min(buf.length, 64) & ~1;
    let evenZeros = 0;
    let oddZeros = 0;
    for (let i = 0; i < sampleLen; i += 2) {
      if (buf[i] === 0x00) evenZeros++;
      if (buf[i + 1] === 0x00) oddZeros++;
    }
    const pairs = sampleLen / 2;
    if (oddZeros >= 2 && (evenZeros === 0 || (oddZeros >= pairs * 0.25 && oddZeros > evenZeros * 3))) {
      return new TextDecoder("utf-16le").decode(buf);
    }
    if (evenZeros >= 2 && (oddZeros === 0 || (evenZeros >= pairs * 0.25 && evenZeros > oddZeros * 3))) {
      return new TextDecoder("utf-16be").decode(buf);
    }
  }
  return new TextDecoder("utf-8").decode(buf);
}

const ARRAY_TAGS = new Set([
  "COMPANY",
  "LEDGER",
  "GROUP",
  "STOCKITEM",
  "VOUCHER",
  "ALLLEDGERENTRIES.LIST",
  "LEDGERENTRIES.LIST",
  "ALLINVENTORYENTRIES.LIST",
  "INVENTORYENTRIES.LIST",
  "LINEERROR",
  "BILLALLOCATIONS.LIST",
  "BATCHALLOCATIONS.LIST",
  "ACCOUNTINGALLOCATIONS.LIST",
  "UNIT",
  "GODOWN",
  "VOUCHERTYPE",
]);

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "@_",
  parseTagValue: false,
  parseAttributeValue: false,
  trimValues: true,
  processEntities: true,
  htmlEntities: true,
  isArray: (name) => ARRAY_TAGS.has(name),
});

export function parseTallyXml(xml: string): any {
  return parser.parse(sanitizeTallyXml(xml));
}

/** Get the text content of a parsed node (handles {"#text": ..., "@_TYPE": ...}). */
export function text(node: unknown): string {
  if (node === undefined || node === null) return "";
  if (typeof node === "string") return node.trim();
  if (typeof node === "number" || typeof node === "boolean") return String(node);
  if (Array.isArray(node)) return text(node[0]);
  if (typeof node === "object") {
    const t = (node as Record<string, unknown>)["#text"];
    return t === undefined ? "" : String(t).trim();
  }
  return "";
}

export function asArray<T>(v: T | T[] | undefined | null): T[] {
  if (v === undefined || v === null || v === "") return [];
  return Array.isArray(v) ? v : [v];
}

/** Parse a Tally amount like "-1500.00" or "1,500.00 Dr". Returns 0 for empty. */
export function parseAmount(raw: string): number {
  const s = raw.replace(/,/g, "").trim();
  if (!s) return 0;
  const m = s.match(/^(-?\d+(?:\.\d+)?)\s*(Dr|Cr)?/i);
  if (!m) return 0;
  let n = parseFloat(m[1]);
  if (m[2]?.toLowerCase() === "dr" && n > 0) n = -n;
  return round2(n);
}

/** Parse a Tally quantity like " 10 Nos" or "-2.5 kg". */
export function parseQuantity(raw: string): { quantity: number; unit: string | null } {
  const s = raw.replace(/,/g, "").trim();
  if (!s) return { quantity: 0, unit: null };
  const m = s.match(/^(-?\d+(?:\.\d+)?)\s*(.*)$/);
  if (!m) return { quantity: 0, unit: null };
  return { quantity: parseFloat(m[1]), unit: m[2] ? m[2].trim() : null };
}

export function round2(n: number): number {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

/**
 * Tally sign convention: negative amount = Debit, positive = Credit.
 * Returns a human friendly {amount, type} pair.
 */
export function drCr(signed: number): { amount: number; type: "Dr" | "Cr" | null } {
  if (signed === 0) return { amount: 0, type: null };
  return { amount: round2(Math.abs(signed)), type: signed < 0 ? "Dr" : "Cr" };
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** Validate an ISO date (YYYY-MM-DD) that is a real calendar date. */
export function isValidIsoDate(s: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) return false;
  const y = +m[1], mo = +m[2], d = +m[3];
  if (mo < 1 || mo > 12 || d < 1) return false;
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}

/** "2026-12-01" -> "20261201" */
export function isoToTallyDate(iso: string): string {
  if (!isValidIsoDate(iso)) throw new Error("Invalid date '" + iso + "': expected a real calendar date in YYYY-MM-DD format.");
  return iso.replace(/-/g, "");
}

/** "2026-12-01" -> "1-Dec-2026" (unambiguous TDL date literal) */
export function isoToTdlDate(iso: string): string {
  if (!isValidIsoDate(iso)) throw new Error("Invalid date '" + iso + "'.");
  const [y, m, d] = iso.split("-").map(Number);
  return d + "-" + MONTHS[m - 1] + "-" + y;
}

/** "20261201" -> "2026-12-01" (returns input unchanged if not 8 digits) */
export function tallyDateToIso(t: string): string {
  const m = /^(\d{4})(\d{2})(\d{2})$/.exec(t.trim());
  return m ? m[1] + "-" + m[2] + "-" + m[3] : t.trim();
}

/** Format a number the way Tally import expects (max 2 decimals, no exponent). */
export function formatAmount(n: number): string {
  const r = round2(n);
  return r.toFixed(2).replace(/\.00$/, "");
}

const MONTH_INDEX: Record<string, number> = Object.fromEntries(MONTHS.map((m, i) => [m.toLowerCase(), i + 1]));

/**
 * Parse the short dates Tally prints in reports ("1-Oct-26", "01-Oct-2026", "20261001").
 * Returns ISO YYYY-MM-DD or null.
 */
export function parseTallyReportDate(raw: string): string | null {
  const s = (raw ?? "").trim();
  if (!s) return null;
  if (/^\d{8}$/.test(s)) return tallyDateToIso(s);
  const m = /^(\d{1,2})-([A-Za-z]{3})-(\d{2}|\d{4})$/.exec(s);
  if (!m) return null;
  const mo = MONTH_INDEX[m[2].toLowerCase()];
  if (!mo) return null;
  const y = m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3]);
  const iso = y + "-" + String(mo).padStart(2, "0") + "-" + String(Number(m[1])).padStart(2, "0");
  return isValidIsoDate(iso) ? iso : null;
}

/** Days between two ISO dates (b - a). */
export function daysBetween(aIso: string, bIso: string): number {
  const a = Date.UTC(+aIso.slice(0, 4), +aIso.slice(5, 7) - 1, +aIso.slice(8, 10));
  const b = Date.UTC(+bIso.slice(0, 4), +bIso.slice(5, 7) - 1, +bIso.slice(8, 10));
  return Math.round((b - a) / 86400000);
}

/** Add days to an ISO date. */
export function addDays(iso: string, days: number): string {
  const d = new Date(Date.UTC(+iso.slice(0, 4), +iso.slice(5, 7) - 1, +iso.slice(8, 10)) + days * 86400000);
  return d.toISOString().slice(0, 10);
}

/**
 * Tally's internal day number ("JD" attribute on dates such as BILLCREDITPERIOD):
 * days since 31-Dec-1899 (verified live: JD 46325 = 31-Oct-2026).
 */
export function isoToTallyJd(iso: string): number {
  if (!isValidIsoDate(iso)) throw new Error("Invalid date '" + iso + "'.");
  return daysBetween("1899-12-31", iso);
}

/** "2026-10-31" -> "31-Oct-2026" */
export function isoToDisplayDate(iso: string): string {
  return isoToTdlDate(iso);
}

/** Today's date (YYYY-MM-DD) in a given IANA time zone (default Asia/Kolkata, Tally's home market). */
export function todayIso(timeZone = process.env.TZ || "Asia/Kolkata"): string {
  try {
    return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
  } catch {
    return new Date().toISOString().slice(0, 10);
  }
}

export interface OrderedNode {
  tag: string;
  text: string;
  children: OrderedNode[];
}

const orderedParser = new XMLParser({
  preserveOrder: true,
  ignoreAttributes: true,
  parseTagValue: false,
  trimValues: true,
  processEntities: true,
  htmlEntities: true,
});

function normalizeOrdered(items: any[]): OrderedNode[] {
  const out: OrderedNode[] = [];
  for (const it of items ?? []) {
    for (const [k, v] of Object.entries(it)) {
      if (k === ":@" || k === "#text") continue;
      const kids = Array.isArray(v) ? v : [];
      const textNode = kids.find((x: any) => x && Object.prototype.hasOwnProperty.call(x, "#text"));
      out.push({ tag: k, text: textNode ? String(textNode["#text"]).trim() : "", children: normalizeOrdered(kids) });
    }
  }
  return out;
}

/** Parse XML preserving sibling order (Tally report exports are flat, order-significant sequences). */
export function parseOrderedXml(xml: string): OrderedNode[] {
  return normalizeOrdered(orderedParser.parse(sanitizeTallyXml(xml)));
}

/** Depth-first search for the first descendant (or self) with the given tag; returns its text. */
export function findText(node: OrderedNode, tag: string): string {
  if (node.tag === tag) return node.text;
  for (const c of node.children) {
    const t = findText(c, tag);
    if (t) return t;
  }
  return "";
}

export function hasTag(node: OrderedNode, tag: string): boolean {
  if (node.tag === tag) return true;
  return node.children.some((c) => hasTag(c, tag));
}
