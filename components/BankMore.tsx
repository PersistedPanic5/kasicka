import { createElement, useEffect, useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import { useTheme } from '@/lib/theme-context';
import { fontFamily } from '@/lib/theme';
import { useLanguage } from '@/lib/language-context';

export type SignMode = 'income' | 'expense' | 'flip';

/**
 * Bulk tools for the rows ticked in the Bank inbox: put them in a category, turn them into
 * income / expense (fixes the sign of old imports), delete them. Flip +/− is a temporary tool
 * (see claude/bank-file-import-plan-v1.md) — remove the button when it is no longer needed.
 */
export function BankMore({ count, categories, busy, onCategory, onSign, onDelete, onTransfer }: { count: number; categories: { id: string; name: string }[]; busy: boolean; onCategory: (id: string) => void; onSign: (m: SignMode) => void; onDelete: () => void; onTransfer?: () => void }) {
  const { tokens } = useTheme();
  const { t } = useLanguage();
  const [sure, setSure] = useState(false);
  useEffect(() => {
    if (!sure) return;
    const h = setTimeout(() => setSure(false), 4000);
    return () => clearTimeout(h);
  }, [sure]);
  useEffect(() => setSure(false), [count]);
  const off = !count || busy;
  const btn = (label: string, onPress: () => void, danger = false) => (
    <Pressable onPress={onPress} disabled={off} style={{ height: 40, borderRadius: 10, borderWidth: 1, borderColor: danger ? tokens.amberFg : tokens.border, paddingHorizontal: 12, justifyContent: 'center', opacity: off ? 0.45 : 1 }}>
      <Text style={{ color: danger ? tokens.amberFg : tokens.text, fontFamily: fontFamily.bold, fontSize: 13 }}>{label}</Text>
    </Pressable>
  );
  return (
    <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8, alignItems: 'center', width: '100%' }}>
      {createElement(
        'select',
        {
          value: '',
          disabled: off,
          'aria-label': t('bank.setCategory'),
          // deno-lint-ignore no-explicit-any
          onChange: (e: any) => e.target.value && onCategory(e.target.value),
          style: { height: 40, borderRadius: 10, border: `1px solid ${tokens.border}`, background: tokens.bg, color: tokens.text, fontFamily: fontFamily.semibold, fontSize: 13, padding: '0 8px', opacity: off ? 0.45 : 1 },
        },
        createElement('option', { key: 'x', value: '' }, t('bank.setCategory')),
        ...categories.map((c) => createElement('option', { key: c.id, value: c.id }, c.name)),
      )}
      {onTransfer && btn(t('bank.markOwnTransfer'), onTransfer)}
      {btn(t('bank.markIncome'), () => onSign('income'))}
      {btn(t('bank.markExpense'), () => onSign('expense'))}
      {btn(t('bank.flipSign'), () => onSign('flip'))}
      {btn(sure ? t('bank.deleteConfirm').replace('{n}', String(count)) : t('bank.deleteSel').replace('{n}', String(count)), () => (sure ? (setSure(false), onDelete()) : setSure(true)), true)}
    </View>
  );
}
