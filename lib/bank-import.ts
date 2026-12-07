/**
 * Bank statement import from ANY csv / pasted table: the user tells the app
 * what each column is (Role) instead of the app knowing the bank's layout.
 * Pure functions only — the UI is components/BankImportModal.tsx, the insert
 * is the bank_import SQL function (migration 0024).
 */

export type Role = 'ignore' | 'date' | 'text' | 'amount' | 'debit' | 'credit' | 'type' | 'currency' | 'id' | 'vs';
export const ROLES: Role[] = ['ignore', 'date', 'text', 'amount', 'debit', 'credit', 'type', 'currency', 'id', 'vs'];
export type DateFmt = 'DMY' | 'MDY' | 'YMD';
/** What to do when several columns carry a number (Amount / Out / In): add them, first minus the rest, multiply, or average. */
export type Combine = 'sum' | 'sub' | 'mul' | 'avg';
export const COMBINES: Combine[] = ['sum', 'sub', 'mul', 'avg'];
export const NUMERIC_ROLES: Role[] = ['amount', 'debit', 'credit'];

export interface Mapping {
  roles: Role[];
  decimal: ',' | '.';
  dateFmt: DateFmt;
  /** swap in/out (e.g. a card statement where spending is positive) */
  flip: boolean;
  /** how several Amount (Out, In) columns become one number; missing in older saved layouts = sum */
  combine?: Combine;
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
  /** variable symbol (matches incoming payments to debts) */
  vs: string;
}
/** A data row that could not be turned into a payment. `line` is its 1-based line in the pasted text. */
export interface Problem {
  line: number;
  reason: 'date' | 'amount';
  cells: string[];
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
      ['vs', /(variabiln|var\.?\s*symbol|\bvs\b)/i],
      ['id', /(id\s*(pohybu|transakce|transaction)|transaction\s*id|refer|č\.?\s*transakce)/i],
      ['date', /(dat|date)/i],
      ['currency', /(měna|mena|currency|ccy)/i],
      ['debit', /(debit|výdaj|vydaj|odchoz)/i],
      ['credit', /(credit|příjem(?!c)|prijem(?!c)|příchoz|prichoz)/i],
      // "Typ úhrady" (payment type: card payment, transfer…) is NOT in/out — only a direction column is
      ['type', /(směr|smer|direction|debit\s*\/\s*credit|dbcr|cr\/dr|^\s*(typ|type)\s*$)/i],
      ['amount', /(částka|castka|amount|objem|value|suma|hodnota|cena|price)/i],
      ['text', /(zpráva|zprava|poznámk|poznamk|popis|text|message|note|description|název|nazev|protistran|merchant|counterparty|detail|upřesnění)/i],
    ];
    const hit = rules.find(([role, re]) => re.test(h) && (role === 'text' || !used.has(role)));
    if (hit) used.add(hit[0]);
    return hit ? hit[0] : 'ignore';
  });
}

/** Non-text roles that more than one column claims (only the first would be used, so the UI blocks it). */
export const duplicateRoles = (roles: Role[]): Role[] =>
  [...new Set(roles.filter((r, i) => r !== 'ignore' && r !== 'text' && !NUMERIC_ROLES.includes(r) && roles.indexOf(r) !== i))];

/** Does any numeric role sit on more than one column (so the user must pick how to combine them)? */
export const needsCombine = (roles: Role[]) => NUMERIC_ROLES.some((r) => roles.filter((x) => x === r).length > 1);

/** The numbers of the given columns as one: blanks are ignored, null when no column holds a number. */
function combineNumbers(r: string[], cols: number[], m: Mapping): number | null {
  const v = cols.map((i) => parseAmount(r[i], m.decimal)).filter((x): x is number => x !== null);
  if (!v.length) return null;
  switch (m.combine ?? 'sum') {
    case 'sub': return v.slice(1).reduce((a, b) => a - b, v[0]);
    case 'mul': return v.reduce((a, b) => a * b, 1);
    case 'avg': return v.reduce((a, b) => a + b, 0) / v.length;
    default: return v.reduce((a, b) => a + b, 0);
  }
}

/**
 * Applies the mapping to the data rows. Rows without a readable date or a
 * non-zero amount (totals, notes, blank lines) are returned in `problems`.
 * Identical rows within one file get #1, #2… so two same coffees on a day
 * both import, yet importing the same file again adds nothing.
 * `names` = the column names; several Amount columns are combined as `m.combine`; with 2+ Text columns each part of the note is
 * written "Name: value" so you can tell them apart later.
 */
export function buildRows(
  data: string[][],
  m: Mapping,
  names: string[] = [],
  firstLine = 1,
): { rows: ImportRow[]; skipped: number; problems: Problem[] } {
  const col = (r: Role) => m.roles.indexOf(r);
  const textCols = m.roles.map((r, i) => (r === 'text' ? i : -1)).filter((i) => i >= 0);
  const cols = (r: Role) => m.roles.map((x, i) => (x === r ? i : -1)).filter((i) => i >= 0);
  const [cDate, cType, cCur, cId, cVs] = (['date', 'type', 'currency', 'id', 'vs'] as Role[]).map(col);
  const [amtCols, debCols, creCols] = [cols('amount'), cols('debit'), cols('credit')];
  const seen = new Map<string, number>();
  const rows: ImportRow[] = [];
  const problems: Problem[] = [];
  data.forEach((r, line) => {
    const date = cDate >= 0 ? parseDate(r[cDate], m.dateFmt) : null;
    let amount: number | null = null;
    if (amtCols.length) {
      const v = combineNumbers(r, amtCols, m);
      // a sign written in the amount wins; the In/out column only decides for unsigned amounts
      amount = v === null ? null : cType >= 0 && v >= 0 ? (typeIsOut(r[cType]) ? -v : v) : v;
    } else if (debCols.length || creCols.length) {
      const out = debCols.length ? combineNumbers(r, debCols, m) ?? 0 : 0;
      const inn = creCols.length ? combineNumbers(r, creCols, m) ?? 0 : 0;
      amount = Math.abs(inn) - Math.abs(out);
    }
    if (!date || !amount) {
      problems.push({ line: firstLine + line, reason: date ? 'amount' : 'date', cells: r });
      return;
    }
    if (m.flip) amount = -amount;
    amount = Math.round(amount * 100) / 100;
    const parts = textCols.filter((i) => r[i]);
    const text = parts.length ? r[parts[0]] : '';
    const bankId = cId >= 0 ? r[cId] : '';
    const key = `${date}|${amount}|${parts.map((i) => r[i]).join('|').slice(0, 80)}`;
    const n = (seen.get(key) ?? 0) + 1;
    seen.set(key, n);
    rows.push({
      // the bank's own id is stored as is, so it also matches the same movement synced from Fio
      id: bankId || `imp:${key}#${n}`,
      date,
      amount,
      text,
      details: parts.length > 1 ? parts.map((i) => `${names[i] || `#${i + 1}`}: ${r[i]}`).join(' · ') : '',
      currency: cCur >= 0 ? r[cCur].toUpperCase().trim() : '',
      vs: cVs >= 0 ? r[cVs].trim() : '',
    });
  });
  return { rows, skipped: problems.length, problems };
}

/** The merchant key bank_rules are filed under — same cleanup as the bank_import SQL function (0024): drop "Nákup:" and trailing numbers, first two words. */
export function merchantKey(text: string): string {
  const t = text.replace(/\s+/g, ' ').trim().replace(/^(Nákup|Nakup|Platba kartou|Online platba)\s*:\s*/i, '').replace(/(\s+\d+)+$/, '').trim() || 'Bank payment';
  return t.slice(0, 80).toLowerCase().split(/[^\p{L}]+/u).filter(Boolean).slice(0, 2).join(' ');
}

/** Same header text (or same column count when there is no header) = same layout. */
export const signature = (data: string[][], hasHeader: boolean) =>
  hasHeader ? data[0].map((h) => h.toLowerCase()).join('|') : `#${data[0]?.length ?? 0}`;
