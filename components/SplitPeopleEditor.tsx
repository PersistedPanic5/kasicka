import { useState, type ReactNode } from 'react';
import { Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import { useTheme } from '@/lib/theme-context';
import { fontFamily } from '@/lib/theme';
import { useLanguage } from '@/lib/language-context';
import { addEvenShare, emptySplitPerson, splitItemsTotal, type SplitPerson } from '@/lib/split-people';
import { NameAutocompleteInput } from '@/components/NameAutocompleteInput';
import { PersonExtras } from '@/components/DebtExtras';

const money = (n: number) => String(Math.round(n * 100) / 100);

/**
 * The people list of a split — shared by Record expense, the expense editor
 * and the bank inbox. Every person's amount is only the SUM of their priced
 * lines (no typed amount). The optional "split evenly" amount adds one line
 * per person; when lines already exist it asks whether the number is the new
 * total (split what is left) or an extra on top.
 */
export function SplitPeopleEditor({
  people,
  onPeople,
  pastNames,
  personFooter,
}: {
  people: SplitPerson[];
  onPeople: (next: SplitPerson[]) => void;
  pastNames: string[];
  /** extra content under one person (the bank inbox shows its merge choice here) */
  personFooter?: (p: SplitPerson) => ReactNode;
}) {
  const { tokens } = useTheme();
  const { t } = useLanguage();
  const [helper, setHelper] = useState('');
  const [asking, setAsking] = useState(false);
  const sum = splitItemsTotal(people);
  const amount = Number(helper.replace(',', '.')) || 0;
  const n = people.length;
  const field = [styles.input, { color: tokens.text, borderColor: tokens.border }];
  const fill = (text: string, v: Record<string, string>) => Object.entries(v).reduce((acc, [k, x]) => acc.replace(`{${k}}`, x), text);

  function apply(extra: number) {
    onPeople(addEvenShare(people, extra, t('home.evenShareTitle')));
    setHelper('');
    setAsking(false);
  }
  function splitEvenly() {
    if (!(amount > 0)) return;
    if (sum > 0) setAsking(true);
    else apply(amount);
  }
  const rest = Math.round((amount - sum) * 100) / 100;

  return (
    // zIndex: react-native-web Views are stacking contexts, so without it the name suggestions would sit under whatever follows this editor
    <View style={{ gap: 8, zIndex: 10 }}>
      <View style={styles.helperRow}>
        <TextInput
          value={helper}
          onChangeText={(v) => {
            setHelper(v);
            setAsking(false);
          }}
          keyboardType="numeric"
          placeholder={t('home.evenAmountPlaceholder')}
          placeholderTextColor={tokens.textMuted}
          style={[...field, { flex: 1 }]}
        />
        <Pressable
          onPress={splitEvenly}
          disabled={!(amount > 0)}
          style={[styles.btn, { backgroundColor: tokens.cardAlt, opacity: amount > 0 ? 1 : 0.5 }]}
        >
          <Text style={{ color: tokens.text, fontFamily: fontFamily.semibold, fontSize: 12.5 }}>{t('home.splitEvenlyBtn')}</Text>
        </Pressable>
      </View>

      {asking && (
        <View style={[styles.ask, { borderColor: tokens.accentBorder, backgroundColor: tokens.cardAlt }]}>
          <Text style={{ color: tokens.text, fontFamily: fontFamily.semibold, fontSize: 12.5 }}>
            {fill(t('home.splitAskTitle'), { sum: money(sum), amount: money(amount) })}
          </Text>
          {rest > 0 && (
            <Pressable onPress={() => apply(rest)} style={[styles.btn, { backgroundColor: tokens.card }]}>
              <Text style={{ color: tokens.text, fontFamily: fontFamily.semibold, fontSize: 12.5 }}>
                {fill(t('home.splitAskTotal'), { rest: money(rest), each: money(rest / n) })}
              </Text>
            </Pressable>
          )}
          <Pressable onPress={() => apply(amount)} style={[styles.btn, { backgroundColor: tokens.card }]}>
            <Text style={{ color: tokens.text, fontFamily: fontFamily.semibold, fontSize: 12.5 }}>
              {fill(t('home.splitAskExtra'), { each: money(amount / n), total: money(sum + amount) })}
            </Text>
          </Pressable>
          <Pressable onPress={() => setAsking(false)} hitSlop={6}>
            <Text style={{ color: tokens.textMuted, fontFamily: fontFamily.semibold, fontSize: 12 }}>{t('home.splitAskCancel')}</Text>
          </Pressable>
        </View>
      )}
      <Text style={{ color: tokens.textMuted, fontFamily: fontFamily.medium, fontSize: 11.5 }}>{t('home.evenAmountHint')}</Text>

      {people.map((p, idx) => {
        const personSum = Number(p.amount) || 0;
        return (
          // earlier people stack above later ones so the name suggestions are never hidden behind the next row
          <View key={p.id} style={{ zIndex: people.length - idx, position: 'relative' }}>
            <View style={[styles.row, { zIndex: 2 }]}>
              <NameAutocompleteInput
                value={p.name}
                onChangeText={(name) => onPeople(people.map((x) => (x.id === p.id ? { ...x, name } : x)))}
                pastNames={pastNames}
                placeholder={t('home.whoOwesPlaceholder')}
                containerStyle={{ flex: 2 }}
                inputStyle={field}
              />
              <View style={[styles.sum, { borderColor: tokens.border, backgroundColor: tokens.cardAlt }]} accessibilityLabel={t('home.sumBoxPlaceholder')}>
                <Text numberOfLines={1} style={{ color: personSum > 0 ? tokens.text : tokens.textMuted, fontFamily: fontFamily.bold, fontSize: 14 }}>
                  {money(personSum)} {t('common.czk')}
                </Text>
              </View>
              {people.length > 1 && (
                <Pressable onPress={() => onPeople(people.filter((x) => x.id !== p.id))} hitSlop={8}>
                  <Text style={{ color: tokens.coral, fontFamily: fontFamily.bold, fontSize: 16 }}>×</Text>
                </Pressable>
              )}
            </View>
            <PersonExtras person={p} onChange={(patch) => onPeople(people.map((x) => (x.id === p.id ? { ...x, ...patch } : x)))} />
            {personFooter?.(p)}
          </View>
        );
      })}

      <View style={styles.helperRow}>
        <Pressable onPress={() => onPeople([...people, emptySplitPerson()])} style={[styles.btn, { backgroundColor: tokens.cardAlt }]}>
          <Text style={{ color: tokens.text, fontFamily: fontFamily.semibold, fontSize: 12.5 }}>{t('home.addPersonBtn')}</Text>
        </Pressable>
        <Text style={{ color: tokens.textMuted, fontFamily: fontFamily.semibold, fontSize: 12.5 }}>
          {t('home.splitSumLabel')}: {money(sum)} {t('common.czk')}
        </Text>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  input: { borderWidth: 1, borderRadius: 12, paddingHorizontal: 12, paddingVertical: 10, fontSize: 14, minWidth: 0 },
  helperRow: { flexDirection: 'row', alignItems: 'center', gap: 8, justifyContent: 'space-between', flexWrap: 'wrap' },
  row: { flexDirection: 'row', alignItems: 'center', gap: 8, marginBottom: 6 },
  btn: { paddingHorizontal: 14, paddingVertical: 9, borderRadius: 12, minHeight: 40, justifyContent: 'center' },
  sum: { flex: 1, borderWidth: 1, borderRadius: 12, paddingHorizontal: 12, paddingVertical: 10, minHeight: 42, justifyContent: 'center', alignItems: 'flex-end' },
  ask: { borderWidth: 1, borderRadius: 12, padding: 10, gap: 8 },
});
