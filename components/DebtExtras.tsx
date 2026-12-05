import { createElement, useCallback, useEffect, useRef, useState } from 'react';
import { Platform, Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import { useTheme } from '@/lib/theme-context';
import { fontFamily } from '@/lib/theme';
import { useLanguage } from '@/lib/language-context';
import { useAuth } from '@/lib/auth-context';
import { supabase } from '@/lib/supabase';
import { FILE_ACCEPT, insertDebtFiles, openStoredFile, uploadReceipt, type DebtFileRow, type StagedFile } from '@/lib/debt-bill';
import { emptySplitItem, itemsSum, validSplitItems, type SplitItem, type SplitPerson } from '@/lib/split-people';
import type { DebtItem, DebtOffset } from '@/types/database';

/** Per-person choice when someone already has an open debt (or several are selected). */
export type MergeKind = 'merge' | 'bill' | 'separate';

/** "Attach photo / PDF" — uploads straight to the receipts bucket, hands back what was uploaded. Web only (like every receipt upload here). */
export function AttachButton({ onFiles, label }: { onFiles: (f: StagedFile[]) => void | Promise<void>; label?: string }) {
  const { tokens } = useTheme();
  const { t } = useLanguage();
  const { user } = useAuth();
  const ref = useRef<HTMLInputElement | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (Platform.OS !== 'web') return null;

  async function pick(e: { target: { files: FileList | null; value: string } }) {
    const list = Array.from(e.target.files ?? []);
    e.target.value = '';
    if (!list.length || !user) return;
    setError(null);
    setBusy(true);
    try {
      const done: StagedFile[] = [];
      for (const f of list) done.push(await uploadReceipt(user.id, f));
      await onFiles(done);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
    setBusy(false);
  }

  return (
    <View style={{ alignSelf: 'flex-start', gap: 4 }}>
      <Pressable
        onPress={() => ref.current?.click()}
        disabled={busy}
        style={[s.small, { backgroundColor: tokens.cardAlt, opacity: busy ? 0.6 : 1 }]}
      >
        <Text style={{ color: tokens.text, fontFamily: fontFamily.bold, fontSize: 13 }}>
          {busy ? t('bill.attaching') : label ?? t('bill.attachFile')}
        </Text>
      </Pressable>
      {error && <Text style={{ color: tokens.coral, fontFamily: fontFamily.medium, fontSize: 12 }}>{error}</Text>}
      {createElement('input', { ref, type: 'file', accept: FILE_ACCEPT, multiple: true, style: { display: 'none' }, onChange: pick })}
    </View>
  );
}

/** Small list of attached files with an open / remove action each. */
export function FileChips({ files, onRemove }: { files: { name: string; path?: string }[]; onRemove?: (i: number) => void }) {
  const { tokens } = useTheme();
  const { t } = useLanguage();
  if (!files.length) return null;
  return (
    <View style={{ gap: 6 }}>
      {files.map((f, i) => (
        <View key={`${f.path ?? f.name}-${i}`} style={[s.chip, { backgroundColor: tokens.cardAlt, borderColor: tokens.border }]}>
          <Text numberOfLines={1} style={{ flex: 1, color: tokens.text, fontFamily: fontFamily.semibold, fontSize: 12.5 }}>
            {f.name}
          </Text>
          {f.path && (
            <Pressable onPress={() => openStoredFile(f.path!)} hitSlop={6}>
              <Text style={{ color: tokens.accent, fontFamily: fontFamily.bold, fontSize: 12.5 }}>{t('bill.openFile')}</Text>
            </Pressable>
          )}
          {onRemove && (
            <Pressable onPress={() => onRemove(i)} hitSlop={6}>
              <Text style={{ color: tokens.coral, fontFamily: fontFamily.bold, fontSize: 12.5 }}>{t('bill.remove')}</Text>
            </Pressable>
          )}
        </View>
      ))}
    </View>
  );
}

/** The big optional "details of the split" window (+ staged files when `files` is given). */
export function DetailsFields({
  details,
  onDetails,
  files,
  onFiles,
  hideText,
}: {
  details: string;
  onDetails: (v: string) => void;
  files?: StagedFile[];
  onFiles?: (f: StagedFile[]) => void;
  /** only the attachments (the text goes per person) */
  hideText?: boolean;
}) {
  const { tokens } = useTheme();
  const { t } = useLanguage();
  return (
    <View style={{ gap: 8 }}>
      {!hideText && (
        <>
          <Text style={{ color: tokens.textMuted, fontFamily: fontFamily.medium, fontSize: 12 }}>{t('bill.detailsLabel')}</Text>
          <TextInput
            value={details}
            onChangeText={onDetails}
            multiline
            placeholder={t('bill.detailsPlaceholder')}
            placeholderTextColor={tokens.textMuted}
            style={[s.area, { borderColor: tokens.border, backgroundColor: tokens.cardAlt, color: tokens.text }]}
          />
        </>
      )}
      {files && onFiles && (
        <>
          <FileChips files={files} onRemove={(i) => onFiles(files.filter((_, j) => j !== i))} />
          <AttachButton onFiles={(f) => onFiles([...files, ...f])} />
        </>
      )}
    </View>
  );
}

/** True when the person's amount comes from priced lines (so the amount box is read-only). */
export const hasLines = (p: SplitPerson) => validSplitItems(p.items).length > 0;

/**
 * Under each person of a split: a free-text box ("milk, bread, eggs" next to one typed
 * amount) and/or priced lines (amount = their sum). Both end up on that person's link.
 */
export function PersonExtras({ person, onChange }: { person: SplitPerson; onChange: (patch: Partial<SplitPerson>) => void }) {
  const { tokens } = useTheme();
  const { t } = useLanguage();
  const setItems = (items: SplitItem[]) =>
    onChange(validSplitItems(items).length ? { items, amount: itemsSum(items) } : { items });
  const edit = (id: string, f: Partial<SplitItem>) => setItems(person.items.map((i) => (i.id === id ? { ...i, ...f } : i)));
  const field = [s.input, { borderColor: tokens.border, backgroundColor: tokens.cardAlt, color: tokens.text }];
  return (
    <View style={{ gap: 6, marginBottom: 6 }}>
      <TextInput
        value={person.details}
        onChangeText={(details) => onChange({ details })}
        multiline
        placeholder={t('bill.personDetailsPlaceholder')}
        placeholderTextColor={tokens.textMuted}
        style={[s.areaSmall, { borderColor: tokens.border, backgroundColor: tokens.cardAlt, color: tokens.text }]}
      />
      {person.items.map((i) => (
        <View key={i.id} style={{ flexDirection: 'row', gap: 8, alignItems: 'center' }}>
          <TextInput
            value={i.title}
            onChangeText={(title) => edit(i.id, { title })}
            placeholder={t('bill.itemTitle')}
            placeholderTextColor={tokens.textMuted}
            style={[...field, { flex: 2, minWidth: 0 }]}
          />
          <TextInput
            value={i.amount}
            onChangeText={(amount) => edit(i.id, { amount })}
            keyboardType="numeric"
            placeholder={t('bill.itemPrice')}
            placeholderTextColor={tokens.textMuted}
            style={[...field, { flex: 1, minWidth: 0 }]}
          />
          <Pressable onPress={() => setItems(person.items.filter((x) => x.id !== i.id))} hitSlop={8}>
            <Text style={{ color: tokens.coral, fontFamily: fontFamily.bold, fontSize: 16 }}>×</Text>
          </Pressable>
        </View>
      ))}
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
        <Pressable onPress={() => setItems([...person.items, emptySplitItem()])} style={[s.small, { backgroundColor: tokens.cardAlt, minHeight: 36 }]}>
          <Text style={{ color: tokens.text, fontFamily: fontFamily.semibold, fontSize: 12.5 }}>{t('bill.addItem')}</Text>
        </Pressable>
        {hasLines(person) && (
          <Text style={{ color: tokens.textMuted, fontFamily: fontFamily.medium, fontSize: 12 }}>{t('bill.itemsSumHint')}</Text>
        )}
      </View>
    </View>
  );
}

/** One saved line of an existing debt: title and price edit in place, saved when the field loses focus. */
function ItemRow({ item, onSave, onDelete }: { item: DebtItem; onSave: (id: string, title: string, amount: number) => void; onDelete: (id: string) => void }) {
  const { tokens } = useTheme();
  const { t } = useLanguage();
  const [title, setTitle] = useState(item.title);
  const [amount, setAmount] = useState(String(item.amount));
  const field = [s.input, { borderColor: tokens.border, backgroundColor: tokens.cardAlt, color: tokens.text }];
  const commit = () => {
    const n = Number(amount.replace(',', '.'));
    if (!(n > 0)) return setAmount(String(item.amount));
    if (title.trim() !== item.title || n !== Number(item.amount)) onSave(item.id, title.trim(), n);
  };
  return (
    <View style={{ flexDirection: 'row', gap: 8, alignItems: 'center' }}>
      <TextInput value={title} onChangeText={setTitle} onBlur={commit} placeholder={t('bill.itemTitle')} placeholderTextColor={tokens.textMuted} style={[...field, { flex: 2, minWidth: 0 }]} />
      <TextInput value={amount} onChangeText={setAmount} onBlur={commit} keyboardType="numeric" style={[...field, { flex: 1, minWidth: 0 }]} />
      <Pressable onPress={() => onDelete(item.id)} hitSlop={8}>
        <Text style={{ color: tokens.coral, fontFamily: fontFamily.bold, fontSize: 12.5 }}>{t('common.delete')}</Text>
      </Pressable>
    </View>
  );
}

/** Merge / bill with details / keep separate. */
export function MergeChoice({ value, onChange, compact, noSeparate }: { value: MergeKind; onChange: (k: MergeKind) => void; compact?: boolean; noSeparate?: boolean }) {
  const { tokens } = useTheme();
  const { t } = useLanguage();
  const all: { k: MergeKind; label: string; hint: string }[] = [
    { k: 'merge', label: t('bill.choiceMerge'), hint: t('bill.choiceMergeHint') },
    { k: 'bill', label: t('bill.choiceBill'), hint: t('bill.choiceBillHint') },
    { k: 'separate', label: t('bill.choiceSeparate'), hint: t('bill.choiceSeparateHint') },
  ];
  const opts = all.filter((o) => !(noSeparate && o.k === 'separate'));
  return (
    <View style={{ gap: 6 }}>
      {opts.map((o) => {
        const on = value === o.k;
        return (
          <Pressable
            key={o.k}
            onPress={() => onChange(o.k)}
            accessibilityRole="radio"
            accessibilityState={{ selected: on }}
            style={[s.opt, { borderColor: on ? tokens.accent : tokens.border, backgroundColor: on ? tokens.cardAlt : 'transparent' }]}
          >
            <View style={[s.radio, { borderColor: on ? tokens.accent : tokens.border }]}>
              {on && <View style={[s.dot, { backgroundColor: tokens.accent }]} />}
            </View>
            <View style={{ flex: 1 }}>
              <Text style={{ color: tokens.text, fontFamily: fontFamily.bold, fontSize: 13 }}>{o.label}</Text>
              {!compact && <Text style={{ color: tokens.textMuted, fontFamily: fontFamily.medium, fontSize: 12, marginTop: 1 }}>{o.hint}</Text>}
            </View>
          </Pressable>
        );
      })}
    </View>
  );
}

/**
 * Reciprocated expenses + attachments of an EXISTING debt (Debts page → Edit).
 * Everything here saves immediately; `onChanged` refreshes the list because
 * adding an offset changes the debt's payable amount (migration 0020 trigger).
 */
export function DebtExtrasEditor({
  debtId,
  transactionId,
  hideReceipt,
  onChanged,
  onItems,
  noItems,
}: {
  debtId: string;
  transactionId: string | null;
  hideReceipt: boolean;
  onChanged: () => void;
  /** how many priced lines the debt has now — the amount field is read-only while there are any */
  onItems?: (n: number) => void;
  /** group debts keep their amount from the group, so no lines */
  noItems?: boolean;
}) {
  const { tokens } = useTheme();
  const { t } = useLanguage();
  const { user } = useAuth();
  const [offsets, setOffsets] = useState<DebtOffset[]>([]);
  const [files, setFiles] = useState<DebtFileRow[]>([]);
  const [items, setItems] = useState<DebtItem[]>([]);
  const [newTitle, setNewTitle] = useState('');
  const [newPrice, setNewPrice] = useState('');
  const [amount, setAmount] = useState('');
  const [note, setNote] = useState('');
  const [offsetFiles, setOffsetFiles] = useState<StagedFile[]>([]);
  const [hide, setHide] = useState(hideReceipt);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const onItemsRef = useRef(onItems);
  onItemsRef.current = onItems;

  const load = useCallback(async () => {
    const [o, f, i] = await Promise.all([
      supabase.from('debt_offsets').select('*').eq('debt_id', debtId).order('created_at'),
      supabase.from('debt_files').select('id, path, name, mime, offset_id').eq('debt_id', debtId).order('created_at'),
      supabase.from('debt_items').select('*').eq('debt_id', debtId).order('sort').order('created_at'),
    ]);
    setOffsets((o.data ?? []) as DebtOffset[]);
    setFiles((f.data ?? []) as DebtFileRow[]);
    setItems((i.data ?? []) as DebtItem[]);
    onItemsRef.current?.((i.data ?? []).length);
  }, [debtId]);

  useEffect(() => {
    load();
  }, [load]);

  async function addItem() {
    const n = Number(newPrice.replace(',', '.'));
    if (!user || !(n > 0)) return;
    setBusy(true);
    setError(null);
    const { error: err } = await supabase
      .from('debt_items')
      .insert({ owner_id: user.id, debt_id: debtId, title: newTitle.trim(), amount: n, sort: items.length });
    setBusy(false);
    if (err) return fail(err.message);
    setNewTitle('');
    setNewPrice('');
    await load();
    onChanged();
  }

  async function saveItem(id: string, title: string, amount: number) {
    setError(null);
    const { error: err } = await supabase.from('debt_items').update({ title, amount }).eq('id', id);
    if (err) return fail(err.message);
    await load();
    onChanged();
  }

  async function removeItem(id: string) {
    setError(null);
    const { error: err } = await supabase.from('debt_items').delete().eq('id', id);
    if (err) return fail(err.message);
    await load();
    onChanged();
  }

  const fail = (m: string) => setError(/cancel the whole debt/i.test(m) ? t('bill.offsetTooBig') : m);

  async function addOffset() {
    const n = Number(amount.replace(',', '.'));
    if (!user || !n || n <= 0) return;
    setBusy(true);
    setError(null);
    const { data, error: err } = await supabase
      .from('debt_offsets')
      .insert({ owner_id: user.id, debt_id: debtId, amount: n, note: note.trim() || null })
      .select('id')
      .single();
    if (err || !data) {
      setBusy(false);
      return fail(err?.message ?? '');
    }
    await insertDebtFiles(user.id, debtId, offsetFiles, data.id);
    setAmount('');
    setNote('');
    setOffsetFiles([]);
    await load();
    setBusy(false);
    onChanged();
  }

  async function removeOffset(id: string) {
    setError(null);
    const { error: err } = await supabase.from('debt_offsets').delete().eq('id', id);
    if (err) return fail(err.message);
    await load();
    onChanged();
  }

  async function removeFile(id: string) {
    await supabase.from('debt_files').delete().eq('id', id);
    load();
  }

  async function toggleHide() {
    const next = !hide;
    setHide(next);
    await supabase.from('debts').update({ hide_receipt: next }).eq('id', debtId);
  }

  const field = [s.input, { borderColor: tokens.border, backgroundColor: tokens.cardAlt, color: tokens.text }];
  const debtFiles = files.filter((f) => !f.offset_id);

  return (
    <View style={{ gap: 10 }}>
      {!noItems && (
        <>
          <Text style={{ color: tokens.text, fontFamily: fontFamily.extrabold, fontSize: 14, marginTop: 6 }}>{t('bill.itemsTitle')}</Text>
          <Text style={{ color: tokens.textMuted, fontFamily: fontFamily.medium, fontSize: 12 }}>{t('bill.itemsHint')}</Text>
          {items.map((i) => (
            <ItemRow key={`${i.id}-${i.title}-${i.amount}`} item={i} onSave={saveItem} onDelete={removeItem} />
          ))}
          <View style={{ flexDirection: 'row', gap: 8 }}>
            <TextInput value={newTitle} onChangeText={setNewTitle} placeholder={t('bill.itemTitle')} placeholderTextColor={tokens.textMuted} style={[...field, { flex: 2, minWidth: 0 }]} />
            <TextInput value={newPrice} onChangeText={setNewPrice} keyboardType="numeric" placeholder={t('bill.itemPrice')} placeholderTextColor={tokens.textMuted} style={[...field, { flex: 1, minWidth: 0 }]} />
          </View>
          <Pressable
            onPress={addItem}
            disabled={busy || !Number(newPrice.replace(',', '.'))}
            style={[s.small, { alignSelf: 'flex-start', backgroundColor: tokens.accent, opacity: busy || !Number(newPrice.replace(',', '.')) ? 0.5 : 1 }]}
          >
            <Text style={{ color: tokens.accentText, fontFamily: fontFamily.bold, fontSize: 13 }}>{t('bill.itemAdd')}</Text>
          </Pressable>
        </>
      )}
      <Text style={{ color: tokens.text, fontFamily: fontFamily.extrabold, fontSize: 14, marginTop: 10 }}>{t('bill.offsetsTitle')}</Text>
      <Text style={{ color: tokens.textMuted, fontFamily: fontFamily.medium, fontSize: 12 }}>{t('bill.offsetsHint')}</Text>
      {offsets.map((o) => (
        <View key={o.id} style={{ gap: 4 }}>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
            <Text style={{ flex: 1, color: tokens.text, fontFamily: fontFamily.semibold, fontSize: 13 }}>
              − {o.amount} {t('common.czk')}
              {o.note ? ` · ${o.note}` : ''}
            </Text>
            <Pressable onPress={() => removeOffset(o.id)} hitSlop={8}>
              <Text style={{ color: tokens.coral, fontFamily: fontFamily.bold, fontSize: 12.5 }}>{t('common.delete')}</Text>
            </Pressable>
          </View>
          <FileChips files={files.filter((f) => f.offset_id === o.id)} />
        </View>
      ))}
      <View style={{ flexDirection: 'row', gap: 8 }}>
        <TextInput
          value={amount}
          onChangeText={setAmount}
          keyboardType="numeric"
          placeholder={t('bill.offsetAmount')}
          placeholderTextColor={tokens.textMuted}
          style={[...field, { flex: 1, minWidth: 0 }]}
        />
        <TextInput
          value={note}
          onChangeText={setNote}
          placeholder={t('bill.offsetNote')}
          placeholderTextColor={tokens.textMuted}
          style={[...field, { flex: 2, minWidth: 0 }]}
        />
      </View>
      <FileChips files={offsetFiles} onRemove={(i) => setOffsetFiles(offsetFiles.filter((_, j) => j !== i))} />
      <View style={{ flexDirection: 'row', gap: 8, flexWrap: 'wrap' }}>
        <AttachButton onFiles={(f) => setOffsetFiles([...offsetFiles, ...f])} />
        <Pressable
          onPress={addOffset}
          disabled={busy || !Number(amount.replace(',', '.'))}
          style={[s.small, { backgroundColor: tokens.accent, opacity: busy || !Number(amount.replace(',', '.')) ? 0.5 : 1 }]}
        >
          <Text style={{ color: tokens.accentText, fontFamily: fontFamily.bold, fontSize: 13 }}>{t('bill.offsetAdd')}</Text>
        </Pressable>
      </View>
      {error && <Text style={{ color: tokens.coral, fontFamily: fontFamily.medium, fontSize: 12.5 }}>{error}</Text>}

      <Text style={{ color: tokens.text, fontFamily: fontFamily.extrabold, fontSize: 14, marginTop: 10 }}>{t('bill.filesTitle')}</Text>
      <FileChips
        files={debtFiles}
        onRemove={(i) => removeFile(debtFiles[i].id)}
      />
      <AttachButton
        onFiles={async (f) => {
          if (user) await insertDebtFiles(user.id, debtId, f);
          load();
        }}
      />
      {transactionId && (
        <Pressable onPress={toggleHide} accessibilityRole="checkbox" accessibilityState={{ checked: hide }} style={s.tickRow}>
          <View style={[s.box, { borderColor: hide ? tokens.accent : tokens.border, backgroundColor: hide ? tokens.accent : tokens.cardAlt }]}>
            {hide && <Text style={{ color: tokens.accentText, fontFamily: fontFamily.extrabold, fontSize: 12, lineHeight: 14 }}>✓</Text>}
          </View>
          <Text style={{ color: tokens.text, fontFamily: fontFamily.semibold, fontSize: 13, flex: 1 }}>{t('bill.hideReceipt')}</Text>
        </Pressable>
      )}
    </View>
  );
}

const s = StyleSheet.create({
  input: { height: 44, borderRadius: 12, borderWidth: 1, paddingHorizontal: 12, fontFamily: fontFamily.semibold, fontSize: 14 },
  areaSmall: { minHeight: 44, borderRadius: 12, borderWidth: 1, paddingHorizontal: 12, paddingVertical: 10, fontFamily: fontFamily.medium, fontSize: 13.5, textAlignVertical: 'top' },
  area: { minHeight: 120, borderRadius: 12, borderWidth: 1, padding: 12, fontFamily: fontFamily.medium, fontSize: 14, textAlignVertical: 'top' },
  small: { minHeight: 44, borderRadius: 10, paddingHorizontal: 12, alignItems: 'center', justifyContent: 'center' },
  chip: { flexDirection: 'row', alignItems: 'center', gap: 12, borderWidth: 1, borderRadius: 10, paddingHorizontal: 10, minHeight: 38 },
  opt: { flexDirection: 'row', alignItems: 'center', gap: 10, borderWidth: 1.5, borderRadius: 12, padding: 10 },
  radio: { width: 20, height: 20, borderRadius: 10, borderWidth: 1.5, alignItems: 'center', justifyContent: 'center' },
  dot: { width: 10, height: 10, borderRadius: 5 },
  tickRow: { flexDirection: 'row', alignItems: 'center', gap: 10, minHeight: 36, marginTop: 6 },
  box: { width: 20, height: 20, borderRadius: 6, borderWidth: 1.5, alignItems: 'center', justifyContent: 'center' },
});
