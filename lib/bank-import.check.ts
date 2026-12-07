// Run: npx tsx lib/bank-import.check.ts   (throws when the parser breaks)
import { merchantKey, buildRows, duplicateRoles, needsCombine, detectDateFmt, detectDecimal, guessRoles, parseAmount, parseDate, parseTable, signature } from './bank-import';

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

// two Text columns keep their names, VS is read, duplicate roles are found, problems say why
const v = parseTable('Datum;Zpráva;Poznámka;Částka;Variabilní symbol\n01.10.2026;Albert;oběd;-10,00;\n02.10.2026;Marek;splátka;500,00;1000012\nxx;a;b;5;');
const vr = guessRoles(v[0]);
eq(vr, ['date', 'text', 'text', 'amount', 'vs'], 'vs role');
const vb = buildRows(v.slice(1), { roles: vr, decimal: ',', dateFmt: 'DMY', flip: false }, v[0], 2);
eq(vb.rows.map((r) => r.details), ['Zpráva: Albert · Poznámka: oběd', 'Zpráva: Marek · Poznámka: splátka'], 'named parts');
eq(vb.rows[1].vs, '1000012', 'vs');
eq(vb.problems.map((p) => [p.line, p.reason]), [[4, 'date']], 'problems');
eq(duplicateRoles(['date', 'date', 'amount', 'amount', 'text', 'text', 'ignore', 'ignore']), ['date'], 'duplicate roles');
eq(buildRows(t.slice(1), { roles, decimal: ',', dateFmt: 'DMY', flip: false }).rows[0].details, '', 'one text column: no details');

// several Amount columns: sum / first minus rest / multiply / average
const q = parseTable('Datum;Zpráva;Cena;Poplatek\n01.10.2026;A;100,00;2,50\n02.10.2026;B;40,00;');
const qr = ['date', 'text', 'amount', 'amount'] as const;
const amt = (combine: 'sum' | 'sub' | 'mul' | 'avg') => buildRows(q.slice(1), { roles: [...qr], decimal: ',', dateFmt: 'DMY', flip: false, combine }).rows.map((r) => r.amount);
eq(amt('sum'), [102.5, 40], 'sum');
eq(amt('sub'), [97.5, 40], 'sub');
eq(amt('mul'), [250, 40], 'mul');
eq(amt('avg'), [51.25, 40], 'avg');
eq(needsCombine([...qr]), true, 'needs combine');
eq(duplicateRoles([...qr]), [], 'amount is not a duplicate');

// Air Bank: "Typ úhrady" is a payment type, "Směr úhrady" the direction; amounts are already signed
const ab = parseTable('Datum provedení;Směr úhrady;Typ úhrady;Částka v měně účtu\n06/12/2026;Odchozí;Platba kartou;-199\n05/12/2026;Odchozí;Odchozí úhrada;-4504,97\n07/12/2026;Příchozí;Příchozí úhrada;1000');
const abRoles = guessRoles(ab[0]);
eq(abRoles, ['date', 'type', 'ignore', 'amount'], 'air bank roles');
eq(buildRows(ab.slice(1), { roles: abRoles, decimal: ',', dateFmt: 'DMY', flip: false }).rows.map((r) => r.amount), [-199, -4504.97, 1000], 'signed amounts win');
// unsigned amount + direction column still works
const un = buildRows(parseTable('Datum;Směr;Částka\n01.10.2026;Odchozí;50\n02.10.2026;Příchozí;70').slice(1), { roles: ['date', 'type', 'amount'], decimal: ',', dateFmt: 'DMY', flip: false });
eq(un.rows.map((r) => r.amount), [-50, 70], 'unsigned + direction');
eq(guessRoles(['Referenční číslo', 'Reference']), ['id', 'ignore'], 'reference id');
eq([merchantKey('Nákup: Albert 1234'), merchantKey('TEDi 7828'), merchantKey('H&B Group Praha-Zlicin'), merchantKey('')], ['albert', 'tedi', 'h b', 'bank payment'], 'merchant key');
console.log('bank-import ok');
