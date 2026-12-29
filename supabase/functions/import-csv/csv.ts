// カード会社の CSV を読む処理（通信や DB を使わない部分）。index.ts から使う。
// テスト: node --test supabase/functions/import-csv/csv.test.ts

// ---------------------------------------------------------------------------
// CSVパース（csv_import_profiles の設定に従って機械的に列を読み替えるだけ。
// 未知の形式を推測することはしない）
// ---------------------------------------------------------------------------
export type Profile = {
  issuer: string;
  encoding: string;
  header_rows_to_skip: number;
  date_column: number;
  date_format: string;
  merchant_column: number;
  amount_column: number;
  memo_column: number | null;
  skip_if_date_empty: boolean;
};

export type ParsedRow = {
  used_date: string;
  merchant: string;
  amount: number;
  memo: string | null;
  statement_month: string | null; // CSV から分かった支払月（YYYY-MM-01）。分からなければ null（DB が締め日から計算する）
};

// 簡易CSV行パーサー（ダブルクォート対応）
function parseCsvLine(line: string): string[] {
  const cells: string[] = [];
  let cur = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (inQuotes) {
      if (c === '"') {
        if (line[i + 1] === '"') { cur += '"'; i++; } else { inQuotes = false; }
      } else {
        cur += c;
      }
    } else {
      if (c === '"') inQuotes = true;
      else if (c === ",") { cells.push(cur); cur = ""; }
      else cur += c;
    }
  }
  cells.push(cur);
  return cells;
}

function normalizeDate(raw: string, format: string): string {
  // "YYYY/MM/DD"（Vpass, アメックス, JCB, SAISON）と
  // "YYYY-MM-DD"（To Me CARD/NICOS）に対応。今後カード会社が増えたら分岐を追加する。
  if (format === "YYYY/MM/DD") {
    const m = raw.trim().match(/^(\d{4})\/(\d{1,2})\/(\d{1,2})$/);
    if (!m) throw new Error(`日付の形式が想定外です: ${raw}`);
    const [, y, mo, d] = m;
    return `${y}-${mo.padStart(2, "0")}-${d.padStart(2, "0")}`;
  }
  if (format === "YYYY-MM-DD") {
    const m = raw.trim().match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
    if (!m) throw new Error(`日付の形式が想定外です: ${raw}`);
    const [, y, mo, d] = m;
    return `${y}-${mo.padStart(2, "0")}-${d.padStart(2, "0")}`;
  }
  throw new Error(`未対応の date_format です: ${format}`);
}

// 三井住友カード（Vpass）の「確定前」形式のCSVか。
// 確定後のCSVは1行目が「氏名 様,カード番号,カード名」の見出しで、3列目が金額。
// 確定前は見出し行が無く「利用日,利用先,ご本人,1回払い,,'26/12,金額,…」と並ぶ（2026-10-24・2026-11-21に確認）。
// 列の位置が違ううえ、利用先の書き方も確定後と違う（スペース、海外利用の店名）ため、読み替えて取り込むと
// 確定後のCSVを取り込んだときに同じ明細が二重に登録される。なので確定前の形式はファイルごと取り込まない。
export function isSmbcUnconfirmedCsv(bytes: Uint8Array): boolean {
  const text = new TextDecoder("shift_jis").decode(bytes);
  const first = text.split(/\r\n|\r|\n/).find((l) => l.trim().length > 0);
  if (!first || first.includes("様,")) return false;
  const cells = parseCsvLine(first).map((c) => c.trim());
  return cells.length > 6 && /^20\d{2}\/\d{1,2}\/\d{1,2}$/.test(cells[0]) && /^'\d{2}\/\d{2}$/.test(cells[5]);
}

type SkippedRow = { raw: string; reason: string };
export type ParseResult = {
  rows: ParsedRow[];
  skipped: SkippedRow[];
  declaredTotal: number | null; // CSV に書かれている請求額の合計（書かれていないカードは null）
};

// ---------------------------------------------------------------------------
// 支払月: カード会社がどの請求に入れたかを CSV から読む。
// 利用日と締め日から計算すると、締め日の前に使って後から届いた明細が前の月に入ってしまうため。
//   amex       … 「データ処理日」をカード設定の締め日で区切り、締め月の翌月払い（ヒルトンは18日締め。2026-10〜12 の3請求分で確認）
//   jcb/saison … CSV の先頭にある「お支払日」の月
//   smbc_vpass … ファイル名の年月（202701.csv ＝ 2027年1月支払分）
//   nicos      … ファイル名の年月（BILL2612.csv）は締め月なので、その翌月
// 半自動版は「取得日時_元のファイル名の年月.csv」（例: 20261229121048_202701.csv）で保存する。
// ---------------------------------------------------------------------------
export type Closing = { closing_day: number | null; closes_at_month_end: boolean };

const AMEX_POSTED_COLUMN = 1;

function monthStart(year: number, month: number, add = 0): string {
  const i = year * 12 + (month - 1) + add;
  return `${Math.floor(i / 12)}-${String((i % 12) + 1).padStart(2, "0")}-01`;
}

function amexStatementMonth(postedRaw: string, closing: Closing): string | null {
  const m = postedRaw.trim().match(/^(\d{4})\/(\d{1,2})\/(\d{1,2})$/);
  if (!m) return null;
  const closed = closing.closes_at_month_end || Number(m[3]) <= (closing.closing_day ?? 31);
  return monthStart(Number(m[1]), Number(m[2]), closed ? 1 : 2);
}

export function fileStatementMonth(issuer: string, lines: string[], fileName: string): string | null {
  if (issuer === "jcb" || issuer === "saison") {
    for (const line of lines.slice(0, 6)) {
      const cells = parseCsvLine(line).map((c) => c.trim());
      const i = cells.findIndex((c) => c === "今回のお支払日" || c === "お支払日");
      const m = i >= 0 ? (cells[i + 1] ?? "").match(/^(\d{4})\/(\d{1,2})/) : null;
      if (m) return monthStart(Number(m[1]), Number(m[2]));
    }
    return null;
  }
  if (issuer === "smbc_vpass" || issuer === "nicos") {
    const m = fileName.match(/(?:^20|_20|^BILL)(\d{2})(0[1-9]|1[0-2])(?:\s*\(\d+\))?\.csv$/i);
    return m ? monthStart(2000 + Number(m[1]), Number(m[2]), issuer === "nicos" ? 1 : 0) : null;
  }
  return null;
}

function toNumber(raw: string | undefined): number | null {
  const n = Number((raw ?? "").replace(/[,\s]/g, "").replace(/[０-９]/g, (d) => String.fromCharCode(d.charCodeAt(0) - 0xfee0)));
  return raw !== undefined && raw.trim() !== "" && Number.isFinite(n) ? n : null;
}

function findDeclaredTotal(issuer: string, lines: string[]): number | null {
  const rows = lines.map((l) => parseCsvLine(l).map((c) => c.trim()));
  if (issuer === "smbc_vpass") {
    // 末尾の合計行（日付なし、列5だけに金額）
    const last = rows[rows.length - 1] ?? [];
    return last[0] === "" && last[1] === "" ? toNumber(last[5]) : null;
  }
  if (issuer === "jcb" || issuer === "saison") {
    for (const cells of rows.slice(0, 6)) {
      const i = cells.findIndex((c) => c.startsWith("今回のお支払金額合計") || c === "今回ご請求額");
      if (i >= 0) return toNumber(cells[i + 1]);
    }
  }
  if (issuer === "nicos") {
    // 小計の区切り行（例: --------,…ご利用分,--------,-------,－－,－（,12000,）小計－－）
    const totals = rows.filter((c) => (c[7] ?? "").includes("小計")).map((c) => toNumber(c[6]));
    if (totals.length > 0 && totals.every((t) => t !== null)) return totals.reduce((a, b) => a! + b!, 0);
  }
  return null;
}

export function parseCsv(bytes: Uint8Array, profile: Profile, fileName: string, closing: Closing): ParseResult {
  const decoder = new TextDecoder(profile.encoding);
  const text = decoder.decode(bytes);
  const lines = text.split(/\r\n|\r|\n/).filter((l) => l.length > 0);
  const dataLines = lines.slice(profile.header_rows_to_skip);

  const rows: ParsedRow[] = [];
  const skipped: SkippedRow[] = [];
  const fileMonth = fileStatementMonth(profile.issuer, lines, fileName);

  for (const line of dataLines) {
    const cells = parseCsvLine(line);
    const dateRaw = (cells[profile.date_column] ?? "").trim();
    if (profile.skip_if_date_empty && dateRaw === "") continue; // 合計行などをスキップ
    // 日付欄が全角/半角のダッシュだけの行（カード会社のCSVに混ざる「小計」区切り行など）は
    // 利用明細ではないので、要確認扱いにもせず無条件で読み飛ばす
    if (/^[-－]+$/.test(dateRaw)) continue;
    // 三井住友の CSV に複数のカード（ApplePay／iD など）が入っているときの、2枚目以降の「氏名 様,カード番号,カード名」
    if (/^\d{4}-\d{2}\*\*-/.test((cells[1] ?? "").trim())) continue;

    const merchant = (cells[profile.merchant_column] ?? "").trim();
    const amountRaw = (cells[profile.amount_column] ?? "").trim();
    const amount = Number(amountRaw.replace(/,/g, ""));

    // アメックスの「前回分口座振替金額」は前回の請求の引き落としで、利用でも返金でもない
    if (profile.issuer === "amex" && merchant.startsWith("前回分口座振替")) continue;

    // 解釈できない値は、この1行だけスキップして手入力での確認に回す
    // （1行の異常でファイル全体の取り込みを止めない）。マイナス金額（返金・キャッシュバック）は請求額から
    // 引かれるので、そのまま取り込む
    if (amountRaw === "" || !Number.isFinite(amount)) {
      skipped.push({
        raw: line,
        reason: `要確認(自動取り込み対象外): date=${dateRaw} amount="${amountRaw}"`,
      });
      continue;
    }

    let usedDate: string;
    try {
      usedDate = normalizeDate(dateRaw, profile.date_format);
    } catch (e) {
      skipped.push({ raw: line, reason: errorMessage(e) });
      continue;
    }

    const memo = profile.memo_column != null ? (cells[profile.memo_column] ?? "").trim() || null : null;

    const statementMonth = profile.issuer === "amex" ? amexStatementMonth(cells[AMEX_POSTED_COLUMN] ?? "", closing) : fileMonth;
    rows.push({ used_date: usedDate, merchant, amount: Math.round(amount), memo, statement_month: statementMonth });
  }
  return { rows, skipped, declaredTotal: findDeclaredTotal(profile.issuer, lines) };
}

// supabase-jsのエラーはErrorのインスタンスとは限らず、そのままStringにすると
// "[object Object]" になってしまうことがあるため、中身を掘り出す
export function errorMessage(e: unknown): string {
  if (e instanceof Error) return e.message;
  if (e && typeof e === "object") {
    const anyE = e as Record<string, unknown>;
    const parts = [anyE.message, anyE.details, anyE.hint, anyE.code]
      .filter((v) => v !== undefined && v !== null)
      .map(String);
    if (parts.length > 0) return parts.join(" / ");
    try {
      return JSON.stringify(e);
    } catch {
      return String(e);
    }
  }
  return String(e);
}

async function sha256Hex(src: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(src));
  return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

// 二重取り込みを防ぐためのハッシュ。同じ日・同じ利用先・同じ金額の明細が1つの CSV に複数あるときは、
// 2件目以降に「何件目か」を加えて別の明細として扱う（1件目は従来と同じ値なので、取り込み済みの明細とも一致する）。
export async function importHashes(cardId: string, rows: ParsedRow[]): Promise<string[]> {
  const seen = new Map<string, number>();
  const hashes: string[] = [];
  for (const r of rows) {
    const src = `${cardId}|${r.used_date}|${r.merchant}|${r.amount}`;
    const n = (seen.get(src) ?? 0) + 1;
    seen.set(src, n);
    hashes.push(await sha256Hex(n === 1 ? src : `${src}|${n}`));
  }
  return hashes;
}

export function sumByStatementMonth(rows: ParsedRow[]): Map<string, number> {
  const sums = new Map<string, number>();
  for (const r of rows) {
    if (r.statement_month) sums.set(r.statement_month, (sums.get(r.statement_month) ?? 0) + r.amount);
  }
  return sums;
}
