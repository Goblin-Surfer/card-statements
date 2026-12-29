// node --test supabase/functions/import-csv/csv.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { fileStatementMonth, importHashes, parseCsv, type Profile, sumByStatementMonth } from "./csv.ts";

const base = { encoding: "utf-8", date_format: "YYYY/MM/DD", skip_if_date_empty: true, memo_column: null };
const AMEX: Profile = { ...base, issuer: "amex", header_rows_to_skip: 1, date_column: 0, merchant_column: 2, amount_column: 3 };
const VPASS: Profile = { ...base, issuer: "smbc_vpass", header_rows_to_skip: 1, date_column: 0, merchant_column: 1, amount_column: 5 };
const NICOS: Profile = { ...base, issuer: "nicos", header_rows_to_skip: 1, date_column: 0, date_format: "YYYY-MM-DD", merchant_column: 1, amount_column: 6 };
const JCB: Profile = { ...base, issuer: "jcb", header_rows_to_skip: 6, date_column: 2, merchant_column: 3, amount_column: 8 };
const D18 = { closing_day: 18, closes_at_month_end: false };
const bytes = (...lines: string[]) => new TextEncoder().encode(lines.join("\r\n"));

test("Amex はデータ処理日のカードの締め日で支払月を決め、口座振替は無視して返金は取り込む", () => {
  const r = parseCsv(bytes(
    "ご利用日,データ処理日,ご利用内容,金額,海外通貨利用金額,換算レート",
    '2026/12/13,2026/12/18,店A,"1,000",,',
    '2026/12/15,2026/12/19,店B,"3,000",,',
    '2026/12/10,2026/12/10,前回分口座振替金額,"-9,999",,',
    '2026/11/25,2026/11/30,店C 返品,"-400",,',
  ), AMEX, "activity.csv", D18);
  assert.deepEqual(r.rows.map((x) => [x.amount, x.statement_month]), [[1000, "2027-01-01"], [3000, "2027-02-01"], [-400, "2027-01-01"]]);
  assert.equal(r.skipped.length, 0);
  assert.deepEqual([...sumByStatementMonth(r.rows)], [["2027-01-01", 600], ["2027-02-01", 3000]]);
});

test("三井住友はファイル名の月を支払月にし、返金・遅延損害金を含めて合計行と一致する", () => {
  const r = parseCsv(bytes(
    "氏名　様,1111-11**-****-****,カード",
    "2026/09/16,店A,720,１,１,720,",
    "氏名　様,2222-22**-****-****,ＡｐｐｌｅＰａｙ／ｉＤ",
    "2026/09/18,CASHBACK,-600,１,１,-600,",
    "2026/09/10,遅延損害金（ショッピング利用）,,,,644,",
    ",,,,,764,",
  ), VPASS, "20261025183254_202611.csv", D18);
  assert.equal(r.declaredTotal, 764);
  assert.equal(r.rows.reduce((s, x) => s + x.amount, 0), 764);
  assert.ok(r.rows.every((x) => x.statement_month === "2026-11-01"));
  assert.equal(r.skipped.length, 0);
});

test("NICOS は締め月の翌月払いで、小計と比べられる", () => {
  const r = parseCsv(bytes(
    "ご利用日,ご利用先,ご利用金額,手数料,支払回数,何回目,今月お支払金額,備考,a,b",
    "2026-11-29,ＰＡＳＭＯ,3000,,１,１,3000,,＊,",
    "--------,－－ご利用分,--------,-------,－－,－（,3000,）小計－－,－,-",
  ), NICOS, "BILL2612 (1).csv", D18);
  assert.deepEqual(r.rows.map((x) => x.statement_month), ["2027-01-01"]);
  assert.equal(r.declaredTotal, 3000);
});

test("JCB は CSV のお支払日を使う", () => {
  const r = parseCsv(bytes(
    '"","","","","今回のお支払日","2027/01/12"', '"","","今回のお支払金額合計(￥)","1,234"', '"",""', '"",""', '"【ご利用明細】"', '"ご利用者"',
    '"x","y"," 2026/11/21","Ａｍａｚｏｎ","1,234","１回","","","1,234","国内"',
  ), JCB, "20261229121131.csv", D18);
  assert.deepEqual([r.rows[0].statement_month, r.declaredTotal], ["2027-01-01", 1234]);
});

test("ファイル名に月がなければ null（DB が締め日から計算する）", () => {
  assert.equal(fileStatementMonth("smbc_vpass", [], "20261229121048.csv"), null);
  assert.equal(fileStatementMonth("smbc_vpass", [], "202701.csv"), "2027-01-01");
  assert.equal(fileStatementMonth("nicos", [], "20261229121048_202612.csv"), "2027-01-01");
});

test("同じ内容の明細は件数どおり別のハッシュになり、1件目は従来の値のまま", async () => {
  const row = { used_date: "2026-12-09", merchant: "店A", amount: 500, memo: null, statement_month: null };
  const [a, b] = await importHashes("card", [row, row]);
  assert.notEqual(a, b);
  assert.deepEqual(await importHashes("card", [row]), [a]);
  const legacy = await crypto.subtle.digest("SHA-256", new TextEncoder().encode("card|2026-12-09|店A|500"));
  assert.equal(a, Buffer.from(legacy).toString("hex"));
});

test("Amex の締め日はカードごとの設定に従う", () => {
  const csv = bytes("ご利用日,データ処理日,ご利用内容,金額,,", "2026/12/01,2026/12/20,店A,100,,", "2026/12/01,2026/12/21,店B,200,,", "2026/12/01,2026/12/31,店C,300,,");
  const months = (closing_day: number | null, closes_at_month_end: boolean) =>
    parseCsv(csv, AMEX, "activity.csv", { closing_day, closes_at_month_end }).rows.map((x) => x.statement_month!.slice(0, 7));
  assert.deepEqual(months(18, false), ["2027-02", "2027-02", "2027-02"]);
  assert.deepEqual(months(20, false), ["2027-01", "2027-02", "2027-02"]);
  assert.deepEqual(months(null, true), ["2027-01", "2027-01", "2027-01"]);
});
