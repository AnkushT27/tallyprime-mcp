import { test } from "node:test";
import assert from "node:assert/strict";
import {
  decodeTallyBody,
  drCr,
  escapeXml,
  isoToTallyDate,
  isoToTdlDate,
  isValidIsoDate,
  parseAmount,
  parseQuantity,
  parseTallyXml,
  sanitizeTallyXml,
  tallyDateToIso,
} from "../../src/xml.js";

test("escapeXml escapes all five XML special characters", () => {
  assert.equal(escapeXml(`R&D <"Q"> 'x'`), "R&amp;D &lt;&quot;Q&quot;&gt; &apos;x&apos;");
});

test("escapeXml strips XML-illegal control characters", () => {
  assert.equal(escapeXml("a\u0004b\u0000c\td"), "abc\td");
});

test("escapeXml neutralises an envelope-breaking payload", () => {
  const evil = "X</NAME></LEDGER><LEDGER NAME=\"Hacked\" ACTION=\"Delete\">";
  const xml = "<LEDGER NAME=\"" + escapeXml(evil) + "\"><NAME>" + escapeXml(evil) + "</NAME></LEDGER>";
  const doc = parseTallyXml(xml);
  assert.equal(doc.LEDGER.length, 1);
  assert.equal(doc.LEDGER[0]["@_NAME"], evil);
  assert.equal(doc.LEDGER[0].NAME, evil);
});

test("sanitizeTallyXml removes &#4; and other control-char references, keeps valid ones", () => {
  const s = sanitizeTallyXml("<P>&#4; Primary &#x1F; &#8377; &#10;</P>");
  assert.equal(s, "<P> Primary  &#8377; &#10;</P>");
  const doc = parseTallyXml("<P>&#4; Primary &#8377;</P>");
  assert.equal(doc.P, "Primary \u20B9");
});

test("decodeTallyBody handles UTF-8, UTF-16LE with BOM, and UTF-16LE without BOM", () => {
  const sample = "<R>Rs \u20B9 \u0915\u0948\u0936</R>";
  assert.equal(decodeTallyBody(new TextEncoder().encode(sample), "text/xml; charset=utf-8"), sample);
  const le = new Uint8Array(sample.length * 2);
  for (let i = 0; i < sample.length; i++) {
    le[i * 2] = sample.charCodeAt(i) & 0xff;
    le[i * 2 + 1] = sample.charCodeAt(i) >> 8;
  }
  const withBom = new Uint8Array(le.length + 2);
  withBom.set([0xff, 0xfe]);
  withBom.set(le, 2);
  assert.equal(decodeTallyBody(withBom, "text/xml"), sample);
  assert.equal(decodeTallyBody(le, null), sample);
  assert.equal(decodeTallyBody(le, "text/xml; charset=UTF-16"), sample);
});

test("amount / quantity parsing follows Tally conventions", () => {
  assert.equal(parseAmount("-1500.00"), -1500);
  assert.equal(parseAmount("1,234.50"), 1234.5);
  assert.equal(parseAmount("100.00 Dr"), -100);
  assert.equal(parseAmount(""), 0);
  assert.deepEqual(parseQuantity(" 10 Nos"), { quantity: 10, unit: "Nos" });
  assert.deepEqual(drCr(-500), { amount: 500, type: "Dr" });
  assert.deepEqual(drCr(2500), { amount: 2500, type: "Cr" });
  assert.deepEqual(drCr(0), { amount: 0, type: null });
});

test("date helpers validate real calendar dates", () => {
  assert.equal(isoToTallyDate("2026-12-01"), "20261201");
  assert.equal(isoToTdlDate("2026-12-01"), "1-Dec-2026");
  assert.equal(tallyDateToIso("20261201"), "2026-12-01");
  assert.ok(isValidIsoDate("2028-02-29"));
  assert.ok(!isValidIsoDate("2026-02-30"));
  assert.ok(!isValidIsoDate("2026-13-01"));
  assert.ok(!isValidIsoDate("01-12-2026"));
  assert.throws(() => isoToTallyDate("2026-12-1"));
});

test("decodeTallyBody handles UTF-16LE/BE without BOM, leading whitespace, and Indian regional scripts", () => {
  const regional = "\r\n  <LEDGER NAME=\"श्री गणेश ट्रेडर्स\"><NARRATION>₹1,250 — શ્રી ગણેશ / ஸ்ரீ கணேஷ்</NARRATION></LEDGER>";
  const le = new Uint8Array(regional.length * 2);
  const be = new Uint8Array(regional.length * 2);
  for (let i = 0; i < regional.length; i++) {
    const code = regional.charCodeAt(i);
    le[i * 2] = code & 0xff;
    le[i * 2 + 1] = code >> 8;
    be[i * 2] = code >> 8;
    be[i * 2 + 1] = code & 0xff;
  }
  const beBom = new Uint8Array(be.length + 2);
  beBom.set([0xfe, 0xff]);
  beBom.set(be, 2);

  assert.equal(decodeTallyBody(le, null), regional);
  assert.equal(decodeTallyBody(be, null), regional);
  assert.equal(decodeTallyBody(beBom, "text/xml"), regional);
  assert.equal(decodeTallyBody(new TextEncoder().encode(regional), "text/xml; charset=utf-8"), regional);
});
