import type { ReactNode } from 'react';
import { createElement, useMemo, useRef, useState } from 'react';
import { Modal, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { useTheme } from '@/lib/theme-context';
import { fontFamily } from '@/lib/theme';
import { useLanguage } from '@/lib/language-context';
import { supabase } from '@/lib/supabase';
import { ensureRate, toCzk } from '@/lib/exchange-rates';
import { useAuth } from '@/lib/auth-context';
import {
  buildRows,
  detectDateFmt,
  detectDecimal,
  merchantKey,
  COMBINES,
  duplicateRoles,
  needsCombine,
  guessRoles,
  parseDate,
  parseTable,
  ROLES,
  signature,
  type Combine,
  type DateFmt,
  type ImportRow,
  type Profile,
  type Role,
  type Problem,
} from '@/lib/bank-import';
import type { Account } from '@/types/database';

const DATE_LOOKS = /\d{1,4}[.\/-]\d{1,2}[.\/-]\d{1,4}/;
const FORMATS: { id: DateFmt; label: string }[] = [
  { id: 'DMY', label: '31.12.2026' },
  { id: 'MDY', label: '12/31/2026' },
  { id: 'YMD', label: '2026-12-31' },
];

/** flag: same = already there, maybe = looks like a duplicate, changed = same bank id but another amount/date (can be overwritten), locked = changed but already saved (stays) */
type Row = ImportRow & { on: boolean; flag?: 'same' | 'maybe' | 'changed' | 'locked'; old?: { amount: number; date: string } };
type Rate = Awaited<ReturnType<typeof ensureRate>>['rate'];
const PAGE = 50;

/** Every row of a query, 1000 at a time (the API's page size). */
async function all<T>(page: (from: number, to: number) => PromiseLike<{ data: T[] | null }>): Promise<T[]> {
  const out: T[] = [];
  for (let from = 0; ; from += 1000) {
    const { data } = await page(from, from + 999);
    out.push(...(data ?? []));
    if ((data?.length ?? 0) < 1000) return out;
  }
}
const shift = (iso: string, days: number) => new Date(Date.parse(iso) + days * 86400000).toISOString().slice(0, 10);

/**
 * Import a bank statement the app has never seen: paste text or pick a csv,
 * then mark what each column is (Date, Amount, Text, …). The layout is
 * remembered per account (by header text), so next month it is one click.
 * Rows go to the Bank inbox through bank_import (migrations 0025, 0026).
 * Steps: input → map → check (errors, unknown currencies, duplicates) →
 * optional review (edit any cell) → import.
 */
export function BankImportModal({
  accounts,
  accountId,
  onClose,
  onDone,
}: {
  accounts: Account[];
  accountId?: string;
  onClose: () => void;
  onDone: (message: string) => void;
}) {
  const { tokens } = useTheme();
  const { t } = useLanguage();
  const { user } = useAuth();
  const [account, setAccount] = useState(accountId ?? accounts.find((a) => a.bank_provider !== 'FIO')?.id ?? accounts[0]?.id ?? '');
  const [text, setText] = useState('');
  const [step, setStep] = useState<'input' | 'map' | 'check' | 'review'>('input');
  const [hasHeader, setHasHeader] = useState(true);
  const [roles, setRoles] = useState<Role[]>([]);
  const [decimal, setDecimal] = useState<',' | '.'>(',');
  const [dateFmt, setDateFmt] = useState<DateFmt>('DMY');
  const [flip, setFlip] = useState(false);
  const [combine, setCombine] = useState<Combine>('sum');
  const [remember, setRemember] = useState(true);
  const [usedSaved, setUsedSaved] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [rows, setRows] = useState<Row[]>([]);
  const [problems, setProblems] = useState<Problem[]>([]);
  const [checking, setChecking] = useState(false);
  const [tracked, setTracked] = useState<string[]>([]);
  const [active, setActive] = useState<string[]>([]);
  const [noRate, setNoRate] = useState<Set<number>>(new Set());
  const [manualHits, setManualHits] = useState(0);
  const [ruleKeys, setRuleKeys] = useState<Set<string>>(new Set());
  const [page, setPage] = useState(0);
  const [onlyFlagged, setOnlyFlagged] = useState(false);
  const rates = useRef(new Map<string, Rate>());

  const table = useMemo(() => parseTable(text), [text]);
  const acc = accounts.find((a) => a.id === account);
  const data = hasHeader ? table.slice(1) : table;
  const headers = (hasHeader ? table[0] : undefined) ?? (table[0] ?? []).map((_, i) => `${t('bankImport.column')} ${i + 1}`);
  const built = useMemo(
    () => (step === 'map' ? buildRows(data, { roles, decimal, dateFmt, flip, combine }, headers, hasHeader ? 2 : 1) : null),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [step, data, roles, decimal, dateFmt, flip, combine],
  );
  const hasCols = roles.includes('date') && (roles.includes('amount') || roles.includes('debit') || roles.includes('credit'));
  const dupRoles = duplicateRoles(roles);
  const canCheck = hasCols && dupRoles.length === 0 && !!built?.rows.length;
  const hasVs = roles.includes('vs');

  /** Sets up the mapping screen for a header / no-header reading of the same text. */
  function setup(header: boolean) {
    const rows = header ? table.slice(1) : table;
    const names = header ? table[0] : [];
    const saved = ((acc?.import_profiles ?? []) as Profile[]).find((p) => p.hasHeader === header && p.signature === signature(table, header));
    setHasHeader(header);
    setUsedSaved(!!saved);
    if (saved) {
      setRoles(saved.roles);
      setDecimal(saved.decimal);
      setDateFmt(saved.dateFmt);
      setFlip(saved.flip);
      setCombine(saved.combine ?? 'sum');
      return;
    }
    const guess = header ? guessRoles(names) : table[0].map((): Role => 'ignore');
    const col = (r: Role) => rows.map((x) => x[guess.indexOf(r)] ?? '');
    setRoles(guess);
    setFlip(false);
    setCombine('sum');
    setDecimal(detectDecimal(col('amount').concat(col('debit'), col('credit'))));
    setDateFmt(detectDateFmt(col('date')));
  }

  function next() {
    setError(null);
    if (table.length === 0) return setError(t('bankImport.empty'));
    setStep('map');
    setup(!table[0].some((c) => DATE_LOOKS.test(c)));
  }

  async function readFile(e: { target: { files?: FileList | null } }) {
    const file = e.target.files?.[0];
    if (!file) return;
    const buf = await file.arrayBuffer();
    try {
      setText(new TextDecoder('utf-8', { fatal: true }).decode(buf));
    } catch {
      setText(new TextDecoder('windows-1250').decode(buf)); // older Czech bank exports
    }
  }

  async function rateFor(currency: string, date: string): Promise<Rate> {
    const k = `${currency}|${date}`;
    if (!rates.current.has(k)) rates.current.set(k, (await ensureRate(currency, date)).rate);
    return rates.current.get(k) ?? null;
  }
  const foreign = (r: Row) => !!r.currency && r.currency !== 'CZK';

  /** Check step: what could go wrong, before anything is written. */
  async function check(list: Row[], first: boolean) {
    if (!acc) return;
    setChecking(true);
    const dates = list.map((r) => r.date).sort();
    const [lo, hi] = [dates[0] ?? '', dates[dates.length - 1] ?? ''];
    const [prof, have, manual, rules] = await Promise.all([
      supabase.from('profile').select('tracked_currencies, active_currencies').eq('id', user?.id ?? '').maybeSingle(),
      lo
        ? all<{ movement_id: string; booked_date: string; amount: number; status: string }>((f, to) =>
            supabase.from('bank_transactions').select('movement_id, booked_date, amount, status').eq('account_id', acc.id).gte('booked_date', lo).lte('booked_date', hi).range(f, to),
          )
        : [],
      lo
        ? all<{ transaction_date: string; type: string; amount: number }>((f, to) =>
            supabase
              .from('transactions')
              .select('transaction_date, type, amount')
              .eq('account_id', acc.id)
              .eq('status', 'PAID')
              .is('fio_movement_id', null)
              .in('type', ['EXPENSE', 'INCOME'])
              .gte('transaction_date', shift(lo, -3))
              .lte('transaction_date', shift(hi, 3))
              .range(f, to),
          )
        : [],
      all<{ match_key: string }>((f, to) => supabase.from('bank_rules').select('match_key').range(f, to)),
    ]);
    setRuleKeys(new Set(rules.map((x) => x.match_key)));
    setTracked(prof.data?.tracked_currencies ?? []);
    setActive(prof.data?.active_currencies ?? []);

    // foreign rows are compared in CZK, so look their rates up first
    const missing = new Set<number>();
    const inCzk = new Map<number, number>();
    for (let i = 0; i < list.length; i++) {
      if (!foreign(list[i])) continue;
      const rate = await rateFor(list[i].currency, list[i].date);
      if (!rate) missing.add(i);
      else inCzk.set(i, (list[i].amount < 0 ? -1 : 1) * toCzk(Math.abs(list[i].amount), rate));
    }

    // already in the inbox: same id = the same payment (maybe with a different amount or date — then you choose
    // to overwrite or ignore); same day + amount without the same id = probably a duplicate
    const ids = new Set(list.map((r) => r.id));
    const left = new Map<string, number>();
    for (const h of have) if (!ids.has(h.movement_id)) left.set(`${h.booked_date}|${Number(h.amount)}`, (left.get(`${h.booked_date}|${Number(h.amount)}`) ?? 0) + 1);
    const haveBy = new Map(have.map((h) => [h.movement_id, h]));
    const next = list.map((r, i): Row => {
      let flag: Row['flag'];
      let old: Row['old'];
      const h = haveBy.get(r.id);
      if (h) {
        const now = foreign(r) ? inCzk.get(i) : r.amount;
        const differs = now !== undefined && (Math.abs(Number(h.amount) - now) > 0.005 || h.booked_date !== r.date);
        flag = !differs ? 'same' : h.status === 'NEW' || h.status === 'IGNORED' ? 'changed' : 'locked';
        old = { amount: Number(h.amount), date: h.booked_date };
      } else if (!foreign(r) && (left.get(`${r.date}|${r.amount}`) ?? 0) > 0) {
        left.set(`${r.date}|${r.amount}`, left.get(`${r.date}|${r.amount}`)! - 1);
        flag = 'maybe';
      }
      return { ...r, flag, old, on: first ? !flag : r.on && flag !== 'locked' };
    });

    // "Is this the one you entered?" candidates (same rule as the bank_import function)
    setManualHits(
      next.filter((r) => r.on && manual.some((m) => Number(m.amount) === Math.abs(r.amount) && m.type === (r.amount < 0 ? 'EXPENSE' : 'INCOME') && Math.abs(Date.parse(m.transaction_date) - Date.parse(r.date)) <= 3 * 86400000)).length,
    );

    setNoRate(missing);
    setRows(next);
    setChecking(false);
  }

  function goCheck() {
    if (!built) return;
    setError(null);
    const list = built.rows.map((r): Row => ({ ...r, on: true }));
    setProblems(built.problems);
    setRows(list);
    setPage(0);
    setStep('check');
    check(list, true);
  }

  async function addCurrencies(codes: string[]) {
    const tr = [...new Set([...tracked, ...codes])];
    const ac = [...new Set([...active, ...codes])];
    setTracked(tr);
    setActive(ac);
    await supabase.from('profile').update({ tracked_currencies: tr, active_currencies: ac }).eq('id', user?.id ?? '');
  }

  const edit = (i: number, patch: Partial<Row>) => setRows((p) => p.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  const pick = rows.filter((r, i) => r.on && r.flag !== 'locked' && !noRate.has(i));
  const untracked = [...new Set(rows.filter((r) => r.on && foreign(r)).map((r) => r.currency))].filter((c) => !tracked.includes(c));
  const same = rows.filter((r) => r.flag === 'same').length;
  const maybe = rows.filter((r) => r.flag === 'maybe').length;
  const changed = rows.filter((r) => r.flag === 'changed');
  const locked = rows.filter((r) => r.flag === 'locked').length;
  const setChanged = (on: boolean) => setRows((p) => p.map((r) => (r.flag === 'changed' ? { ...r, on } : r)));
  const lost = rows.filter((r, i) => r.on && noRate.has(i)).length;
  const shown = rows.map((r, i) => [r, i] as const).filter(([r, i]) => !onlyFlagged || r.flag || noRate.has(i) || !r.on);
  const ruled = rows.filter((r) => r.on && r.amount < 0 && ruleKeys.has(merchantKey(r.text))).length;
  const withVs = rows.filter((r) => r.on && r.vs && r.amount > 0).length;

  async function run() {
    if (!acc) return;
    setBusy(true);
    setError(null);
    // foreign-currency rows are stored in CZK at the ČNB rate of their day (same as Record expense)
    const send: ImportRow[] = [];
    const fixes: ImportRow[] = []; // same bank id, other amount/date: overwritten when you chose so
    let missing = 0;
    for (const { on, flag, old, ...r } of rows.filter((x) => x.on && x.flag !== 'locked')) {
      const out = flag === 'changed' ? fixes : send;
      if (r.currency && r.currency !== 'CZK') {
        const rate = await rateFor(r.currency, r.date);
        const czk = rate ? toCzk(Math.abs(r.amount), rate) : NaN;
        if (!Number.isFinite(czk)) {
          missing++;
          continue;
        }
        const was = `${Math.abs(r.amount)} ${r.currency}`;
        out.push({ ...r, amount: r.amount < 0 ? -czk : czk, details: [r.details, was].filter(Boolean).join(' · ') });
      } else out.push(r);
    }
    let added = 0;
    const batch = crypto.randomUUID(); // one id for all chunks, so the whole import can be undone (migration 0026)
    for (let i = 0; i < send.length; i += 500) {
      const { data: n, error: err } = await supabase.rpc('bank_import', { p_account_id: acc.id, p_rows: send.slice(i, i + 500), p_batch: batch });
      if (err) {
        setBusy(false);
        return setError(t('bankImport.failed'));
      }
      added += Number(n ?? 0);
    }
    let fixed = 0;
    for (let i = 0; i < fixes.length; i += 500) {
      const { data: n, error: err } = await supabase.rpc('bank_import_overwrite', { p_account_id: acc.id, p_rows: fixes.slice(i, i + 500) });
      if (err) {
        setBusy(false);
        return setError(t('bankImport.failed'));
      }
      fixed += Number(n ?? 0);
    }
    if (remember && hasCols) {
      const profile: Profile = { signature: signature(table, hasHeader), hasHeader, roles, decimal, dateFmt, flip, combine };
      const others = ((acc.import_profiles ?? []) as Profile[]).filter((p) => !(p.hasHeader === hasHeader && p.signature === profile.signature));
      await supabase.from('accounts').update({ import_profiles: [...others, profile].slice(-5) }).eq('id', acc.id);
    }
    setBusy(false);
    const note = (missing ? ` ${t('bankImport.noRate').replace('{n}', String(missing))}` : '') + (fixed ? ` ${t('bankImport.overwritten').replace('{n}', String(fixed))}` : '');
    onDone(
      t('bankImport.done')
        .replace('{n}', String(added))
        .replace('{d}', String(send.length - added))
        .replace('{s}', String(problems.length + rows.filter((x) => !x.on).length)) + note,
    );
    onClose();
  }

  const Chip = ({ on, label, onPress }: { on: boolean; label: string; onPress: () => void }) => (
    <Pressable onPress={onPress} style={[s.chip, { backgroundColor: on ? tokens.accent : tokens.card }]}>
      <Text style={{ color: on ? tokens.accentText : tokens.text, fontFamily: fontFamily.semibold, fontSize: 13 }}>{label}</Text>
    </Pressable>
  );
  const Line = ({ tone, text, children }: { tone: 'ok' | 'warn' | 'bad' | 'info'; text: string; children?: ReactNode }) => {
    const c = tone === 'ok' ? tokens.greenFg : tone === 'bad' ? tokens.coral : tone === 'warn' ? tokens.amberFg : tokens.textMuted;
    return (
      <View style={{ flexDirection: 'row', gap: 8 }}>
        <Text style={{ color: c, fontFamily: fontFamily.bold, fontSize: 14, width: 16 }}>{tone === 'ok' ? '✓' : tone === 'bad' ? '✕' : tone === 'warn' ? '⚠' : 'ℹ'}</Text>
        <View style={{ flex: 1, gap: 4 }}>
          <Text style={{ color: tokens.text, fontFamily: fontFamily.medium, fontSize: 13, lineHeight: 18 }}>{text}</Text>
          {children}
        </View>
      </View>
    );
  };
  const Label = ({ children }: { children: string }) => <Text style={[s.label, { color: tokens.textMuted }]}>{children}</Text>;

  return (
    <Modal visible transparent animationType="fade" onRequestClose={onClose}>
      <View style={s.overlay}>
        <View style={[s.card, step === 'review' && { maxWidth: 1040 }, { backgroundColor: tokens.bg, borderColor: tokens.border }]}>
          <ScrollView style={{ flexShrink: 1 }}>
            <Text style={{ color: tokens.text, fontFamily: fontFamily.extrabold, fontSize: 16 }}>{t('bankImport.title')}</Text>

            {accounts.length > 1 && !accountId && (
              <>
                <Label>{t('bankImport.account')}</Label>
                <View style={s.wrap}>
                  {accounts.map((a) => (
                    <Chip key={a.id} on={a.id === account} label={a.name} onPress={() => setAccount(a.id)} />
                  ))}
                </View>
              </>
            )}
            {accountId && <Text style={{ color: tokens.textMuted, fontFamily: fontFamily.medium, fontSize: 13, marginTop: 4 }}>{acc?.name}</Text>}

            {step === 'input' && (
              <>
                <View style={{ marginTop: 14 }}>
                  {createElement('input', {
                    type: 'file',
                    accept: '.csv,.tsv,.txt,text/csv,text/plain',
                    'aria-label': t('bankImport.pickFile'),
                    onChange: readFile,
                    style: { fontFamily: fontFamily.medium, fontSize: 13, color: tokens.text },
                  })}
                </View>
                <Label>{t('bankImport.pasteHint')}</Label>
                <TextInput
                  value={text}
                  onChangeText={setText}
                  multiline
                  numberOfLines={8}
                  placeholder={t('bankImport.pastePlaceholder')}
                  placeholderTextColor={tokens.textMuted}
                  style={[s.input, { color: tokens.text, borderColor: tokens.border, minHeight: 140, textAlignVertical: 'top' }]}
                />
              </>
            )}

            {step === 'map' && (
              <>
                <Text style={{ color: tokens.textMuted, fontFamily: fontFamily.medium, fontSize: 12.5, marginTop: 10, lineHeight: 18 }}>{t('bankImport.mapHint')}</Text>
                {usedSaved && <Text style={{ color: tokens.greenFg, fontFamily: fontFamily.semibold, fontSize: 12.5, marginTop: 6 }}>✓ {t('bankImport.savedLayout')}</Text>}

                <ScrollView horizontal style={{ marginTop: 10 }} showsHorizontalScrollIndicator>
                  <View style={{ flexDirection: 'row', gap: 8 }}>
                    {headers.map((h, i) => (
                      <View key={i} style={[s.colBox, { borderColor: roles[i] && roles[i] !== 'ignore' ? tokens.accent : tokens.border, backgroundColor: tokens.cardAlt }]}>
                        {createElement(
                          'select',
                          {
                            value: roles[i] ?? 'ignore',
                            'aria-label': h,
                            onChange: (e: { target: { value: string } }) => setRoles((p) => p.map((r, j) => (j === i ? (e.target.value as Role) : r))),
                            style: { width: '100%', height: 36, borderRadius: 8, border: `1px solid ${tokens.border}`, background: tokens.bg, color: tokens.text, fontFamily: fontFamily.bold, fontSize: 13, padding: '0 6px' },
                          },
                          ROLES.map((r) => createElement('option', { key: r, value: r }, t(`bankImport.role.${r}`))),
                        )}
                        <Text numberOfLines={1} style={{ color: tokens.text, fontFamily: fontFamily.bold, fontSize: 12, marginTop: 8 }}>{h}</Text>
                        {data.slice(0, 4).map((row, k) => (
                          <Text key={k} numberOfLines={1} style={{ color: tokens.textMuted, fontFamily: fontFamily.medium, fontSize: 12, marginTop: 4 }}>
                            {row[i] || ' '}
                          </Text>
                        ))}
                      </View>
                    ))}
                  </View>
                </ScrollView>

                <Pressable onPress={() => setup(!hasHeader)} style={s.toggle}>
                  <Text style={{ color: tokens.text, fontFamily: fontFamily.medium, fontSize: 13 }}>{hasHeader ? '☑' : '☐'} {t('bankImport.firstRowHeader')}</Text>
                </Pressable>

                {needsCombine(roles) && (
                  <>
                    <Label>{t('bankImport.combineLabel')}</Label>
                    <View style={s.wrap}>
                      {COMBINES.map((c) => (
                        <Chip key={c} on={combine === c} label={t(`bankImport.combine.${c}`)} onPress={() => setCombine(c)} />
                      ))}
                    </View>
                  </>
                )}
                <Label>{t('bankImport.numberFormat')}</Label>
                <View style={s.wrap}>
                  <Chip on={decimal === ','} label="1 234,56" onPress={() => setDecimal(',')} />
                  <Chip on={decimal === '.'} label="1,234.56" onPress={() => setDecimal('.')} />
                </View>
                <Label>{t('bankImport.dateOrder')}</Label>
                <View style={s.wrap}>
                  {FORMATS.map((f) => (
                    <Chip key={f.id} on={dateFmt === f.id} label={f.label} onPress={() => setDateFmt(f.id)} />
                  ))}
                </View>
                <Pressable onPress={() => setFlip(!flip)} style={s.toggle}>
                  <Text style={{ color: tokens.text, fontFamily: fontFamily.medium, fontSize: 13 }}>{flip ? '☑' : '☐'} {t('bankImport.flip')}</Text>
                </Pressable>
                <Pressable onPress={() => setRemember(!remember)} style={s.toggle}>
                  <Text style={{ color: tokens.text, fontFamily: fontFamily.medium, fontSize: 13 }}>{remember ? '☑' : '☐'} {t('bankImport.remember')}</Text>
                </Pressable>

                {dupRoles.length > 0 && (
                  <Text style={{ color: tokens.amberFg, fontFamily: fontFamily.semibold, fontSize: 12.5, marginTop: 12, lineHeight: 18 }}>
                    {t('bankImport.dupRole').replace('{roles}', dupRoles.map((r) => t(`bankImport.role.${r}`)).join(', '))}
                  </Text>
                )}
                <Label>{t('bankImport.preview')}</Label>
                {!hasCols ? (
                  <Text style={{ color: tokens.amberFg, fontFamily: fontFamily.medium, fontSize: 13 }}>{t('bankImport.needCols')}</Text>
                ) : (
                  <View style={{ gap: 6 }}>
                    {built?.rows.slice(0, 5).map((r) => (
                      <View key={r.id} style={{ flexDirection: 'row', gap: 10, alignItems: 'center' }}>
                        <Text style={{ color: tokens.textMuted, fontFamily: fontFamily.medium, fontSize: 12.5, width: 82 }}>{r.date}</Text>
                        <Text numberOfLines={1} style={{ color: tokens.text, fontFamily: fontFamily.medium, fontSize: 13, flex: 1 }}>{r.text || '—'}</Text>
                        <Text style={{ color: r.amount < 0 ? tokens.text : tokens.greenFg, fontFamily: fontFamily.bold, fontSize: 13 }}>
                          {r.amount.toLocaleString('cs-CZ')} {r.currency}
                        </Text>
                      </View>
                    ))}
                    <Text style={{ color: tokens.textMuted, fontFamily: fontFamily.medium, fontSize: 12, marginTop: 4 }}>
                      {t('bankImport.ready').replace('{n}', String(built?.rows.length ?? 0)).replace('{k}', String(built?.skipped ?? 0))}
                    </Text>
                  </View>
                )}
              </>
            )}

            {step === 'check' && (
              <View style={{ marginTop: 14, gap: 10 }}>
                <Text style={{ color: tokens.text, fontFamily: fontFamily.bold, fontSize: 14 }}>{t('bankImport.checkTitle')}</Text>
                {checking && <Text style={{ color: tokens.textMuted, fontFamily: fontFamily.medium, fontSize: 13 }}>{t('bankImport.checking')}</Text>}
                {!checking && (
                  <>
                    <Line tone="ok" text={t('bankImport.chkReady').replace('{n}', String(pick.length))} />
                    <Line tone="info" text={t('bankImport.chkSplit').replace('{o}', String(pick.filter((r) => r.amount < 0).length)).replace('{i}', String(pick.filter((r) => r.amount > 0).length))} />
                    {problems.length > 0 && (
                      <Line tone="warn" text={t('bankImport.chkProblems').replace('{n}', String(problems.length))}>
                        {problems.slice(0, 4).map((p) => (
                          <Text key={p.line} numberOfLines={1} style={{ color: tokens.textMuted, fontFamily: fontFamily.medium, fontSize: 12 }}>
                            {t('bankImport.line').replace('{n}', String(p.line))}: {p.cells.filter(Boolean).join(' · ') || '—'} ({t(`bankImport.why.${p.reason}`)})
                          </Text>
                        ))}
                        {problems.length > 4 && <Text style={{ color: tokens.textMuted, fontFamily: fontFamily.medium, fontSize: 12 }}>{t('bankImport.more').replace('{n}', String(problems.length - 4))}</Text>}
                      </Line>
                    )}
                    {untracked.length > 0 && (
                      <Line tone="warn" text={t('bankImport.chkCurrencies').replace('{c}', untracked.join(', '))}>
                        <View style={s.wrap}>
                          {untracked.map((c) => (
                            <Chip key={c} on={false} label={t('bankImport.addCurrency').replace('{c}', c)} onPress={() => addCurrencies([c])} />
                          ))}
                          {untracked.length > 1 && <Chip on={false} label={t('bankImport.addAll')} onPress={() => addCurrencies(untracked)} />}
                        </View>
                      </Line>
                    )}
                    {lost > 0 && <Line tone="bad" text={t('bankImport.chkNoRate').replace('{n}', String(lost))} />}
                    {changed.length > 0 && (
                      <Line tone="warn" text={t('bankImport.chkChanged').replace('{n}', String(changed.length))}>
                        {changed.slice(0, 3).map((r, k) => (
                          <Text key={k} numberOfLines={1} style={{ color: tokens.textMuted, fontFamily: fontFamily.medium, fontSize: 12 }}>
                            {r.text || r.id}: {r.old?.amount.toLocaleString('cs-CZ')} → {r.amount.toLocaleString('cs-CZ')} {r.currency}
                            {r.old?.date !== r.date ? ` · ${r.old?.date} → ${r.date}` : ''}
                          </Text>
                        ))}
                        <View style={s.wrap}>
                          <Chip on={changed.every((r) => r.on)} label={t('bankImport.overwrite').replace('{n}', String(changed.length))} onPress={() => setChanged(true)} />
                          <Chip on={changed.every((r) => !r.on)} label={t('bankImport.keepOld')} onPress={() => setChanged(false)} />
                        </View>
                      </Line>
                    )}
                    {locked > 0 && <Line tone="info" text={t('bankImport.chkLocked').replace('{n}', String(locked))} />}
                    {same + maybe > 0 && (
                      <Line tone="warn" text={t('bankImport.chkDup').replace('{a}', String(same)).replace('{b}', String(maybe))} />
                    )}
                    {ruled > 0 && <Line tone="info" text={t('bankImport.chkRules').replace('{n}', String(ruled)).replace('{m}', String(pick.filter((r) => r.amount < 0).length))} />}
                    {manualHits > 0 && <Line tone="info" text={t('bankImport.chkManual').replace('{n}', String(manualHits))} />}
                    {hasVs && withVs > 0 && <Line tone="info" text={t('bankImport.chkVs').replace('{n}', String(withVs))} />}
                  </>
                )}
              </View>
            )}

            {step === 'review' && (
              <View style={{ marginTop: 12 }}>
                <Text style={{ color: tokens.textMuted, fontFamily: fontFamily.medium, fontSize: 12.5, lineHeight: 18 }}>{t('bankImport.reviewHint')}</Text>
                <View style={[s.wrap, { marginTop: 8, alignItems: 'center' }]}>
                  <Chip on={!onlyFlagged} label={t('bankImport.showAll').replace('{n}', String(rows.length))} onPress={() => (setOnlyFlagged(false), setPage(0))} />
                  <Chip on={onlyFlagged} label={t('bankImport.showFlagged')} onPress={() => (setOnlyFlagged(true), setPage(0))} />
                  <View style={{ flex: 1 }} />
                  <Pressable disabled={page === 0} onPress={() => setPage(page - 1)} style={[s.chip, { backgroundColor: tokens.card, opacity: page === 0 ? 0.4 : 1 }]}>
                    <Text style={{ color: tokens.text, fontFamily: fontFamily.bold, fontSize: 13 }}>‹</Text>
                  </Pressable>
                  <Text style={{ color: tokens.textMuted, fontFamily: fontFamily.medium, fontSize: 12.5 }}>
                    {shown.length ? `${page * PAGE + 1}–${Math.min(shown.length, (page + 1) * PAGE)} / ${shown.length}` : '0'}
                  </Text>
                  <Pressable disabled={(page + 1) * PAGE >= shown.length} onPress={() => setPage(page + 1)} style={[s.chip, { backgroundColor: tokens.card, opacity: (page + 1) * PAGE >= shown.length ? 0.4 : 1 }]}>
                    <Text style={{ color: tokens.text, fontFamily: fontFamily.bold, fontSize: 13 }}>›</Text>
                  </Pressable>
                </View>
                <ScrollView horizontal style={{ marginTop: 8 }}>
                  <View style={{ minWidth: 960 }}>
                    <View style={s.tr}>
                      {['', t('bankImport.role.date'), t('bankImport.role.text'), t('bankImport.colNote'), t('bankImport.role.amount'), t('bankImport.role.currency'), t('bankImport.role.vs'), ''].map((h, k) => (
                        <Text key={k} style={[s.th, { color: tokens.textMuted }, COLS[k]]}>{h}</Text>
                      ))}
                    </View>
                    {shown.slice(page * PAGE, (page + 1) * PAGE).map(([r, i]) => (
                      <View key={i} style={[s.tr, { opacity: r.on ? 1 : 0.5 }]}>
                        <Pressable onPress={() => edit(i, { on: !r.on })} style={COLS[0]}>
                          <Text style={{ color: tokens.text, fontSize: 16 }}>{r.on ? '☑' : '☐'}</Text>
                        </Pressable>
                        <Cell value={r.date} style={COLS[1]} ok={(v) => !!parseDate(v, 'YMD') && /^\d{4}-\d{2}-\d{2}$/.test(v)} onCommit={(v) => edit(i, { date: v })} />
                        <Cell value={r.text} style={COLS[2]} onCommit={(v) => edit(i, { text: v })} />
                        <Cell value={r.details} style={COLS[3]} onCommit={(v) => edit(i, { details: v })} />
                        <Cell value={String(r.amount)} style={COLS[4]} ok={(v) => /^-?\d+([.,]\d{1,2})?$/.test(v) && Number(v.replace(',', '.')) !== 0} onCommit={(v) => edit(i, { amount: Number(v.replace(',', '.')) })} />
                        <Cell value={r.currency} style={COLS[5]} onCommit={(v) => edit(i, { currency: v.toUpperCase().trim() })} />
                        <Cell value={r.vs} style={COLS[6]} onCommit={(v) => edit(i, { vs: v.trim() })} />
                        <Text style={[{ fontFamily: fontFamily.semibold, fontSize: 11.5, color: noRate.has(i) ? tokens.coral : tokens.amberFg }, COLS[7]]}>
                          {noRate.has(i) ? t('bankImport.flagRate') : r.flag === 'same' ? t('bankImport.flagSame') : r.flag === 'maybe' ? t('bankImport.flagMaybe') : r.flag === 'changed' ? t('bankImport.flagChanged') : r.flag === 'locked' ? t('bankImport.flagLocked') : ''}
                        </Text>
                      </View>
                    ))}
                  </View>
                </ScrollView>
              </View>
            )}

            {error && <Text style={{ color: tokens.coral, fontFamily: fontFamily.medium, fontSize: 12.5, marginTop: 12 }}>{error}</Text>}
          </ScrollView>
          <View style={s.actions}>
            <Pressable
              onPress={() => (step === 'review' ? (setStep('check'), check(rows, false)) : step === 'check' ? setStep('map') : step === 'map' ? setStep('input') : onClose())}
              style={[s.btn, { backgroundColor: tokens.card }]}
            >
              <Text style={{ color: tokens.text, fontFamily: fontFamily.semibold, fontSize: 14 }}>{step === 'input' ? t('common.cancel') : t('bankImport.back')}</Text>
            </Pressable>
            {step === 'input' && (
              <Pressable onPress={next} disabled={!text.trim() || !acc} style={[s.btn, { backgroundColor: tokens.accent, opacity: text.trim() && acc ? 1 : 0.5 }]}>
                <Text style={{ color: tokens.accentText, fontFamily: fontFamily.bold, fontSize: 14 }}>{t('bankImport.next')}</Text>
              </Pressable>
            )}
            {step === 'map' && (
              <Pressable onPress={goCheck} disabled={!canCheck} style={[s.btn, { backgroundColor: tokens.accent, opacity: canCheck ? 1 : 0.5 }]}>
                <Text style={{ color: tokens.accentText, fontFamily: fontFamily.bold, fontSize: 14 }}>{t('bankImport.checkBtn').replace('{n}', String(built?.rows.length ?? 0))}</Text>
              </Pressable>
            )}
            {step === 'check' && (
              <Pressable onPress={() => (setPage(0), setStep('review'))} disabled={checking} style={[s.btn, { backgroundColor: tokens.card, opacity: checking ? 0.5 : 1 }]}>
                <Text style={{ color: tokens.text, fontFamily: fontFamily.semibold, fontSize: 14 }}>{t('bankImport.reviewBtn')}</Text>
              </Pressable>
            )}
            {(step === 'check' || step === 'review') && (
              <Pressable
                onPress={run}
                disabled={busy || checking || !pick.length}
                style={[s.btn, { backgroundColor: tokens.accent, opacity: busy || checking || !pick.length ? 0.5 : 1 }]}
              >
                <Text style={{ color: tokens.accentText, fontFamily: fontFamily.bold, fontSize: 14 }}>
                  {busy ? t('bankImport.importing') : t('bankImport.importBtn').replace('{n}', String(pick.length))}
                </Text>
              </Pressable>
            )}
          </View>
        </View>
      </View>
    </Modal>
  );
}

const COLS = [{ width: 28 }, { width: 100 }, { flex: 1, minWidth: 150 }, { width: 210 }, { width: 90 }, { width: 56 }, { width: 84 }, { width: 120 }];

/** One editable cell; keeps its own text and reports each valid edit. */
function Cell({ value, onCommit, ok, style }: { value: string; onCommit: (v: string) => void; ok?: (v: string) => boolean; style: object }) {
  const { tokens } = useTheme();
  const [v, setV] = useState(value);
  const bad = ok ? !ok(v) : false;
  return (
    <TextInput
      value={v}
      onChangeText={(x) => {
        setV(x);
        if (!ok || ok(x)) onCommit(x);
      }}
      style={[s.cell, { color: tokens.text, borderColor: bad ? tokens.coral : tokens.border }, style]}
    />
  );
}

const s = StyleSheet.create({
  tr: { flexDirection: 'row', alignItems: 'center', gap: 6, paddingVertical: 3 },
  th: { fontFamily: fontFamily.medium, fontSize: 11.5 },
  cell: { borderWidth: 1, borderRadius: 8, paddingHorizontal: 8, paddingVertical: 6, fontSize: 12.5 },
  overlay: { flex: 1, backgroundColor: 'rgba(0,0,0,0.5)', alignItems: 'center', justifyContent: 'center', padding: 20 },
  card: { width: '100%', maxWidth: 760, maxHeight: '92%', flexShrink: 1, borderRadius: 20, borderWidth: 1, padding: 20 },
  label: { fontFamily: fontFamily.medium, fontSize: 12, marginTop: 14, marginBottom: 6 },
  input: { borderWidth: 1, borderRadius: 12, paddingHorizontal: 12, paddingVertical: 10, fontSize: 13 },
  wrap: { flexDirection: 'row', flexWrap: 'wrap', gap: 6 },
  chip: { paddingHorizontal: 12, paddingVertical: 8, borderRadius: 10 },
  colBox: { width: 150, borderWidth: 1, borderRadius: 12, padding: 8 },
  toggle: { marginTop: 10, alignSelf: 'flex-start' },
  actions: { flexDirection: 'row', gap: 10, marginTop: 14 },
  btn: { flex: 1, paddingVertical: 12, paddingHorizontal: 14, borderRadius: 12, alignItems: 'center' },
});
