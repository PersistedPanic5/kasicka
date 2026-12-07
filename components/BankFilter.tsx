import { useMemo, useState } from 'react';
import { Pressable, ScrollView, Text, TextInput, View } from 'react-native';
import { useTheme } from '@/lib/theme-context';
import { fontFamily } from '@/lib/theme';
import { useLanguage } from '@/lib/language-context';
import type { BankRow } from '@/components/BankReview';

/** One filterable column: `get` returns the value a row has in it, `label` how that value reads. */
export type FilterCol = { key: string; label: string; get: (r: BankRow) => string; text?: (v: string) => string; order?: 'count' | 'desc' };
/** Per column the values that stay visible; a missing column = no filter on it. */
export type Filters = Record<string, Set<string>>;

export const matchSearch = (r: BankRow, q: string) => !q.trim() || `${r.merchant} ${r.details ?? ''}`.toLowerCase().includes(q.trim().toLowerCase());
export const passes = (r: BankRow, cols: FilterCol[], f: Filters, skip?: string) => cols.every((c) => c.key === skip || !f[c.key] || f[c.key].has(c.get(r)));

/**
 * Excel-style filter for the Bank inbox: pick a column, tick the values to keep. Every value shows
 * how many payments it has, counted with the OTHER columns' filters applied (like Excel), so the
 * numbers always match what would remain.
 */
export function BankFilter({ cols, rows, filters, onChange, search, onSearch }: { cols: FilterCol[]; rows: BankRow[]; filters: Filters; onChange: (f: Filters) => void; search: string; onSearch: (q: string) => void }) {
  const { tokens } = useTheme();
  const { t } = useLanguage();
  const [open, setOpen] = useState(false);
  const [colKey, setColKey] = useState(cols[0]?.key);
  const [find, setFind] = useState('');
  const col = cols.find((c) => c.key === colKey) ?? cols[0];
  const active = cols.filter((c) => filters[c.key]).length;

  const options = useMemo(() => {
    if (!col) return [];
    const n = new Map<string, number>();
    for (const r of rows) if (passes(r, cols, filters, col.key) && matchSearch(r, search)) n.set(col.get(r), (n.get(col.get(r)) ?? 0) + 1);
    const list = [...n.entries()].map(([v, c]) => ({ v, c, label: col.text ? col.text(v) : v }));
    return list.sort((a, b) => (col.order === 'desc' ? (a.v < b.v ? 1 : -1) : b.c - a.c || a.label.localeCompare(b.label)));
  }, [rows, cols, filters, col, search]);
  const shown = find.trim() ? options.filter((o) => o.label.toLowerCase().includes(find.trim().toLowerCase())) : options;

  if (!col) return null;
  const set = (key: string, next: Set<string> | null) => {
    const { [key]: _drop, ...rest } = filters;
    onChange(next ? { ...rest, [key]: next } : rest);
  };
  const toggle = (v: string) => {
    const next = new Set(filters[col.key] ?? options.map((o) => o.v));
    if (next.has(v)) next.delete(v);
    else next.add(v);
    set(col.key, options.every((o) => next.has(o.v)) ? null : next);
  };
  const on = (v: string) => !filters[col.key] || filters[col.key].has(v);
  const clearAll = () => {
    onChange({});
    onSearch('');
  };

  return (
    <View style={{ gap: 8 }}>
      <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
        <TextInput
          value={search}
          onChangeText={onSearch}
          placeholder={t('bank.filterSearch')}
          placeholderTextColor={tokens.textMuted}
          style={{ height: 44, minWidth: 200, flexGrow: 1, maxWidth: 360, borderWidth: 1, borderColor: tokens.border, borderRadius: 12, paddingHorizontal: 12, color: tokens.text, backgroundColor: tokens.bg, fontFamily: fontFamily.medium, fontSize: 14 }}
        />
        <Pressable onPress={() => setOpen((v) => !v)} accessibilityState={{ expanded: open }} style={{ height: 44, borderRadius: 12, borderWidth: 1, borderColor: active ? tokens.accent : tokens.border, paddingHorizontal: 14, justifyContent: 'center' }}>
          <Text style={{ color: tokens.text, fontFamily: fontFamily.bold, fontSize: 14 }}>
            {t('bank.filter')}
            {active ? ` · ${active}` : ''} {open ? '▴' : '▾'}
          </Text>
        </Pressable>
        {(active > 0 || !!search) && (
          <Pressable onPress={clearAll}>
            <Text style={{ color: tokens.textMuted, fontFamily: fontFamily.semibold, fontSize: 13, textDecorationLine: 'underline' }}>{t('bank.filterClear')}</Text>
          </Pressable>
        )}
      </View>

      {open && (
        <View style={{ borderWidth: 1, borderColor: tokens.border, borderRadius: 14, backgroundColor: tokens.cardAlt, padding: 12, gap: 10 }}>
          <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6 }}>
            {cols.map((c) => (
              <Pressable
                key={c.key}
                onPress={() => {
                  setColKey(c.key);
                  setFind('');
                }}
                style={{ height: 36, borderRadius: 10, paddingHorizontal: 12, justifyContent: 'center', backgroundColor: c.key === col.key ? tokens.accent : tokens.card }}
              >
                <Text style={{ color: c.key === col.key ? tokens.accentText : tokens.text, fontFamily: fontFamily.bold, fontSize: 13 }}>
                  {c.label}
                  {filters[c.key] ? ' •' : ''}
                </Text>
              </Pressable>
            ))}
          </View>
          <View style={{ flexDirection: 'row', gap: 14, alignItems: 'center', flexWrap: 'wrap' }}>
            {options.length > 10 && (
              <TextInput
                value={find}
                onChangeText={setFind}
                placeholder={t('bank.filterFind')}
                placeholderTextColor={tokens.textMuted}
                style={{ height: 36, minWidth: 160, borderWidth: 1, borderColor: tokens.border, borderRadius: 10, paddingHorizontal: 10, color: tokens.text, backgroundColor: tokens.bg, fontFamily: fontFamily.medium, fontSize: 13 }}
              />
            )}
            <Pressable onPress={() => set(col.key, null)}>
              <Text style={{ color: tokens.accent, fontFamily: fontFamily.semibold, fontSize: 13 }}>{t('bank.filterAll')}</Text>
            </Pressable>
            <Pressable onPress={() => set(col.key, new Set())}>
              <Text style={{ color: tokens.accent, fontFamily: fontFamily.semibold, fontSize: 13 }}>{t('bank.filterNone')}</Text>
            </Pressable>
          </View>
          <ScrollView style={{ maxHeight: 260 }} nestedScrollEnabled>
            {shown.map((o) => (
              <Pressable key={o.v} onPress={() => toggle(o.v)} accessibilityRole="checkbox" accessibilityState={{ checked: on(o.v) }} style={{ flexDirection: 'row', alignItems: 'center', gap: 10, minHeight: 34, paddingVertical: 4 }}>
                <View style={{ width: 20, height: 20, borderRadius: 5, borderWidth: 1.5, borderColor: on(o.v) ? tokens.accent : tokens.border, backgroundColor: on(o.v) ? tokens.accent : tokens.bg, alignItems: 'center', justifyContent: 'center' }}>
                  {on(o.v) && <Text style={{ color: tokens.accentText, fontSize: 12, lineHeight: 14, fontFamily: fontFamily.extrabold }}>✓</Text>}
                </View>
                <Text style={{ color: tokens.text, fontFamily: fontFamily.semibold, fontSize: 14, flexShrink: 1 }}>
                  {o.label} <Text style={{ color: tokens.textMuted, fontFamily: fontFamily.medium }}>({o.c})</Text>
                </Text>
              </Pressable>
            ))}
            {!shown.length && <Text style={{ color: tokens.textMuted, fontFamily: fontFamily.medium, fontSize: 13 }}>{t('bank.filterEmpty')}</Text>}
          </ScrollView>
        </View>
      )}
    </View>
  );
}
