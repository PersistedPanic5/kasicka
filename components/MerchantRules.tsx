import { useEffect, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { useTheme } from '@/lib/theme-context';
import { fontFamily } from '@/lib/theme';
import { useLanguage } from '@/lib/language-context';
import { supabase } from '@/lib/supabase';

type Rule = { id: string; match_key: string; uses: number; categories: { name: string } | null };

/**
 * "Merchant rules · N": the merchants Kasička remembered from the payments you saved in the
 * Bank inbox (suggest-only). They are shared by every bank account — Fio-synced or imported
 * from a statement — so the same list is offered on both kinds of account in Settings.
 */
export function MerchantRules() {
  const { tokens } = useTheme();
  const { t } = useLanguage();
  const [rules, setRules] = useState<Rule[] | null>(null);
  const [count, setCount] = useState(0);
  const [show, setShow] = useState(false);

  useEffect(() => {
    supabase
      .from('bank_rules')
      .select('id', { count: 'exact', head: true })
      .then(({ count: n }) => setCount(n ?? 0));
  }, [show]);

  async function toggle() {
    if (!show) {
      const { data } = await supabase.from('bank_rules').select('id, match_key, uses, categories(name)').order('uses', { ascending: false });
      setRules((data ?? []) as unknown as Rule[]);
    }
    setShow(!show);
  }

  const hint = { color: tokens.textMuted, fontFamily: fontFamily.medium, fontSize: 12, lineHeight: 17 } as const;
  return (
    <>
      <Pressable onPress={toggle} style={[s.btn, { borderColor: tokens.border }]}>
        <Text style={{ color: tokens.text, fontFamily: fontFamily.bold, fontSize: 13 }}>{t('more.rulesBtn').replace('{n}', String(count))}</Text>
      </Pressable>
      {show && (
        <View style={{ gap: 6 }}>
          <Text style={hint}>{t('more.rulesHint')}</Text>
          {rules?.length === 0 && <Text style={hint}>{t('more.rulesEmpty')}</Text>}
          {rules?.map((r) => (
            <View key={r.id} style={[s.row, { borderColor: tokens.border, backgroundColor: tokens.cardAlt }]}>
              <Text style={{ color: tokens.text, fontFamily: fontFamily.semibold, fontSize: 13, flex: 1 }}>
                {r.match_key} → {r.categories?.name ?? '—'} ({r.uses}×)
              </Text>
              <Pressable
                onPress={async () => {
                  await supabase.from('bank_rules').delete().eq('id', r.id);
                  setRules((p) => (p ?? []).filter((x) => x.id !== r.id));
                  setCount((n) => Math.max(0, n - 1));
                }}
                style={s.forget}
              >
                <Text style={{ color: tokens.textMuted, fontFamily: fontFamily.bold, fontSize: 12 }}>{t('more.rulesForget')}</Text>
              </Pressable>
            </View>
          ))}
        </View>
      )}
    </>
  );
}

const s = StyleSheet.create({
  btn: { alignSelf: 'flex-start', height: 44, borderRadius: 12, borderWidth: 1, paddingHorizontal: 14, alignItems: 'center', justifyContent: 'center' },
  row: { flexDirection: 'row', alignItems: 'center', gap: 10, borderWidth: 1, borderRadius: 10, paddingLeft: 12, paddingRight: 4, minHeight: 44 },
  forget: { minWidth: 44, height: 44, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 8 },
});
