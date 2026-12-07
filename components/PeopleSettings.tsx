import { useCallback, useEffect, useMemo, useState } from 'react';
import { Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import { useRouter } from 'expo-router';
import { useTheme } from '@/lib/theme-context';
import { fontFamily } from '@/lib/theme';
import { useLanguage } from '@/lib/language-context';
import { useAuth } from '@/lib/auth-context';
import { supabase } from '@/lib/supabase';
import { identityColorFor, withAlpha } from '@/lib/identity';
import { mergeDebtMessages, mergeDebts, type MergeSource } from '@/lib/debt-merge';
import type { DebtStatus, MergedDebtSnapshot } from '@/types/database';

type D = {
  id: string;
  owed_by_name: string;
  amount: number;
  status: DebtStatus;
  message: string | null;
  transaction_id: string | null;
  target_account_id: string;
  merged_from: MergedDebtSnapshot[] | null;
  breakdown: boolean;
  group_id: string | null;
};
type Person = { key: string; name: string; variants: string[]; unpaid: D[]; settled: D[] };

const keyOf = (name: string) => name.trim().toLowerCase();
const sum = (rows: D[]) => Math.round(rows.reduce((s, d) => s + Number(d.amount), 0) * 100) / 100;

/**
 * Settings › People: everyone who ever owed you, built from the debts
 * themselves (there is no separate people table). Shows what is unsettled /
 * settled, renames a person across all their debts, and merges duplicates
 * ("Maty" / "matty") into one — optionally folding their unpaid debts into a
 * single link with the same merge the Debts page uses (lib/debt-merge.ts).
 */
export function PeopleSettings() {
  const { tokens } = useTheme();
  const { t } = useLanguage();
  const { user } = useAuth();
  const router = useRouter();
  const [debts, setDebts] = useState<D[] | null>(null);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [renaming, setRenaming] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [merging, setMerging] = useState(false);
  const [combine, setCombine] = useState(true);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);

  const load = useCallback(async () => {
    const { data } = await supabase
      .from('debts')
      .select('id, owed_by_name, amount, status, message, transaction_id, target_account_id, merged_from, breakdown, group_id')
      .neq('status', 'MERGED')
      .order('created_at', { ascending: false });
    setDebts((data ?? []) as D[]);
  }, []);
  useEffect(() => {
    load();
  }, [load]);

  const people = useMemo(() => {
    const map = new Map<string, Person>();
    for (const d of debts ?? []) {
      const k = keyOf(d.owed_by_name);
      const p = map.get(k) ?? { key: k, name: d.owed_by_name, variants: [], unpaid: [], settled: [] };
      if (!p.variants.includes(d.owed_by_name)) p.variants.push(d.owed_by_name);
      (d.status === 'SETTLED' ? p.settled : p.unpaid).push(d);
      map.set(k, p);
    }
    // who owes the most first, then alphabetical
    return [...map.values()].sort((a, b) => sum(b.unpaid) - sum(a.unpaid) || a.name.localeCompare(b.name));
  }, [debts]);

  const chosen = people.filter((p) => picked.has(p.key));
  // only plain OUTSTANDING debts can be folded into one link (same rule as the Debts page); group-bill debts stay as they are
  const foldable = chosen.flatMap((p) => p.unpaid).filter((d) => d.status === 'OUTSTANDING' && !d.group_id);
  const toggle = (k: string) =>
    setPicked((s) => {
      const n = new Set(s);
      if (n.has(k)) n.delete(k);
      else n.add(k);
      return n;
    });

  async function rename(p: Person) {
    const next = name.trim();
    if (!next) return;
    setBusy(true);
    const { error } = await supabase.from('debts').update({ owed_by_name: next }).in('owed_by_name', p.variants);
    setBusy(false);
    setMsg(error ? t('people.failed') : null);
    setRenaming(null);
    load();
  }

  async function merge() {
    const target = name.trim();
    if (!target || !user) return;
    setBusy(true);
    const variants = chosen.flatMap((p) => p.variants);
    const { error } = await supabase.from('debts').update({ owed_by_name: target }).in('owed_by_name', variants);
    let problem = error ? t('people.failed') : null;
    if (!error && combine && foldable.length >= 2) {
      const err = await mergeDebts({
        ownerId: user.id,
        rows: foldable.map((d): MergeSource => ({ id: d.id, owed_by_name: target, amount: Number(d.amount), message: d.message, transaction_id: d.transaction_id, target_account_id: d.target_account_id, merged_from: d.merged_from })),
        kind: foldable.some((d) => d.breakdown) ? 'bill' : 'merge',
        name: target,
        amount: sum(foldable),
        message: mergeDebtMessages(foldable.map((d) => ({ message: d.message, amount: Number(d.amount) })), t('common.czk')),
      });
      if (err) problem = `${t('people.failedCombine')} ${err}`;
    }
    setBusy(false);
    setMsg(problem ?? t('people.merged').replace('{name}', target));
    setMerging(false);
    setPicked(new Set());
    load();
  }

  const money = (rows: D[]) => (rows.length ? `${rows.length}× · ${sum(rows)} ${t('common.czk')}` : '—');
  const btn = [s.btn, { backgroundColor: tokens.cardAlt }];
  const label = { color: tokens.text, fontFamily: fontFamily.semibold, fontSize: 12 } as const;
  const input = [s.input, { color: tokens.text, borderColor: tokens.border }];

  if (debts === null) return <Text style={{ color: tokens.textMuted, fontFamily: fontFamily.medium, fontSize: 13 }}>{t('common.loading')}</Text>;
  if (people.length === 0) return <Text style={{ color: tokens.textMuted, fontFamily: fontFamily.medium, fontSize: 13 }}>{t('people.empty')}</Text>;

  return (
    <View style={{ gap: 8 }}>
      {msg && <Text style={{ color: tokens.textMuted, fontFamily: fontFamily.medium, fontSize: 12.5 }}>{msg}</Text>}

      {chosen.length >= 2 && !merging && (
        <Pressable
          onPress={() => {
            setName(chosen[0].name);
            setCombine(true);
            setMerging(true);
          }}
          style={[s.btn, { backgroundColor: tokens.accent, alignSelf: 'flex-start', paddingVertical: 10 }]}
        >
          <Text style={{ color: tokens.accentText, fontFamily: fontFamily.bold, fontSize: 13 }}>{t('people.mergeN').replace('{n}', String(chosen.length))}</Text>
        </Pressable>
      )}
      {chosen.length === 1 && !merging && <Text style={{ color: tokens.textMuted, fontFamily: fontFamily.medium, fontSize: 12 }}>{t('people.pickMore')}</Text>}

      {merging && (
        <View style={[s.card, { backgroundColor: tokens.card, borderColor: tokens.accent }]}>
          <Text style={{ color: tokens.text, fontFamily: fontFamily.extrabold, fontSize: 14 }}>{t('people.mergeTitle').replace('{names}', chosen.map((p) => p.name).join(' + '))}</Text>
          <Text style={[s.small, { color: tokens.textMuted }]}>{t('people.mergeName')}</Text>
          <TextInput value={name} onChangeText={setName} style={input} />
          {foldable.length >= 2 && (
            <Pressable onPress={() => setCombine(!combine)}>
              <Text style={{ color: tokens.text, fontFamily: fontFamily.medium, fontSize: 13 }}>
                {combine ? '☑' : '☐'} {t('people.combine').replace('{n}', String(foldable.length))}
              </Text>
            </Pressable>
          )}
          <Text style={[s.small, { color: tokens.textMuted }]}>{t('people.mergeHint')}</Text>
          <View style={{ flexDirection: 'row', gap: 8 }}>
            <Pressable onPress={() => setMerging(false)} style={btn}>
              <Text style={label}>{t('common.cancel')}</Text>
            </Pressable>
            <Pressable onPress={merge} disabled={busy || !name.trim()} style={[s.btn, { backgroundColor: tokens.accent, opacity: busy || !name.trim() ? 0.5 : 1 }]}>
              <Text style={{ color: tokens.accentText, fontFamily: fontFamily.bold, fontSize: 12 }}>{t('people.merge')}</Text>
            </Pressable>
          </View>
        </View>
      )}

      {people.map((p) => {
        const color = identityColorFor(p.name, tokens);
        const on = picked.has(p.key);
        return (
          <View key={p.key} style={[s.card, { backgroundColor: tokens.card, borderColor: on ? tokens.accent : tokens.border }]}>
            <View style={s.top}>
              <Pressable onPress={() => toggle(p.key)} accessibilityRole="checkbox" accessibilityState={{ checked: on }} accessibilityLabel={p.name} style={[s.check, { borderColor: on ? tokens.accent : tokens.border, backgroundColor: on ? tokens.accent : 'transparent' }]}>
                {on && <Text style={{ color: tokens.accentText, fontSize: 12, fontFamily: fontFamily.bold }}>✓</Text>}
              </Pressable>
              <View style={[s.avatar, { backgroundColor: withAlpha(color, 0.16) }]}>
                <Text style={{ color, fontFamily: fontFamily.extrabold, fontSize: 14 }}>{p.name.charAt(0).toUpperCase()}</Text>
              </View>
              <View style={{ flex: 1, minWidth: 0 }}>
                <Text style={{ color: tokens.text, fontFamily: fontFamily.bold, fontSize: 15 }}>{p.name}</Text>
                <Text style={{ color: tokens.textMuted, fontFamily: fontFamily.medium, fontSize: 12.5, marginTop: 2 }}>
                  {t('people.unsettled')}: {money(p.unpaid)}
                </Text>
                <Text style={{ color: tokens.textMuted, fontFamily: fontFamily.medium, fontSize: 12.5 }}>
                  {t('people.settled')}: {money(p.settled)}
                </Text>
                {p.variants.length > 1 && (
                  <Text style={{ color: tokens.amberFg, fontFamily: fontFamily.medium, fontSize: 11.5, marginTop: 2 }}>
                    {t('people.variants').replace('{names}', p.variants.join(', '))}
                  </Text>
                )}
              </View>
            </View>
            {renaming === p.key ? (
              <View style={{ gap: 8, marginTop: 10 }}>
                <TextInput value={name} onChangeText={setName} style={input} autoFocus />
                <View style={{ flexDirection: 'row', gap: 8 }}>
                  <Pressable onPress={() => setRenaming(null)} style={btn}>
                    <Text style={label}>{t('common.cancel')}</Text>
                  </Pressable>
                  <Pressable onPress={() => rename(p)} disabled={busy || !name.trim()} style={[s.btn, { backgroundColor: tokens.accent, opacity: busy || !name.trim() ? 0.5 : 1 }]}>
                    <Text style={{ color: tokens.accentText, fontFamily: fontFamily.bold, fontSize: 12 }}>{t('common.save')}</Text>
                  </Pressable>
                </View>
              </View>
            ) : (
              <View style={{ flexDirection: 'row', gap: 8, marginTop: 10 }}>
                <Pressable
                  onPress={() => {
                    setRenaming(p.key);
                    setName(p.name);
                  }}
                  style={btn}
                >
                  <Text style={label}>{t('people.rename')}</Text>
                </Pressable>
                <Pressable onPress={() => router.push({ pathname: '/(app)/debts', params: { person: p.name } })} style={btn}>
                  <Text style={label}>{t('people.showDebts')}</Text>
                </Pressable>
              </View>
            )}
          </View>
        );
      })}
    </View>
  );
}

const s = StyleSheet.create({
  card: { borderWidth: 1, borderRadius: 14, padding: 12, gap: 8 },
  top: { flexDirection: 'row', alignItems: 'flex-start', gap: 10 },
  check: { width: 22, height: 22, borderRadius: 6, borderWidth: 1.5, alignItems: 'center', justifyContent: 'center', marginTop: 8 },
  avatar: { width: 36, height: 36, borderRadius: 18, alignItems: 'center', justifyContent: 'center' },
  btn: { paddingHorizontal: 12, paddingVertical: 8, borderRadius: 10 },
  input: { borderWidth: 1, borderRadius: 10, paddingHorizontal: 12, paddingVertical: 9, fontSize: 14 },
  small: { fontFamily: fontFamily.medium, fontSize: 12 },
});
