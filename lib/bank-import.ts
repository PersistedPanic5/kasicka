/**
 * Bank statement import from ANY csv / pasted table: the user tells the app
 * what each column is (Role) instead of the app knowing the bank's layout.
 * Pure functions only — the UI is components/BankImportModal.tsx, the insert
 * is the bank_import SQL function (migration 0024).
 */

export type Role = 'ignore' | 'date' | 'text' | 'amount' | 'debit' | 'credit' | 'type' | 'currency' | 'id';
export const ROLES: Role[] = ['ignore', 'date', 'text', 'amount', 'debit', 'credit', 'type', 'currency', 'id'];
export type DateFmt = 'DMY' | 'MDY' | 'YMD';

export interface Mapping {
  roles: Role[];
  decimal: ',' | '.';
  dateFmt: DateFmt;
  /** swap in/out (e.g. a card statement where spending is positive) */
  flip: boolean;
}
/** A remembered layout, stored per account in accounts.import_profiles. */
export interface Profile extends Mapping {
  signature: string;
  hasHeader: boolean;
}
export interface ImportRow {
  id: string;
  date: string;
  amount: number;
  text: string;
  details: string;
  currency: string;
}

/** Splits csv / tab / semicolon text (quotes respected). The delimiter is whichever of ; tab , is most common in the first line. */
export function parseTable(text: string): string[][] {
  text = text.replace(/^﻿/, '');
  const first = text.split(/\r?\n/).find((l) => l.trim()) ?? '';
  const count = (c: string) => first.split(c).length - 1;
  const d = [';', '\t', ','].reduce((best, c) => (count(c) > count(best) ? c : best), ';');
  const rows: string[][] = [];
  let row: string[] = [];
  let cur = '';
  let quoted = false;
  const endRow = () => {
    row.push(cur.trim());
    cur = '';
    if (row.some(Boolean)) rows.push(row);
    row = [];
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c !== '"') cur += c;
      else if (text[i + 1] === '"') (cur += '"'), i++;
      else quoted = false;
    } else if (c === '"') quoted = true;
    else if (c === d) (row.push(cur.trim()), (cur = ''));
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      endRow();
    } else cur += c;
  }
  endRow();
  const width = Math.max(0, ...rows.map((r) => r.length));
  return rows.map((r) => [...r, ...Array(width - r.length).fill('')]);
}

export function parseDate(s: string, fmt: DateFmt): string | null {
  const m = s.match(/(\d{1,4})\D+(\d{1,2})\D+(\d{1,4})/);
  if (!m) return null;
  const [a, b, c] = [Number(m[1]), Number(m[2]), Number(m[3])];
  let [y, mo, d] = fmt === 'YMD' ? [a, b, c] : fmt === 'DMY' ? [c, b, a] : [c, a, b];
  if (y < 100) y += 2000;
  const t = new Date(Date.UTC(y, mo - 1, d));
  if (t.getUTCFullYear() !== y || t.getUTCMonth() !== mo - 1 || t.getUTCDate() !== d || y < 1990 || y > 2100) return null;
  return t.toISOString().slice(0, 10);
}

/** Best guess of the date order from sample cells. */
export function detectDateFmt(samples: string[]): DateFmt {
  const parts = samples.map((s) => s.match(/(\d{1,4})\D+(\d{1,2})\D+(\d{1,4})/)).filter((m): m is RegExpMatchArray => !!m);
  if (parts.some((m) => m[1].length === 4)) return 'YMD';
  if (parts.some((m) => Number(m[1]) > 12)) return 'DMY';
  if (parts.some((m) => Number(m[2]) > 12)) return 'MDY';
  return 'DMY';
}

/** "1 234,50" / "1,234.50" / "(12.00)" / "−12,5 Kč" → number, or null. */
export function parseAmount(s: string, decimal: ',' | '.'): number | null {
  let v = s.replace(/[^\d.,\-−–()]/g, '');
  const neg = /[-−–]/.test(v) || /^\(.*\)$/.test(v);
  v = v.replace(/[^\d.,]/g, '');
  v = decimal === ',' ? v.replace(/\./g, '').replace(',', '.') : v.replace(/,/g, '');
  if (!/^\d*\.?\d+$/.test(v) && !/^\d+\.?$/.test(v)) return null;
  const n = Number(v);
  return Number.isFinite(n) ? (neg ? -n : n) : null;
}

export function detectDecimal(samples: string[]): ',' | '.' {
  return samples.some((s) => /\d,\d{1,2}\D*$/.test(s)) ? ',' : '.';
}

/** Does this "type" cell mean money going out? */
export const typeIsOut = (s: string) => /^(d|db|dbit|debit)$/i.test(s) || /^(odchoz|výdaj|vydaj|out|expense|výběr|-)/i.test(s);

/** First guess of every column's role, from its header text (the user can change any of them). */
export function guessRoles(headers: string[]): Role[] {
  const used = new Set<Role>();
  return headers.map((h) => {
    const rules: [Role, RegExp][] = [
      ['id', /(id\s*(pohybu|transakce|transaction)|transaction\s*id|reference|č\.?\s*transakce)/i],
      ['date', /(dat|date)/i],
      ['currency', /(měna|mena|currency|ccy)/i],
      ['debit', /(debit|výdaj|vydaj|odchoz)/i],
      ['credit', /(credit|příjem(?!c)|prijem(?!c)|příchoz|prichoz)/i],
      ['type', /(typ|type)/i],
      ['amount', /(částka|castka|amount|objem|value|suma|hodnota)/i],
      ['text', /(zpráva|zprava|poznámk|poznamk|popis|text|message|note|description|název|nazev|protistran|merchant|counterparty|detail|upřesnění)/i],
    ];
    const hit = rules.find(([role, re]) => re.test(h) && (role === 'text' || !used.has(role)));
    if (hit) used.add(hit[0]);
    return hit ? hit[0] : 'ignore';
  });
}

/**
 * Applies the mapping to the data rows. Rows without a readable date or a
 * non-zero amount (totals, notes, blank lines) are counted as skipped.
 * Identical rows within one file get #1, #2… so two same coffees on a day
 * both import, yet importing the same file again adds nothing.
 */
export function buildRows(data: string[][], m: Mapping): { rows: ImportRow[]; skipped: number } {
  const col = (r: Role) => m.roles.indexOf(r);
  const textCols = m.roles.map((r, i) => (r === 'text' ? i : -1)).filter((i) => i >= 0);
  const [cDate, cAmt, cDeb, cCre, cType, cCur, cId] = (['date', 'amount', 'debit', 'credit', 'type', 'currency', 'id'] as Role[]).map(col);
  const seen = new Map<string, number>();
  const rows: ImportRow[] = [];
  let skipped = 0;
  for (const r of data) {
    const date = cDate >= 0 ? parseDate(r[cDate], m.dateFmt) : null;
    let amount: number | null = null;
    if (cAmt >= 0) {
      const v = parseAmount(r[cAmt], m.decimal);
      amount = v === null ? null : cType >= 0 ? (typeIsOut(r[cType]) ? -Math.abs(v) : Math.abs(v)) : v;
    } else if (cDeb >= 0 || cCre >= 0) {
      const out = cDeb >= 0 ? parseAmount(r[cDeb], m.decimal) ?? 0 : 0;
      const inn = cCre >= 0 ? parseAmount(r[cCre], m.decimal) ?? 0 : 0;
      amount = Math.abs(inn) - Math.abs(out);
    }
    if (!date || !amount) {
      skipped++;
      continue;
    }
    if (m.flip) amount = -amount;
    amount = Math.round(amount * 100) / 100;
    const texts = textCols.map((i) => r[i]).filter(Boolean);
    const text = texts[0] ?? '';
    const bankId = cId >= 0 ? r[cId] : '';
    const key = `${date}|${amount}|${texts.join('|').slice(0, 80)}`;
    const n = (seen.get(key) ?? 0) + 1;
    seen.set(key, n);
    rows.push({
      id: bankId ? `id:${bankId}` : `imp:${key}#${n}`,
      date,
      amount,
      text,
      details: texts.slice(1).join(' · '),
      currency: cCur >= 0 ? r[cCur].toUpperCase() : '',
    });
  }
  return { rows, skipped };
}

/** Same header text (or same column count when there is no header) = same layout. */
export const signature = (data: string[][], hasHeader: boolean) =>
  hasHeader ? data[0].map((h) => h.toLowerCase()).join('|') : `#${data[0]?.length ?? 0}`;
