// Run: npx tsx lib/bank-import.check.ts   (throws when the parser breaks)
import { buildRows, detectDateFmt, detectDecimal, guessRoles, parseAmount, parseDate, parseTable, signature } from './bank-import';

const eq = (a: unknown, b: unknown, what: string) => {
  if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${what}: ${JSON.stringify(a)} !== ${JSON.stringify(b)}`);
};

eq(parseAmount('-1 234,50 Kč', ','), -1234.5, 'cz amount');
eq(parseAmount('1,234.50', '.'), 1234.5, 'en amount');
eq(parseAmount('(12.00)', '.'), -12, 'parens');
eq(parseAmount('abc', '.'), null, 'junk');
eq(parseDate('31.12.2026', 'DMY'), '2026-12-31', 'dmy');
eq(parseDate('2026-02-30', 'YMD'), null, 'bad day');
eq(detectDateFmt(['13.10.2026', '1.2.2026']), 'DMY', 'fmt');
eq(detectDecimal(['12,50', '3']), ',', 'decimal');

// semicolon file, quoted field with ;, amount+type, two identical rows, one footer row
const t = parseTable('Datum;Zpráva;Částka;Měna;Typ\n13.10.2026;"Kavárna; Praha";50,00;CZK;DBIT\n13.10.2026;"Kavárna; Praha";50,00;CZK;DBIT\n14.10.2026;Mzda;30 000,00;CZK;CRDT\nCelkem;;;;');
eq(t.length, 5, 'rows');
const roles = guessRoles(t[0]);
eq(roles, ['date', 'text', 'amount', 'currency', 'type'], 'roles');
const { rows, skipped } = buildRows(t.slice(1), { roles, decimal: ',', dateFmt: 'DMY', flip: false });
eq(rows.map((r) => r.amount), [-50, -50, 30000], 'signs');
eq(new Set(rows.map((r) => r.id)).size, 3, 'unique ids');
eq(skipped, 1, 'skipped');
eq(signature(t, true), 'datum|zpráva|částka|měna|typ', 'signature');

// debit / credit columns
const d = parseTable('Date,Description,Debit,Credit\n2026-10-01,Shop,12.5,\n2026-10-02,Salary,,100');
eq(buildRows(d.slice(1), { roles: guessRoles(d[0]), decimal: '.', dateFmt: 'YMD', flip: false }).rows.map((r) => r.amount), [-12.5, 100], 'debit/credit');
console.log('bank-import ok');
