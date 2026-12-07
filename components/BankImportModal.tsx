import { createElement, useMemo, useState } from 'react';
import { Modal, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { useTheme } from '@/lib/theme-context';
import { fontFamily } from '@/lib/theme';
import { useLanguage } from '@/lib/language-context';
import { supabase } from '@/lib/supabase';
import { ensureRate, toCzk } from '@/lib/exchange-rates';
import {
  buildRows,
  detectDateFmt,
  detectDecimal,
  guessRoles,
  parseTable,
  ROLES,
  signature,
  type DateFmt,
  type Profile,
  type Role,
} from '@/lib/bank-import';
import type { Account } from '@/types/database';

const DATE_LOOKS = /\d{1,4}[.\/-]\d{1,2}[.\/-]\d{1,4}/;
const FORMATS: { id: DateFmt; label: string }[] = [
  { id: 'DMY', label: '31.12.2026' },
  { id: 'MDY', label: '12/31/2026' },
  { id: 'YMD', label: '2026-12-31' },
];

/**
 * Import a bank statement the app has never seen: paste text or pick a csv,
 * then mark what each column is (Date, Amount, Text, …). The layout is
 * remembered per account (by header text), so next month it is one click.
 * Rows go to the Bank inbox through bank_import (migration 0024).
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
  const [account, setAccount] = useState(accountId ?? accounts.find((a) => a.bank_provider !== 'FIO')?.id ?? accounts[0]?.id ?? '');
  const [text, setText] = useState('');
  const [step, setStep] = useState<'input' | 'map'>('input');
  const [hasHeader, setHasHeader] = useState(true);
  const [roles, setRoles] = useState<Role[]>([]);
  const [decimal, setDecimal] = useState<',' | '.'>(',');
  const [dateFmt, setDateFmt] = useState<DateFmt>('DMY');
  const [flip, setFlip] = useState(false);
  const [remember, setRemember] = useState(true);
  const [usedSaved, setUsedSaved] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const table = useMemo(() => parseTable(text), [text]);
  const acc = accounts.find((a) => a.id === account);
  const data = hasHeader ? table.slice(1) : table;
  const headers = (hasHeader ? table[0] : undefined) ?? (table[0] ?? []).map((_, i) => `${t('bankImport.column')} ${i + 1}`);
  const built = useMemo(() => (step === 'map' ? buildRows(data, { roles, decimal, dateFmt, flip }) : null), [step, data, roles, decimal, dateFmt, flip]);
  const hasCols = roles.includes('date') && (roles.includes('amount') || roles.includes('debit') || roles.includes('credit'));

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
      return;
    }
    const guess = header ? guessRoles(names) : table[0].map((): Role => 'ignore');
    const col = (r: Role) => rows.map((x) => x[guess.indexOf(r)] ?? '');
    setRoles(guess);
    setFlip(false);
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

  async function run() {
    if (!built || !acc) return;
    setBusy(true);
    setError(null);
    // foreign-currency rows are stored in CZK at the ČNB rate of their day (same as Record expense)
    const rates = new Map<string, Awaited<ReturnType<typeof ensureRate>>['rate']>();
    const rows = [];
    let noRate = 0;
    for (const r of built.rows) {
      if (r.currency && r.currency !== 'CZK') {
        const k = `${r.currency}|${r.date}`;
        if (!rates.has(k)) rates.set(k, (await ensureRate(r.currency, r.date)).rate);
        const rate = rates.get(k);
        const czk = rate ? toCzk(Math.abs(r.amount), rate) : NaN;
        if (!Number.isFinite(czk)) {
          noRate++;
          continue;
        }
        const was = `${Math.abs(r.amount)} ${r.currency}`;
        rows.push({ ...r, amount: r.amount < 0 ? -czk : czk, details: [r.details, was].filter(Boolean).join(' · ') });
      } else rows.push(r);
    }
    let added = 0;
    for (let i = 0; i < rows.length; i += 500) {
      const { data: n, error: err } = await supabase.rpc('bank_import', { p_account_id: acc.id, p_rows: rows.slice(i, i + 500) });
      if (err) {
        setBusy(false);
        return setError(t('bankImport.failed'));
      }
      added += Number(n ?? 0);
    }
    if (remember && hasCols) {
      const profile: Profile = { signature: signature(table, hasHeader), hasHeader, roles, decimal, dateFmt, flip };
      const others = ((acc.import_profiles ?? []) as Profile[]).filter((p) => !(p.hasHeader === hasHeader && p.signature === profile.signature));
      await supabase.from('accounts').update({ import_profiles: [...others, profile].slice(-5) }).eq('id', acc.id);
    }
    setBusy(false);
    const note = noRate ? ` ${t('bankImport.noRate').replace('{n}', String(noRate))}` : '';
    onDone(
      t('bankImport.done')
        .replace('{n}', String(added))
        .replace('{d}', String(rows.length - added))
        .replace('{s}', String(built.skipped)) + note,
    );
    onClose();
  }

  const Chip = ({ on, label, onPress }: { on: boolean; label: string; onPress: () => void }) => (
    <Pressable onPress={onPress} style={[s.chip, { backgroundColor: on ? tokens.accent : tokens.card }]}>
      <Text style={{ color: on ? tokens.accentText : tokens.text, fontFamily: fontFamily.semibold, fontSize: 13 }}>{label}</Text>
    </Pressable>
  );
  const Label = ({ children }: { children: string }) => <Text style={[s.label, { color: tokens.textMuted }]}>{children}</Text>;

  return (
    <Modal visible transparent animationType="fade" onRequestClose={onClose}>
      <View style={s.overlay}>
        <View style={[s.card, { backgroundColor: tokens.bg, borderColor: tokens.border }]}>
          <ScrollView>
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

            {error && <Text style={{ color: tokens.coral, fontFamily: fontFamily.medium, fontSize: 12.5, marginTop: 12 }}>{error}</Text>}
            <View style={s.actions}>
              <Pressable onPress={step === 'map' ? () => setStep('input') : onClose} style={[s.btn, { backgroundColor: tokens.card }]}>
                <Text style={{ color: tokens.text, fontFamily: fontFamily.semibold, fontSize: 14 }}>{step === 'map' ? t('bankImport.back') : t('common.cancel')}</Text>
              </Pressable>
              {step === 'input' ? (
                <Pressable onPress={next} disabled={!text.trim() || !acc} style={[s.btn, { backgroundColor: tokens.accent, opacity: text.trim() && acc ? 1 : 0.5 }]}>
                  <Text style={{ color: tokens.accentText, fontFamily: fontFamily.bold, fontSize: 14 }}>{t('bankImport.next')}</Text>
                </Pressable>
              ) : (
                <Pressable
                  onPress={run}
                  disabled={busy || !hasCols || !built?.rows.length}
                  style={[s.btn, { backgroundColor: tokens.accent, opacity: busy || !hasCols || !built?.rows.length ? 0.5 : 1 }]}
                >
                  <Text style={{ color: tokens.accentText, fontFamily: fontFamily.bold, fontSize: 14 }}>
                    {busy ? t('bankImport.importing') : t('bankImport.importBtn').replace('{n}', String(built?.rows.length ?? 0))}
                  </Text>
                </Pressable>
              )}
            </View>
          </ScrollView>
        </View>
      </View>
    </Modal>
  );
}

const s = StyleSheet.create({
  overlay: { flex: 1, backgroundColor: 'rgba(0,0,0,0.5)', alignItems: 'center', justifyContent: 'center', padding: 20 },
  card: { width: '100%', maxWidth: 760, maxHeight: '92%', borderRadius: 20, borderWidth: 1, padding: 20 },
  label: { fontFamily: fontFamily.medium, fontSize: 12, marginTop: 14, marginBottom: 6 },
  input: { borderWidth: 1, borderRadius: 12, paddingHorizontal: 12, paddingVertical: 10, fontSize: 13 },
  wrap: { flexDirection: 'row', flexWrap: 'wrap', gap: 6 },
  chip: { paddingHorizontal: 12, paddingVertical: 8, borderRadius: 10 },
  colBox: { width: 150, borderWidth: 1, borderRadius: 12, padding: 8 },
  toggle: { marginTop: 10, alignSelf: 'flex-start' },
  actions: { flexDirection: 'row', gap: 10, marginTop: 20 },
  btn: { flex: 1, paddingVertical: 12, paddingHorizontal: 14, borderRadius: 12, alignItems: 'center' },
});
