import { useState } from 'react';
import { Modal, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { useTheme } from '@/lib/theme-context';
import { fontFamily } from '@/lib/theme';
import { useLanguage } from '@/lib/language-context';
import { useAuth } from '@/lib/auth-context';
import { useAppData } from '@/lib/use-app-data';
import { supabase } from '@/lib/supabase';
import { budgetMonthForDate } from '@/lib/budget-month';
import { createOrMergeDebtsForSplit, splitPeopleSum, validSplitPeople, useDebtHistory, type SplitPerson } from '@/lib/split-people';
import { SplitPeopleEditor } from '@/components/SplitPeopleEditor';
import type { BankTransaction } from '@/types/database';

type Row = Pick<BankTransaction, 'id' | 'account_id' | 'booked_date' | 'amount' | 'merchant' | 'details'>;

/**
 * An incoming bank payment that has no expense yet (the person paid before it
 * was typed in, or it comes from another system): creates the expense AND the
 * debt, prefilled from the payment and fully editable, and marks that debt as
 * paid by this movement (SQL: bank_settle_new_debt). The expense amount may
 * differ from the received amount — the debt is what the payer owed.
 */
export function BankDebtExpenseModal({ row, onClose, onDone }: { row: Row | null; onClose: () => void; onDone: (message: string) => void }) {
  if (!row) return null;
  return <Body row={row} onClose={onClose} onDone={onDone} />;
}

function Body({ row, onClose, onDone }: { row: Row; onClose: () => void; onDone: (message: string) => void }) {
  const { tokens } = useTheme();
  const { t } = useLanguage();
  const { user } = useAuth();
  const { categories, monthStartDay } = useAppData();
  const history = useDebtHistory();
  const received = Math.abs(row.amount);
  const what = row.details && row.details !== row.merchant ? row.details : '';

  const [amount, setAmount] = useState(String(received));
  const [date, setDate] = useState(row.booked_date);
  const [categoryId, setCategoryId] = useState<string | null>(null);
  const [note, setNote] = useState(what);
  const [people, setPeople] = useState<SplitPerson[]>([
    { id: 'payer', name: row.merchant, amount: String(received), items: [{ id: 'payer-line', title: what, amount: String(received) }] },
  ]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const input = [s.input, { color: tokens.text, borderColor: tokens.border }];

  async function save() {
    if (!user) return;
    const n = Number(amount.replace(',', '.'));
    const valid = validSplitPeople(people);
    if (!(n > 0)) return setError(t('transactions.amountError'));
    if (!categoryId) return setError(t('bank.chooseCategory'));
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return setError(t('transactions.dateError'));
    if (valid.length === 0) return setError(t('debts.nameError'));
    if (splitPeopleSum(people) > n + 0.005) return setError(t('home.splitTooBig'));
    setBusy(true);
    setError(null);
    const { data: tx, error: txErr } = await supabase
      .from('transactions')
      .insert({
        owner_id: user.id,
        budget_month: budgetMonthForDate(date, monthStartDay),
        transaction_date: date,
        type: 'EXPENSE',
        account_id: row.account_id,
        category_id: categoryId,
        amount: n,
        note: note.trim() || null,
      })
      .select('id')
      .single();
    if (txErr || !tx) {
      setBusy(false);
      return setError(txErr?.message ?? t('common.savingError'));
    }
    // the first person is the payer; nobody is merged into an older debt here
    const res = await createOrMergeDebtsForSplit({
      ownerId: user.id,
      transactionId: tx.id,
      targetAccountId: row.account_id,
      message: note.trim() || null,
      people: valid,
      outstandingByName: new Map(),
      mergeNames: new Set(),
      currencyLabel: t('common.czk'),
    });
    if (res.links.length === 0) {
      setBusy(false);
      return setError(res.error ?? t('common.savingError'));
    }
    const { error: settleErr } = await supabase.rpc('bank_settle_new_debt', { p_id: row.id, p_debt_token: res.links[0].token });
    setBusy(false);
    if (settleErr) return setError(settleErr.message);
    onDone(t('bank.debtExpenseCreated'));
    onClose();
  }

  return (
    <Modal visible transparent animationType="fade" onRequestClose={onClose}>
      <View style={s.overlay}>
        <View style={[s.card, { backgroundColor: tokens.bg, borderColor: tokens.border }]}>
          <ScrollView>
            <Text style={{ color: tokens.text, fontFamily: fontFamily.extrabold, fontSize: 16 }}>{t('bank.debtExpenseTitle')}</Text>
            <Text style={{ color: tokens.textMuted, fontFamily: fontFamily.medium, fontSize: 12.5, marginTop: 4 }}>
              {t('bank.debtExpenseHint').replace('{amount}', String(received)).replace('{name}', row.merchant)}
            </Text>

            <Text style={[s.label, { color: tokens.textMuted }]}>{t('transactions.amountLabel')}</Text>
            <TextInput value={amount} onChangeText={setAmount} keyboardType="numeric" style={input} />
            <Text style={[s.label, { color: tokens.textMuted }]}>{t('transactions.dateLabel')}</Text>
            <TextInput value={date} onChangeText={setDate} placeholder="YYYY-MM-DD" placeholderTextColor={tokens.textMuted} style={input} />
            <Text style={[s.label, { color: tokens.textMuted }]}>{t('transactions.categoryLabel')}</Text>
            <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6 }}>
              {categories.map((c) => (
                <Pressable
                  key={c.id}
                  onPress={() => setCategoryId(c.id)}
                  style={[s.pill, { backgroundColor: categoryId === c.id ? tokens.accent : tokens.card }]}
                >
                  <Text style={{ color: categoryId === c.id ? tokens.accentText : tokens.text, fontFamily: fontFamily.semibold, fontSize: 13 }}>{c.name}</Text>
                </Pressable>
              ))}
            </View>
            <Text style={[s.label, { color: tokens.textMuted }]}>{t('transactions.noteLabel')}</Text>
            <TextInput value={note} onChangeText={setNote} placeholder={t('common.optional')} placeholderTextColor={tokens.textMuted} style={input} />

            <Text style={[s.label, { color: tokens.textMuted, marginTop: 16 }]}>{t('bank.debtExpensePeople')}</Text>
            <SplitPeopleEditor people={people} onPeople={setPeople} pastNames={history.pastNames} />

            {error && <Text style={{ color: tokens.coral, fontFamily: fontFamily.medium, fontSize: 12.5, marginTop: 12 }}>{error}</Text>}
            <View style={s.actions}>
              <Pressable onPress={onClose} style={[s.btn, { backgroundColor: tokens.card }]}>
                <Text style={{ color: tokens.text, fontFamily: fontFamily.semibold, fontSize: 14 }}>{t('common.cancel')}</Text>
              </Pressable>
              <Pressable onPress={save} disabled={busy} style={[s.btn, { backgroundColor: tokens.accent, opacity: busy ? 0.6 : 1 }]}>
                <Text style={{ color: tokens.accentText, fontFamily: fontFamily.bold, fontSize: 14 }}>{busy ? t('common.saving') : t('bank.debtExpenseSave')}</Text>
              </Pressable>
            </View>
          </ScrollView>
        </View>
      </View>
    </Modal>
  );
}

const s = StyleSheet.create({
  overlay: { flex: 1, backgroundColor: 'rgba(0,0,0,0.5)', alignItems: 'center', justifyContent: 'center', padding: 20 },
  card: { width: '100%', maxWidth: 520, maxHeight: '92%', borderRadius: 20, borderWidth: 1, padding: 20 },
  label: { fontFamily: fontFamily.medium, fontSize: 12, marginTop: 12, marginBottom: 6 },
  input: { borderWidth: 1, borderRadius: 12, paddingHorizontal: 12, paddingVertical: 10, fontSize: 14 },
  pill: { paddingHorizontal: 12, paddingVertical: 8, borderRadius: 10 },
  actions: { flexDirection: 'row', gap: 10, marginTop: 20 },
  btn: { flex: 1, paddingVertical: 12, paddingHorizontal: 14, borderRadius: 12, alignItems: 'center' },
});
