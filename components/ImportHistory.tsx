import { useCallback, useEffect, useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import { useTheme } from '@/lib/theme-context';
import { fontFamily } from '@/lib/theme';
import { useLanguage } from '@/lib/language-context';
import { supabase } from '@/lib/supabase';
import type { Account } from '@/types/database';

interface Batch {
  id: string;
  account_id: string;
  created_at: string;
  row_count: number;
  waiting: number;
}

/**
 * "Recent imports": statement imports of the last 7 days (migration 0026) with an
 * Undo button. Undo removes the rows still waiting in the inbox and re-opens debts
 * the import settled; rows you already saved stay. Two taps, no native dialog.
 */
export function ImportHistory({ accounts, version, onUndone }: { accounts: Account[]; version: number; onUndone: (message: string) => void }) {
  const { tokens } = useTheme();
  const { t } = useLanguage();
  const [batches, setBatches] = useState<Batch[]>([]);
  const [asking, setAsking] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    const { data, error } = await supabase
      .from('bank_import_batches')
      .select('id, account_id, created_at, row_count')
      .is('undone_at', null)
      .gt('created_at', new Date(Date.now() - 7 * 86400000).toISOString())
      .order('created_at', { ascending: false })
      .limit(5);
    if (error || !data) return setBatches([]); // migration 0026 not run yet: hide the panel
    const waiting = await Promise.all(
      data.map((b) => supabase.from('bank_transactions').select('id', { count: 'exact', head: true }).eq('import_batch_id', b.id).eq('status', 'NEW')),
    );
    setBatches(data.map((b, i) => ({ ...b, waiting: waiting[i].count ?? 0 })));
  }, []);
  useEffect(() => {
    load();
  }, [load, version]);

  async function undo(b: Batch) {
    setBusy(true);
    const { data, error } = await supabase.rpc('bank_import_undo', { p_batch: b.id });
    setBusy(false);
    setAsking(null);
    if (error) return onUndone(t('bankImport.undoFailed'));
    const r = data as { removed: number; kept: number; debts: number };
    onUndone(t('bankImport.undone').replace('{n}', String(r.removed)).replace('{k}', String(r.kept)).replace('{d}', String(r.debts)));
    load();
  }

  if (!batches.length) return null;
  const when = (iso: string) => new Date(iso).toLocaleString(undefined, { day: 'numeric', month: 'numeric', hour: '2-digit', minute: '2-digit' });
  return (
    <View style={{ backgroundColor: tokens.card, borderRadius: 14, padding: 12, gap: 8 }}>
      <Text style={{ color: tokens.textMuted, fontFamily: fontFamily.bold, fontSize: 12.5 }}>{t('bankImport.recent')}</Text>
      {batches.map((b) => (
        <View key={b.id} style={{ flexDirection: 'row', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
          <Text style={{ color: tokens.text, fontFamily: fontFamily.medium, fontSize: 13, flex: 1, minWidth: 200 }}>
            {when(b.created_at)} · {accounts.find((a) => a.id === b.account_id)?.name ?? ''} · {t('bankImport.recentRows').replace('{n}', String(b.row_count)).replace('{w}', String(b.waiting))}
          </Text>
          {asking === b.id ? (
            <View style={{ flexDirection: 'row', gap: 8 }}>
              <Pressable disabled={busy} onPress={() => undo(b)} style={{ backgroundColor: tokens.coral, borderRadius: 10, paddingHorizontal: 12, paddingVertical: 8, opacity: busy ? 0.5 : 1 }}>
                <Text style={{ color: '#fff', fontFamily: fontFamily.bold, fontSize: 13 }}>{t('bankImport.undoConfirm').replace('{w}', String(b.waiting))}</Text>
              </Pressable>
              <Pressable onPress={() => setAsking(null)} style={{ backgroundColor: tokens.bg, borderRadius: 10, paddingHorizontal: 12, paddingVertical: 8 }}>
                <Text style={{ color: tokens.text, fontFamily: fontFamily.semibold, fontSize: 13 }}>{t('common.cancel')}</Text>
              </Pressable>
            </View>
          ) : (
            <Pressable onPress={() => setAsking(b.id)} style={{ backgroundColor: tokens.bg, borderRadius: 10, paddingHorizontal: 12, paddingVertical: 8 }}>
              <Text style={{ color: tokens.text, fontFamily: fontFamily.semibold, fontSize: 13 }}>{t('bankImport.undo')}</Text>
            </Pressable>
          )}
        </View>
      ))}
      <Text style={{ color: tokens.textMuted, fontFamily: fontFamily.medium, fontSize: 12, lineHeight: 17 }}>{t('bankImport.undoHint')}</Text>
    </View>
  );
}
