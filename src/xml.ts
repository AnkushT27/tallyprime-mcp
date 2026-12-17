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
 * Decode a Tally HTTP response body. Tally can answer in UTF-8 or UTF-16LE
 * (Unicode mode) depending on configuration and request headers.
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
  // Heuristic: "<\0" pattern means UTF-16LE without BOM.
  if (buf.length >= 4 && buf[0] === 0x3c && buf[1] === 0x00 && buf[3] === 0x00) {
    return new TextDecoder("utf-16le").decode(buf);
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
