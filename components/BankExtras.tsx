import { createElement, useRef, useState } from 'react';
import { Image, Platform, Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import { useTheme } from '@/lib/theme-context';
import { fontFamily } from '@/lib/theme';
import { useLanguage } from '@/lib/language-context';
import { useAuth } from '@/lib/auth-context';
import { supabase } from '@/lib/supabase';
import { SplitPeopleEditor } from '@/components/SplitPeopleEditor';
import { ShareModePicker } from '@/components/ShareModePicker';
import { FilesField, MergeChoice, PersonExtras, hasLines, type MergeKind } from '@/components/DebtExtras';
import { FILE_ACCEPT, isPdf, uploadReceipt, type StagedFile } from '@/lib/debt-bill';
import { createGroupDebts, groupProblem, type ShareMode } from '@/lib/debt-groups';
import {
  createOrMergeDebtsForSplit,
  emptySplitPerson,
  splitEvenly,
  splitPeopleSum,
  validSplitPeople,
  type DebtHistory,
  type SplitPerson,
} from '@/lib/split-people';

/**
 * Note, receipt photo and "split part of this with someone" for a bank
 * payment — the same three things the normal Record-expense form has
 * (components/ExpenseEntryForm.tsx), so a payment coming from the bank can
 * be recorded just as fully. Held in the caller's state (one `Extras` per
 * inbox row) and applied right after `bank_post` creates the transaction.
 */
export type Extras = {
  note: string;
  photoPath: string | null;
  photoUrl: string | null;
  splitOn: boolean;
  total: string;
  message: string;
  people: SplitPerson[];
  /** per person (trimmed, lower-case name) with an open debt: merge / bill with details / keep separate. Default: merge, or bill when theirs already is one. */
  kinds: Record<string, MergeKind>;
  /** attachments, put on every debt of the split */
  files: StagedFile[];
  shareMode: ShareMode;
};

export const emptyExtras = (): Extras => ({
  note: '',
  photoPath: null,
  photoUrl: null,
  splitOn: false,
  total: '',
  message: '',
  people: [emptySplitPerson()],
  kinds: {},
  files: [],
  shareMode: 'INDIVIDUAL',
});

export const hasExtras = (e?: Extras) => !!e && !!(e.note.trim() || e.photoPath || (e.splitOn && validSplitPeople(e.people).length));

/** Returns an i18n key when the split can't be saved as typed, else null. Check BEFORE bank_post. */
export function splitProblem(e: Extras | undefined, amount: number): string | null {
  if (!e?.splitOn || !validSplitPeople(e.people).length) return null;
  const total = splitPeopleSum(e.people); // the sum of the priced lines
  if (total <= 0) return null;
  if (total > amount) return 'home.splitTooBig';
  return groupProblem(e.shareMode, validSplitPeople(e.people));
}

/** After bank_post: attach the photo and create / merge the debts. Never throws. */
export async function applyExtras(p: {
  ownerId: string;
  transactionId: string;
  accountId: string;
  eventId: string | null;
  extras: Extras | undefined;
  history: DebtHistory;
  currencyLabel: string;
}): Promise<{ debts: number; error: string | null }> {
  const e = p.extras;
  if (!e) return { debts: 0, error: null };
  let error: string | null = null;
  if (e.photoPath) {
    const { error: err } = await supabase.from('transactions').update({ receipt_photo_url: e.photoPath }).eq('id', p.transactionId);
    if (err) error = err.message;
  }
  const people = validSplitPeople(e.people);
  const total = splitPeopleSum(e.people);
  if (e.splitOn && people.length && total > 0 && e.shareMode !== 'INDIVIDUAL') {
    const g = await createGroupDebts({
      ownerId: p.ownerId,
      transactionId: p.transactionId,
      eventId: p.eventId,
      targetAccountId: p.accountId,
      message: e.message.trim() || null,
      mode: e.shareMode as 'ONE_QR' | 'PER_PERSON',
      people,
      files: e.files,
    });
    return { debts: g.count, error: g.error ?? error };
  }
  if (e.splitOn && people.length && total > 0) {
    const kindOf = (n: string): MergeKind | null => {
      const open = p.history.outstandingByName.get(n);
      return open ? e.kinds[n] ?? (open.breakdown ? 'bill' : 'merge') : null;
    };
    const names = people.map((x) => x.name.trim().toLowerCase());
    const mergeNames = new Set(names.filter((n) => kindOf(n) === 'merge'));
    const billNames = new Set(names.filter((n) => kindOf(n) === 'bill'));
    const res = await createOrMergeDebtsForSplit({
      ownerId: p.ownerId,
      transactionId: p.transactionId,
      eventId: p.eventId,
      targetAccountId: p.accountId,
      message: e.message.trim() || null,
      people,
      outstandingByName: p.history.outstandingByName,
      mergeNames,
      billNames,
      files: e.files,
      currencyLabel: p.currencyLabel,
    });
    if (res.error) error = res.error;
    return { debts: res.links.length, error };
  }
  return { debts: 0, error };
}

export function NoteField({ value, onChange }: { value: Extras; onChange: (e: Extras) => void }) {
  const { tokens } = useTheme();
  const { t } = useLanguage();
  return (
    <TextInput
      value={value.note}
      onChangeText={(note) => onChange({ ...value, note })}
      placeholder={t('bank.notePlaceholder')}
      placeholderTextColor={tokens.textMuted}
      style={[s.input, { borderColor: tokens.border, backgroundColor: tokens.cardAlt, color: tokens.text }]}
    />
  );
}

export function PhotoField({ value, onChange }: { value: Extras; onChange: (e: Extras) => void }) {
  const { tokens } = useTheme();
  const { t } = useLanguage();
  const { user } = useAuth();
  const ref = useRef<HTMLInputElement | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (Platform.OS !== 'web') {
    return <Text style={[s.hint, { color: tokens.textMuted }]}>{t('home.photoWebOnly')}</Text>;
  }

  async function pick(e: { target: { files: FileList | null } }) {
    const file = e.target.files?.[0];
    if (!file || !user) return;
    setError(null);
    setBusy(true);
    try {
      const up = await uploadReceipt(user.id, file);
      onChange({ ...value, photoPath: up.path, photoUrl: isPdf(file.type) || isPdf(file.name) ? 'pdf' : URL.createObjectURL(file) });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
    setBusy(false);
  }

  return (
    <View style={{ gap: 8 }}>
      {value.photoUrl ? (
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>
          {value.photoUrl === 'pdf' ? (
            <View style={[s.preview, { backgroundColor: tokens.cardAlt, alignItems: 'center', justifyContent: 'center' }]}>
              <Text style={{ color: tokens.text, fontFamily: fontFamily.extrabold, fontSize: 13 }}>PDF</Text>
            </View>
          ) : (
            <Image source={{ uri: value.photoUrl }} style={s.preview} />
          )}
          <Pressable onPress={() => onChange({ ...value, photoPath: null, photoUrl: null })} style={s.small}>
            <Text style={{ color: tokens.coral, fontFamily: fontFamily.bold, fontSize: 13 }}>{t('common.delete')}</Text>
          </Pressable>
        </View>
      ) : (
        <Pressable
          onPress={() => ref.current?.click()}
          disabled={busy}
          style={[s.btn, { borderColor: tokens.border, backgroundColor: tokens.cardAlt, opacity: busy ? 0.6 : 1 }]}
        >
          <Text style={{ color: tokens.text, fontFamily: fontFamily.bold, fontSize: 14 }}>{busy ? t('common.saving') : t('home.addPhoto')}</Text>
        </Pressable>
      )}
      {error && <Text style={{ color: tokens.coral, fontFamily: fontFamily.medium, fontSize: 12.5 }}>{error}</Text>}
      {createElement('input', { ref, type: 'file', accept: FILE_ACCEPT, style: { display: 'none' }, onChange: pick })}
    </View>
  );
}

export function SplitFields({
  value,
  onChange,
  amount,
  history,
}: {
  value: Extras;
  onChange: (e: Extras) => void;
  /** the payment's CZK amount — pre-fills the split total */
  amount: number;
  history: DebtHistory;
}) {
  const { tokens } = useTheme();
  const { t } = useLanguage();

  if (!value.splitOn) {
    return (
      <Pressable
        onPress={() => onChange({ ...value, splitOn: true })}
        style={[s.btn, { borderColor: tokens.border, backgroundColor: tokens.cardAlt }]}
      >
        <Text style={{ color: tokens.text, fontFamily: fontFamily.bold, fontSize: 14 }}>{t('home.splitToggleOn')}</Text>
      </Pressable>
    );
  }

  const patchPerson = (id: string, patch: Partial<SplitPerson>) =>
    onChange({ ...value, people: value.people.map((p) => (p.id === id ? { ...p, ...patch } : p)) });
  const setPerson = (id: string, field: 'name' | 'amount', v: string) => patchPerson(id, { [field]: v });
  const field = [s.input, { borderColor: tokens.border, backgroundColor: tokens.cardAlt, color: tokens.text }];

  return (
    <View style={[s.panel, { backgroundColor: tokens.card, borderColor: tokens.border }]}>
      <TextInput
        value={value.message}
        onChangeText={(message) => onChange({ ...value, message })}
        placeholder={t('home.messagePlaceholder')}
        placeholderTextColor={tokens.textMuted}
        style={field}
      />
      <FilesField files={value.files} onFiles={(files) => onChange({ ...value, files })} />
      <SplitPeopleEditor
        people={value.people}
        onPeople={(people) => onChange({ ...value, people })}
        pastNames={history.pastNames}
        personFooter={(p) => {
          const key = p.name.trim().toLowerCase();
          const open = history.outstandingByName.get(key);
          if (!open || value.shareMode !== 'INDIVIDUAL') return null;
          return (
            <View style={{ gap: 6 }}>
              <Text style={[s.hint, { color: tokens.textMuted }]}>
                {t('bank.mergeInto').replace('{name}', open.owed_by_name).replace('{amount}', String(open.amount))}
              </Text>
              <MergeChoice
                compact
                value={value.kinds[key] ?? (open.breakdown ? 'bill' : 'merge')}
                onChange={(k) => onChange({ ...value, kinds: { ...value.kinds, [key]: k } })}
              />
            </View>
          );
        }}
      />
      <Pressable onPress={() => onChange({ ...value, splitOn: false })} style={[s.small, { alignSelf: 'flex-start' }]}>
        <Text style={{ color: tokens.textMuted, fontFamily: fontFamily.bold, fontSize: 13 }}>{t('home.splitToggleOff')}</Text>
      </Pressable>
      <ShareModePicker value={value.shareMode} onChange={(shareMode) => onChange({ ...value, shareMode })} />
      <Text style={[s.hint, { color: tokens.textMuted }]}>{t('home.splitHint')}</Text>
    </View>
  );
}

/** Everything at once — the desktop row's detail panel. */
export function ExtrasAll({ value, onChange, amount, expense, history }: { value: Extras; onChange: (e: Extras) => void; amount: number; expense: boolean; history: DebtHistory }) {
  return (
    <View style={{ gap: 10 }}>
      <NoteField value={value} onChange={onChange} />
      {expense && <SplitFields value={value} onChange={onChange} amount={amount} history={history} />}
      <PhotoField value={value} onChange={onChange} />
    </View>
  );
}

const s = StyleSheet.create({
  input: { height: 46, borderRadius: 12, borderWidth: 1, paddingHorizontal: 14, fontFamily: fontFamily.semibold, fontSize: 14 },
  btn: { alignSelf: 'flex-start', minHeight: 44, borderRadius: 12, borderWidth: 1, paddingHorizontal: 16, alignItems: 'center', justifyContent: 'center' },
  small: { minHeight: 44, borderRadius: 10, paddingHorizontal: 12, alignItems: 'center', justifyContent: 'center' },
  x: { width: 36, height: 44, alignItems: 'center', justifyContent: 'center' },
  panel: { borderWidth: 1, borderRadius: 16, padding: 12, gap: 10 },
  hint: { fontFamily: fontFamily.medium, fontSize: 12, lineHeight: 17 },
  preview: { width: 72, height: 72, borderRadius: 12 },
  tickRow: { flexDirection: 'row', alignItems: 'center', gap: 10, minHeight: 36 },
  box: { width: 20, height: 20, borderRadius: 6, borderWidth: 1.5, alignItems: 'center', justifyContent: 'center' },
});
