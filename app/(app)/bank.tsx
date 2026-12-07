import { createElement, useCallback, useEffect, useRef, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, useWindowDimensions, View } from 'react-native';
import Svg, { Path } from 'react-native-svg';
import { useTheme } from '@/lib/theme-context';
import { fontFamily } from '@/lib/theme';
import { supabase } from '@/lib/supabase';
import { useAuth } from '@/lib/auth-context';
import { useAppData } from '@/lib/use-app-data';
import { useLanguage } from '@/lib/language-context';
import { BankDebtExpenseModal } from '@/components/BankDebtExpenseModal';
import { BankImportModal } from '@/components/BankImportModal';
import { ImportHistory } from '@/components/ImportHistory';
import { BankFilter, matchSearch, passes, type FilterCol, type Filters } from '@/components/BankFilter';
import { BankMore, type SignMode } from '@/components/BankMore';
import { BANK_COLUMNS, dayLabel, formatKc, isPlain, syncBank, useBankPending } from '@/lib/bank';
import { categoryColor } from '@/lib/identity';
import { MatchSheet, ReviewCard, type BankRow } from '@/components/BankReview';
import { applyExtras, emptyExtras, ExtrasAll, hasExtras, splitProblem, type Extras } from '@/components/BankExtras';
import { useDebtHistory } from '@/lib/split-people';

type Entry = { transaction_date: string; note: string | null; amount: number; category: string | null };
const SAVED = ['POSTED', 'LINKED', 'TRANSFER', 'IGNORED', 'DEBT'];
/** an error whose text is already fit to show the user */
class Friendly extends Error {}

/**
 * The Bank inbox (claude/fio-everyday-mode-v1.md, Design: "Kasička Bank
 * Inbox Screens"). Movements the check-fio-payments function copied from
 * Fio wait here until Pavel confirms each one — nothing is auto-posted.
 *  - phone: list of cards; tap one to review it full-screen, one at a time
 *  - desktop: table with inline category/event pickers and bulk save
 * Own transfers and cash withdrawals are just marked (no transaction is
 * created), so they never touch a budget.
 */
export default function Bank() {
  const { tokens } = useTheme();
  const { t, language } = useLanguage();
  const { user } = useAuth();
  const { width } = useWindowDimensions();
  const wide = width >= 900;
  const { categories, accounts, activeEvents } = useAppData();
  const pending = useBankPending();
  const history = useDebtHistory();

  const [tab, setTab] = useState<'review' | 'saved'>('review');
  const [items, setItems] = useState<BankRow[]>([]);
  const [counts, setCounts] = useState({ review: 0, saved: 0 });
  const [entries, setEntries] = useState<Record<string, Entry>>({});
  const [loading, setLoading] = useState(true);

  // per-row choices on the desktop table
  const [cat, setCat] = useState<Record<string, string | null>>({});
  const [ev, setEv] = useState<Record<string, string | null>>({});
  const [extras, setExtras] = useState<Record<string, Extras>>({});
  const [openRow, setOpenRow] = useState<Set<string>>(new Set());
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [dismissedMatch, setDismissedMatch] = useState<Set<string>>(new Set());
  const [matchRow, setMatchRow] = useState<BankRow | null>(null);

  // phone review flow
  const [queue, setQueue] = useState<string[] | null>(null);
  const [pos, setPos] = useState(0);

  const [syncing, setSyncing] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [debtRow, setDebtRow] = useState<BankRow | null>(null); // incoming payment → expense with debt
  const [importing, setImporting] = useState(false);
  const [importsVersion, setImportsVersion] = useState(0);
  const [busy, setBusy] = useState(false);
  const [filters, setFilters] = useState<Filters>({});
  const [search, setSearch] = useState('');
  const [only, setOnly] = useState(false); // show only payments a remembered merchant filled in
  const [more, setMore] = useState(false);
  const autoSel = useRef<Set<string>>(new Set()); // rows already pre-selected once

  // autosave: a category/event choice is saved ~2 s after the last click on that row. A saved row
  // stays in place (marked "Saved", with Undo) until the page is left, so the list doesn't jump.
  const [auto, setAuto] = useState<Record<string, 'soon' | 'saving'>>({});
  const [saved, setSaved] = useState<Record<string, { row: BankRow; at: number }>>({});
  const savedRef = useRef(saved);
  savedRef.current = saved;
  const timers = useRef<Record<string, ReturnType<typeof setTimeout>>>({});
  const live = useRef<{ items: BankRow[]; cat: typeof cat; ev: typeof ev; extras: typeof extras; openRow: Set<string>; dismissed: Set<string> } | null>(null);

  const accountName = useCallback((id: string | null) => accounts.find((a) => a.id === id)?.name ?? '', [accounts]);
  const inboxAccounts = accounts.filter((a) => a.entry_mode === 'BANK_INBOX');
  const lastChecked = inboxAccounts.map((a) => a.fio_last_success_at).filter(Boolean).sort().pop();

  const load = useCallback(async () => {
    if (!user) return;
    const statuses = tab === 'review' ? ['NEW'] : SAVED;
    const [list, nNew, nSaved] = await Promise.all([
      supabase
        .from('bank_transactions')
        .select(BANK_COLUMNS)
        .in('status', statuses)
        .order('booked_date', { ascending: false })
        .order('created_at', { ascending: false })
        .limit(tab === 'review' ? 1000 : 300),
      supabase.from('bank_transactions').select('id', { count: 'exact', head: true }).eq('status', 'NEW'),
      supabase.from('bank_transactions').select('id', { count: 'exact', head: true }).in('status', SAVED),
    ]);
    const rows = (list.data ?? []) as unknown as BankRow[];
    const shown = rows.slice();
    if (tab === 'review') {
      // rows autosaved this visit stay where they were, marked as saved
      for (const k of Object.values(savedRef.current).sort((a, b) => a.at - b.at)) shown.splice(Math.min(k.at, shown.length), 0, k.row);
    }
    setItems(shown);
    setCounts({ review: nNew.count ?? 0, saved: nSaved.count ?? 0 });

    const ids = rows.map((r) => r.match_transaction_id).filter((x): x is string => !!x);
    if (ids.length) {
      const { data } = await supabase.from('transactions').select('id, transaction_date, note, amount, categories(name)').in('id', ids);
      const map: Record<string, Entry> = {};
      for (const row of (data ?? []) as unknown as (Entry & { id: string; categories: { name: string } | null })[]) {
        map[row.id] = { transaction_date: row.transaction_date, note: row.note, amount: Number(row.amount), category: row.categories?.name ?? null };
      }
      setEntries(map);
    }
    if (tab === 'review') {
      setCat((prev) => {
        const next = { ...prev };
        // a merchant learned after this row arrived now fills it in too
        for (const r of rows) if (next[r.id] == null && r.suggested_category_id) next[r.id] = r.suggested_category_id;
        return next;
      });
    }
    setSelected((prev) => {
      const here = new Set(rows.map((r) => r.id));
      const next = new Set([...prev].filter((id) => here.has(id)));
      if (tab === 'review') {
        // every payment a remembered merchant fills in gets ticked — once, so unticking sticks
        for (const r of rows) {
          if (autoSel.current.has(r.id) || !(r.amount < 0 && r.kind === 'EXPENSE' && r.suggested_category_id && !r.match_transaction_id)) continue;
          autoSel.current.add(r.id);
          next.add(r.id);
        }
      }
      return next;
    });
    setLoading(false);
  }, [user, tab]);

  useEffect(() => {
    setLoading(true);
    load();
  }, [load]);

  const sync = useCallback(
    async (manual: boolean) => {
      setSyncing(true);
      const r = await syncBank();
      setSyncing(false);
      if (r.error) setMsg(t('bank.syncProblem').replace('{error}', r.error));
      else if (r.added) setMsg(t('bank.syncAdded').replace('{n}', String(r.added)));
      else if (manual) setMsg(r.throttled ? t('bank.syncThrottled') : t('bank.syncNothing'));
      else setMsg(null);
      if (r.added || manual) {
        load();
        pending.refresh();
      }
    },
    [load, pending, t],
  );

  // check the bank once when the screen opens (same idea as the Debts page)
  useEffect(() => {
    if (user && inboxAccounts.length) sync(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user, inboxAccounts.length > 0]);

  const refreshAll = () => {
    load();
    pending.refresh();
  };

  // ── actions (all go through the bank_* SQL functions) ───────────────────
  const post = async (r: BankRow, categoryId: string | null, eventId: string | null, x?: Extras) => {
    const bad = r.amount < 0 ? splitProblem(x, Math.abs(r.amount)) : null;
    if (bad) throw new Friendly(t(bad));
    const { data, error } = await supabase.rpc('bank_post', { p_id: r.id, p_category_id: categoryId, p_event_id: eventId, p_note: x?.note.trim() || null });
    if (error) throw error;
    const txId = data as string;
    if (hasExtras(x) && user) {
      const res = await applyExtras({ ownerId: user.id, transactionId: txId, accountId: r.account_id, eventId, extras: x, history, currencyLabel: t('common.czk') });
      if (res.error) setMsg(`${t('bank.splitPartial')} ${res.error}`);
      else if (res.debts) setMsg(t('bank.splitCreated').replace('{n}', String(res.debts)));
    }
    return txId;
  };
  const decide = async (r: BankRow, status: 'IGNORED' | 'TRANSFER' | 'NEW', to: string | null = null) => {
    const { error } = await supabase.rpc('bank_decide', { p_id: r.id, p_status: status, p_to_account: to });
    if (error) throw error;
  };
  const link = async (r: BankRow) => {
    if (!r.match_transaction_id) return;
    const { error } = await supabase.rpc('bank_link', { p_id: r.id, p_transaction_id: r.match_transaction_id });
    if (error) throw error;
  };
  async function guarded(fn: () => Promise<void>) {
    setBusy(true);
    setMsg(null);
    try {
      await fn();
    } catch (e) {
      setMsg(e instanceof Friendly ? e.message : t('bank.saveFailed'));
    }
    setBusy(false);
    refreshAll();
  }

  // ── autosave ────────────────────────────────────────────────────────────
  live.current = { items, cat, ev, extras, openRow, dismissed: dismissedMatch };
  const dropAuto = (id: string) => {
    clearTimeout(timers.current[id]);
    delete timers.current[id];
    setAuto((p) => {
      if (!(id in p)) return p;
      const n = { ...p };
      delete n[id];
      return n;
    });
  };
  async function autoSave(id: string) {
    const L = live.current;
    delete timers.current[id];
    const r = L?.items.find((x) => x.id === id);
    const c = L?.cat[id];
    if (!L || !r || !c || (r.match_transaction_id && !L.dismissed.has(id)) || L.openRow.has(id) || hasExtras(L.extras[id])) return dropAuto(id);
    setAuto((p) => ({ ...p, [id]: 'saving' }));
    try {
      await post(r, c, L.ev[id] ?? null);
      savedRef.current = { ...savedRef.current, [id]: { row: r, at: L.items.indexOf(r) } };
      setSaved(savedRef.current);
      setSelected((p) => {
        const n = new Set(p);
        n.delete(id);
        return n;
      });
      pending.refresh();
      load();
    } catch (e) {
      setMsg(e instanceof Friendly ? e.message : t('bank.saveFailed'));
    }
    dropAuto(id);
  }
  /** a choice was made on this row: (re)start its 2-second timer */
  const touch = (id: string) => {
    clearTimeout(timers.current[id]);
    setAuto((p) => ({ ...p, [id]: 'soon' }));
    timers.current[id] = setTimeout(() => autoSave(id), 2000);
  };
  /** save whatever is still waiting on a timer (leaving the page / switching tab) */
  const flushAuto = () => Promise.all(Object.keys(timers.current).map((id) => (clearTimeout(timers.current[id]), autoSave(id))));
  useEffect(() => () => void flushAuto(), []); // eslint-disable-line react-hooks/exhaustive-deps
  const switchTab = async (k: 'review' | 'saved') => {
    await flushAuto();
    savedRef.current = {};
    setSaved({});
    autoSel.current = new Set();
    setMsg(null);
    setSelected(new Set());
    setFilters({});
    setSearch('');
    setOnly(false);
    setMore(false);
    setTab(k);
  };
  const undo = (r: BankRow) =>
    guarded(async () => {
      const { error } = await supabase.rpc('bank_unpost', { p_id: r.id });
      if (error) throw error.message.includes('has debts') ? new Friendly(t('bank.unpostDebts')) : error;
      savedRef.current = Object.fromEntries(Object.entries(savedRef.current).filter(([k]) => k !== r.id));
      setSaved(savedRef.current);
    });

  const review = tab === 'review';

  // ── filter, selection, bulk ─────────────────────────────────────────────
  const open = items.filter((r) => !saved[r.id]);
  const isRemembered = (r: BankRow) => r.kind === 'EXPENSE' && r.amount < 0 && !!r.suggested_category_id;
  const monthText = (v: string) => new Date(`${v}-15T12:00:00`).toLocaleDateString(language === 'cs' ? 'cs-CZ' : 'en-GB', { month: 'long', year: 'numeric' });
  const kindText = (v: string) => ({ EXPENSE: t('bank.typeExpense'), INCOME: t('bank.typeIncome'), TRANSFER: t('bank.typeTransfer'), CASH: t('bank.typeCash') }[v as 'EXPENSE'] ?? v);
  const cols: FilterCol[] = [
    { key: 'm', label: t('bank.fcPayment'), get: (r) => r.merchant },
    tab === 'review'
      ? { key: 'c', label: t('bank.fcCategory'), get: (r) => cat[r.id] ?? '', text: (v) => (v ? categories.find((c) => c.id === v)?.name ?? v : t('bank.noCategory')) }
      : { key: 's', label: t('bank.fcStatus'), get: (r) => r.status, text: (v) => statusText({ status: v, to_account_id: null } as BankRow, t, accountName) },
    ...(tab === 'review' ? [{ key: 'k', label: t('bank.fcType'), get: (r: BankRow) => r.kind, text: kindText }] : []),
    { key: 'mo', label: t('bank.fcMonth'), get: (r) => r.booked_date.slice(0, 7), text: monthText, order: 'desc' },
    ...(accounts.length > 1 ? [{ key: 'a', label: t('bank.fcAccount'), get: (r: BankRow) => r.account_id, text: (v: string) => accountName(v) || v }] : []),
  ];
  const visible = open.filter((r) => passes(r, cols, filters) && matchSearch(r, search) && (!only || isRemembered(r)));
  const shownIds = new Set(visible.map((r) => r.id));
  const tableRows = items.filter((r) => shownIds.has(r.id) || saved[r.id]);
  const remembered = review ? open.filter(isRemembered) : [];
  const rememberedReady = remembered.filter((r) => !r.match_transaction_id || dismissedMatch.has(r.id));
  const sel = visible.filter((r) => selected.has(r.id));
  const showBar = (review && wide && open.length > 0) || (!review && sel.length > 0);
  const selRows = sel.filter(isPlain);
  const selNeed = selRows.filter((r) => r.amount < 0 && !cat[r.id]).length;
  const toggle = (id: string) =>
    setSelected((p) => {
      const n = new Set(p);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });
  const unselect = (list: BankRow[]) =>
    setSelected((p) => {
      const n = new Set(p);
      for (const r of list) n.delete(r.id);
      return n;
    });

  const saveRows = (list: BankRow[]) =>
    guarded(async () => {
      for (const r of list) dropAuto(r.id);
      let n = 0;
      for (const r of list) {
        if (r.amount > 0 || cat[r.id]) await post(r, cat[r.id] ?? null, ev[r.id] ?? null, extras[r.id]);
        if (++n % 5 === 0 && list.length > 10) setMsg(t('bank.savingProgress').replace('{done}', String(n)).replace('{total}', String(list.length)));
      }
      unselect(list);
    });
  const saveSelected = () => saveRows(selRows);
  const ignoreSelected = () =>
    guarded(async () => {
      for (const r of sel) {
        dropAuto(r.id);
        await decide(r, 'IGNORED');
      }
      unselect(sel);
    });

  // more actions on the ticked rows
  const summary = (res: { done: number; skipped: number }) =>
    [t('bank.bulkDone').replace('{n}', String(res.done)), res.skipped ? t('bank.bulkSkipped').replace('{n}', String(res.skipped)) : ''].filter(Boolean).join(' ');
  const bulkCategory = (id: string) =>
    guarded(async () => {
      if (review) {
        const ids = selRows.map((r) => r.id);
        ids.forEach(dropAuto);
        setCat((p) => ({ ...p, ...Object.fromEntries(ids.map((x) => [x, id])) }));
        setMsg(t('bank.bulkCategory').replace('{n}', String(ids.length)));
        return;
      }
      const txIds = sel.filter((r) => r.status === 'POSTED' && r.transaction_id).map((r) => r.transaction_id as string);
      for (let i = 0; i < txIds.length; i += 100) {
        const { error } = await supabase.from('transactions').update({ category_id: id }).in('id', txIds.slice(i, i + 100));
        if (error) throw error;
      }
      setMsg(t('bank.bulkCategory').replace('{n}', String(txIds.length)));
    });
  const bulkSign = (mode: SignMode) =>
    guarded(async () => {
      const ids = sel.map((r) => r.id);
      const { data, error } = await supabase.rpc('bank_set_sign', { p_ids: ids, p_mode: mode });
      if (error) throw error;
      // a payment that became income must not keep the expense category it was filled in with
      const next = (a: number) => (mode === 'income' ? Math.abs(a) : mode === 'expense' ? -Math.abs(a) : -a);
      const toIncome = sel.filter((r) => isPlain(r) && next(r.amount) > 0).map((r) => r.id);
      if (toIncome.length) setCat((p) => ({ ...p, ...Object.fromEntries(toIncome.map((x) => [x, null])) }));
      setMsg(summary(data as { done: number; skipped: number }));
    });
  const bulkDelete = () =>
    guarded(async () => {
      const { data, error } = await supabase.rpc('bank_delete', { p_ids: sel.map((r) => r.id) });
      if (error) throw error;
      unselect(sel);
      setMsg(summary(data as { done: number; skipped: number }));
    });
  const bulkTransfer = () =>
    guarded(async () => {
      let n = 0;
      for (const r of sel) {
        if (r.status !== 'NEW') continue;
        dropAuto(r.id);
        await decide(r, 'TRANSFER', r.suggested_account_id);
        n++;
      }
      unselect(sel);
      setMsg(t('bank.ownTransferDone').replace('{n}', String(n)));
    });

  // ── phone ───────────────────────────────────────────────────────────────
  const suggested = open.filter((r) => r.kind === 'EXPENSE' && r.amount < 0 && r.suggested_category_id && !r.match_transaction_id);
  const saveSuggested = () =>
    guarded(async () => {
      for (const r of suggested) await post(r, r.suggested_category_id, null);
    });

  const queued = queue ? queue.map((id) => items.find((r) => r.id === id)).filter((r): r is BankRow => !!r) : [];
  const current = queue ? queued[Math.min(pos, queued.length - 1)] : null;
  function leave(id: string) {
    setQueue((q) => {
      const rest = (q ?? []).filter((x) => x !== id);
      return rest.length ? rest : null;
    });
  }
  function startReview(id: string) {
    const ids = open.filter(isPlain).map((r) => r.id);
    setQueue(ids);
    setPos(Math.max(0, ids.indexOf(id)));
  }

  const when = (iso: string) => new Date(iso).toLocaleTimeString(language === 'cs' ? 'cs-CZ' : 'en-GB', { hour: '2-digit', minute: '2-digit' });

  // ───────────────────────────────────────────────────────────────────────
  if (queue && current) {
    const dismissed = dismissedMatch.has(current.id);
    const entry = current.match_transaction_id ? entries[current.match_transaction_id] ?? null : null;
    return (
      <>
        <ReviewCard
          key={current.id}
          row={current}
          index={Math.min(pos, queued.length - 1)}
          total={queued.length}
          categories={categories}
          events={activeEvents}
          history={history}
          onBack={() => {
            setQueue(null);
            refreshAll();
          }}
          onSave={async (c, e, x) => {
            await post(current, c, e, x);
            leave(current.id);
            refreshAll();
          }}
          onOwnTransfer={() => guarded(async () => {
            await decide(current, 'TRANSFER', current.suggested_account_id);
            leave(current.id);
          })}
          onIgnore={() => guarded(async () => {
            await decide(current, 'IGNORED');
            leave(current.id);
          })}
          onSkip={() => (pos + 1 >= queued.length ? setQueue(null) : setPos(pos + 1))}
        />
        {current.match_transaction_id && !dismissed && (
          <MatchSheet
            row={current}
            entry={entry}
            busy={busy}
            onYes={() => guarded(async () => {
              await link(current);
              leave(current.id);
            })}
            onNo={() => setDismissedMatch((p) => new Set(p).add(current.id))}
          />
        )}
      </>
    );
  }

  return (
    <View style={{ flex: 1 }}>
      <ScrollView contentContainerStyle={{ gap: 16, paddingBottom: 24 }} showsVerticalScrollIndicator={false}>
        {/* header */}
        <View style={s.headRow}>
          <View style={{ gap: 4, flexShrink: 1 }}>
            <Text style={{ color: tokens.text, fontFamily: fontFamily.extrabold, fontSize: wide ? 30 : 22, letterSpacing: -0.5 }}>{t('bank.title')}</Text>
            <Text style={{ color: tokens.textMuted, fontFamily: fontFamily.medium, fontSize: 14 }}>
              {inboxAccounts.map((a) => a.name).join(', ')}
              {inboxAccounts.length ? ' · ' : ''}
              {lastChecked ? t('bank.lastChecked').replace('{when}', when(lastChecked)) : t('bank.neverChecked')}
            </Text>
          </View>
          <View style={{ flexDirection: 'row', gap: 8 }}>
            <Pressable onPress={() => setImporting(true)} style={[s.syncBtn, { borderColor: tokens.border }]}>
              <Text style={{ color: tokens.text, fontFamily: fontFamily.bold, fontSize: 14 }}>{t('bankImport.open')}</Text>
            </Pressable>
            {inboxAccounts.length > 0 && (
            <Pressable onPress={() => sync(true)} disabled={syncing} style={[s.syncBtn, { borderColor: tokens.border, opacity: syncing ? 0.6 : 1 }]}>
              <Svg width={18} height={18} viewBox="0 0 24 24" fill="none" stroke={tokens.text} strokeWidth={2} strokeLinecap="round" strokeLinejoin="round">
                <Path d="M20 11a8 8 0 00-14-4.5L4 9M4 4v5h5M4 13a8 8 0 0014 4.5L20 15M20 20v-5h-5" />
              </Svg>
              {wide && <Text style={{ color: tokens.text, fontFamily: fontFamily.bold, fontSize: 14 }}>{syncing ? t('bank.syncing') : t('bank.syncNow')}</Text>}
            </Pressable>
  
            )}
          </View>        </View>

        <View style={[s.seg, { backgroundColor: tokens.card }]}>
          {(['review', 'saved'] as const).map((k) => (
            <Pressable key={k} onPress={() => switchTab(k)} style={[s.segBtn, { backgroundColor: tab === k ? tokens.accent : 'transparent' }]}>
              <Text style={{ color: tab === k ? tokens.accentText : tokens.textMuted, fontFamily: tab === k ? fontFamily.extrabold : fontFamily.bold, fontSize: 14 }}>
                {k === 'review' ? t('bank.tabReview') : t('bank.tabSaved')} · {k === 'review' ? counts.review : counts.saved}
              </Text>
            </Pressable>
          ))}
        </View>
        {msg && !showBar && <Text style={{ color: tokens.textMuted, fontFamily: fontFamily.medium, fontSize: 13 }}>{msg}</Text>}
        <ImportHistory accounts={accounts} version={importsVersion} onUndone={(m) => { setMsg(m); refreshAll(); }} />

        {open.length > 0 && <BankFilter cols={cols} rows={open} filters={filters} onChange={setFilters} search={search} onSearch={setSearch} />}
        {review && remembered.length > 0 && (
          <View style={[s.banner, { backgroundColor: tokens.greenBg, borderColor: tokens.accentBorder }]}>
            <View style={{ flex: 1, minWidth: 220, gap: 2 }}>
              <Text style={{ color: tokens.greenFg, fontFamily: fontFamily.extrabold, fontSize: 14 }}>{t('bank.remembered').replace('{n}', String(remembered.length))}</Text>
              {remembered.length > rememberedReady.length && (
                <Text style={{ color: tokens.greenFg, fontFamily: fontFamily.medium, fontSize: 13 }}>{t('bank.rememberedAsk').replace('{m}', String(remembered.length - rememberedReady.length))}</Text>
              )}
            </View>
            <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
              <Pressable onPress={() => setOnly((v) => !v)} style={[s.ghostBig, { borderColor: tokens.accentBorder, backgroundColor: only ? tokens.cardAlt : 'transparent' }]}>
                <Text style={{ color: tokens.accent, fontFamily: fontFamily.bold, fontSize: 14 }}>{only ? t('bank.showAll') : t('bank.showRemembered')}</Text>
              </Pressable>
              <Pressable onPress={() => saveRows(rememberedReady)} disabled={busy || !rememberedReady.length} style={[s.solid, { backgroundColor: tokens.accent, opacity: busy || !rememberedReady.length ? 0.45 : 1 }]}>
                <Text style={{ color: tokens.accentText, fontFamily: fontFamily.extrabold, fontSize: 15 }}>{t('bank.saveRemembered').replace('{n}', String(rememberedReady.length))}</Text>
              </Pressable>
            </View>
          </View>
        )}
        {open.length > 0 && visible.length !== open.length && (
          <Text style={{ color: tokens.textMuted, fontFamily: fontFamily.medium, fontSize: 13 }}>{visible.length ? t('bank.showing').replace('{n}', String(visible.length)).replace('{m}', String(open.length)) : t('bank.filterEmpty')}</Text>
        )}
        {(review ? counts.review : counts.saved) > items.length && (
          <Text style={{ color: tokens.textMuted, fontFamily: fontFamily.medium, fontSize: 13 }}>{t('bank.truncated').replace('{n}', String(items.length))}</Text>
        )}
        {!loading && !pending.enabled && (
          <Text style={{ color: tokens.textMuted, fontFamily: fontFamily.medium, fontSize: 14, lineHeight: 20 }}>{t('bank.noInboxAccount')}</Text>
        )}
        {!loading && pending.enabled && items.length === 0 && (
          <Text style={{ color: tokens.textMuted, fontFamily: fontFamily.medium, fontSize: 14, lineHeight: 20 }}>
            {review ? t('bank.emptyReview') : t('bank.emptySaved')}
          </Text>
        )}

        {/* saved: same list on every width */}
        {!review && visible.length > 0 && (
          <View style={[s.panel, { backgroundColor: tokens.cardAlt, borderColor: tokens.border }]}>
            {visible.map((r, i) => (
              <View key={r.id} style={[s.savedRow, i < visible.length - 1 && { borderBottomWidth: 1, borderBottomColor: tokens.border }]}>
                <Check on={selected.has(r.id)} onPress={() => toggle(r.id)} label={r.merchant} tokens={tokens} />
                <View style={{ flex: 1, gap: 2 }}>
                  <Text style={[s.name, { color: tokens.text }]}>{r.merchant}</Text>
                  <Text style={[s.sub, { color: tokens.textMuted }]}>
                    {dayLabel(r.booked_date, t)} · {statusText(r, t, accountName)}
                  </Text>
                </View>
                <Text style={[s.amt, { color: r.amount < 0 ? tokens.text : tokens.greenFg }]}>{formatKc(r.amount)}</Text>
                {(r.status === 'IGNORED' || r.status === 'TRANSFER') && (
                  <Pressable onPress={() => guarded(() => decide(r, 'NEW'))} style={[s.ghost, { borderColor: tokens.border }]}>
                    <Text style={{ color: tokens.text, fontFamily: fontFamily.bold, fontSize: 13 }}>{t('bank.putBack')}</Text>
                  </Pressable>
                )}
              </View>
            ))}
          </View>
        )}

        {/* review, desktop table */}
        {review && wide && visible.length > 0 && (
          <View style={[s.panel, { backgroundColor: tokens.cardAlt, borderColor: tokens.border }]}>
            <View style={[s.tr, { backgroundColor: tokens.card }]}>
              <Check on={visible.every((r) => selected.has(r.id))} onPress={() => setSelected((p) => { const n = new Set(p); const all = visible.every((r) => n.has(r.id)); for (const r of visible) { if (all) n.delete(r.id); else n.add(r.id); } return n; })} label="all" tokens={tokens} />
              <Text style={[s.th, { color: tokens.textMuted, width: 96 }]}>{t('bank.colDate')}</Text>
              <Text style={[s.th, { color: tokens.textMuted, flex: 1 }]}>{t('bank.colPayment')}</Text>
              <Text style={[s.th, { color: tokens.textMuted, width: 180 }]}>{t('bank.colCategory')}</Text>
              <Text style={[s.th, { color: tokens.textMuted, width: 180 }]}>{t('bank.colEvent')}</Text>
              <Text style={[s.th, { color: tokens.textMuted, width: 100, textAlign: 'right' }]}>{t('bank.colAmount')}</Text>
              <View style={{ width: 150 }} />
            </View>
            {tableRows.map((r, i) => {
              const done = !!saved[r.id]; // autosaved: same row, same size, controls locked
              const special = r.kind === 'TRANSFER' || r.kind === 'CASH' || r.kind === 'INCOME';
              const hasMatch = !!r.match_transaction_id && !dismissedMatch.has(r.id);
              const bg = r.kind === 'INCOME' ? tokens.greenBg : r.kind === 'TRANSFER' || r.kind === 'CASH' || (r.amount < 0 && !cat[r.id]) ? tokens.amberBg : 'transparent';
              return (
                <View key={r.id} style={{ borderTopWidth: i ? 1 : 0, borderTopColor: tokens.border }}>
                <View style={[s.tr, { backgroundColor: bg, opacity: done ? 0.7 : 1 }]}>
                  {done ? <View style={s.checkWrap} /> : <Check on={selected.has(r.id)} onPress={() => toggle(r.id)} label={r.merchant} tokens={tokens} />}
                  <Text style={[s.date, { color: tokens.text, width: 96 }]}>{dayLabel(r.booked_date, t)}</Text>
                  <View style={{ flex: 1, gap: 2 }}>
                    <Text style={[s.name, { color: tokens.text }]}>{r.merchant}</Text>
                    <Text numberOfLines={2} style={[s.sub, { color: tokens.textMuted }]}>{subLine(r, t, accountName)}</Text>
                  </View>
                  <View style={{ width: 180 }}>
                    {(r.amount < 0 && !special) || r.kind === 'INCOME' ? (
                      <>
                      <Select
                        tokens={tokens}
                        disabled={done}
                        label={t('bank.colCategory')}
                        value={cat[r.id] ?? ''}
                        warn={r.kind !== 'INCOME' && !cat[r.id]}
                        onChange={(v) => {
                          setCat((p) => ({ ...p, [r.id]: v || null }));
                          if (v) touch(r.id);
                          else dropAuto(r.id);
                        }}
                        options={[{ id: '', name: r.kind === 'INCOME' ? t('bank.incomeNoCategory') : t('bank.chooseCategory') }, ...categories.map((c) => ({ id: c.id, name: c.name }))]}
                      />
                      <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', height: 18, marginTop: 4 }}>
                        {done ? (
                          <View />
                        ) : (
                          <Pressable onPress={() => { dropAuto(r.id); guarded(() => decide(r, 'TRANSFER', r.suggested_account_id)); }}>
                            <Text style={{ color: tokens.textMuted, fontFamily: fontFamily.semibold, fontSize: 12, textDecorationLine: 'underline' }}>{t('bank.ownTransfer')}</Text>
                          </Pressable>
                        )}
                        {!!auto[r.id] && <Text style={{ color: tokens.accent, fontFamily: fontFamily.semibold, fontSize: 12 }}>{auto[r.id] === 'saving' ? t('bank.autoSaving') : t('bank.autoSoon')}</Text>}
                      </View>
                      </>
                    ) : (
                      <Text style={[s.sub, { color: tokens.textMuted }]}>{t('bank.notAnExpense')}</Text>
                    )}
                  </View>
                  <View style={{ width: 180 }}>
                    {!special && activeEvents.length > 0 ? (
                      <Select
                        tokens={tokens}
                        disabled={done}
                        label={t('bank.colEvent')}
                        value={ev[r.id] ?? ''}
                        onChange={(v) => {
                          setEv((p) => ({ ...p, [r.id]: v || null }));
                          if (cat[r.id]) touch(r.id);
                        }}
                        options={[{ id: '', name: t('bank.noEvent') }, ...activeEvents.map((e) => ({ id: e.id, name: e.name }))]}
                      />
                    ) : special && !done ? (
                      <View style={{ gap: 4 }}>
                        <Pressable onPress={() => (r.kind === 'INCOME' ? guarded(() => decide(r, 'IGNORED')) : asExpense(r))}>
                          <Text style={{ color: tokens.textMuted, fontFamily: fontFamily.semibold, fontSize: 13, textDecorationLine: 'underline' }}>{altLabel(r, t)}</Text>
                        </Pressable>
                        {r.kind === 'INCOME' && (
                          <Pressable onPress={() => setDebtRow(r)}>
                            <Text style={{ color: tokens.accent, fontFamily: fontFamily.semibold, fontSize: 13, textDecorationLine: 'underline' }}>{t('bank.createDebtExpense')}</Text>
                          </Pressable>
                        )}
                      </View>
                    ) : null}
                  </View>
                  <Text style={[s.amt, { color: r.amount < 0 ? tokens.text : tokens.greenFg, width: 100, textAlign: 'right' }]}>{formatKc(r.amount)}</Text>
                  {done ? (
                    <View style={{ width: 150, height: 44, flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                      <Text style={{ color: tokens.greenFg, fontFamily: fontFamily.bold, fontSize: 13 }}>✓ {t('bank.autoSaved')}</Text>
                      <Pressable onPress={() => undo(r)} disabled={busy}>
                        <Text style={{ color: tokens.textMuted, fontFamily: fontFamily.semibold, fontSize: 13, textDecorationLine: 'underline' }}>{t('bank.autoUndo')}</Text>
                      </Pressable>
                    </View>
                  ) : (
                  <View style={{ width: 150, flexDirection: 'row', gap: 6 }}>
                    {!special && (
                      <Pressable
                        onPress={() => {
                          dropAuto(r.id);
                          setOpenRow((p) => { const n = new Set(p); if (n.has(r.id)) n.delete(r.id); else n.add(r.id); return n; });
                        }}
                        accessibilityLabel={t('bank.extras')}
                        accessibilityState={{ expanded: openRow.has(r.id) }}
                        style={[s.more, { borderColor: openRow.has(r.id) || hasExtras(extras[r.id]) ? tokens.accent : tokens.border, backgroundColor: hasExtras(extras[r.id]) ? tokens.greenBg : 'transparent' }]}
                      >
                        <Text style={{ color: tokens.text, fontFamily: fontFamily.extrabold, fontSize: 18, lineHeight: 20 }}>{openRow.has(r.id) ? '−' : '+'}</Text>
                      </Pressable>
                    )}
                    <Pressable
                      disabled={busy || (r.kind === 'EXPENSE' && !hasMatch && !cat[r.id])}
                      onPress={() => {
                        if (hasMatch) return setMatchRow(r);
                        dropAuto(r.id);
                        guarded(async () => {
                          if (r.kind === 'TRANSFER' || r.kind === 'CASH') await decide(r, 'TRANSFER', r.suggested_account_id);
                          else await post(r, cat[r.id] ?? null, ev[r.id] ?? null, extras[r.id]);
                        });
                      }}
                      style={[s.go, { flex: 1, borderColor: tokens.accentBorder, backgroundColor: tokens.cardAlt, opacity: busy || (r.kind === 'EXPENSE' && !hasMatch && !cat[r.id]) ? 0.45 : 1 }]}
                    >
                      <Text style={{ color: tokens.accent, fontFamily: fontFamily.extrabold, fontSize: 14 }}>{primaryLabel(r, hasMatch, t)}</Text>
                    </Pressable>
                  </View>
                  )}
                </View>
                {openRow.has(r.id) && !special && (
                  <View style={[s.detail, { backgroundColor: tokens.cardAlt }]}>
                    <ExtrasAll
                      value={extras[r.id] ?? emptyExtras()}
                      onChange={(x) => {
                        dropAuto(r.id);
                        setExtras((p) => ({ ...p, [r.id]: x }));
                      }}
                      amount={Math.abs(r.amount)}
                      expense={r.amount < 0}
                      history={history}
                    />
                  </View>
                )}
                </View>
              );
            })}
          </View>
        )}

        {/* review, phone list */}
        {review && !wide && visible.length > 0 && (
          <View style={[s.panel, { backgroundColor: tokens.cardAlt, borderColor: tokens.border }]}>
            {visible.map((r, i) => {
              const plain = isPlain(r);
              const bg = r.kind === 'INCOME' ? tokens.greenBg : r.kind === 'TRANSFER' || r.kind === 'CASH' ? tokens.amberBg : 'transparent';
              const ci = categories.findIndex((c) => c.id === r.suggested_category_id);
              return (
                <Pressable
                  key={r.id}
                  disabled={!isPlain(r)}
                  onPress={() => startReview(r.id)}
                  style={[s.row, { backgroundColor: bg }, i < visible.length - 1 && { borderBottomWidth: 1, borderBottomColor: tokens.border }]}
                >
                  <View style={s.rowTop}>
                    {plain && r.suggested_category_id && !r.match_transaction_id ? (
                      <View style={[s.tick, { backgroundColor: tokens.accent }]}>
                        <Svg width={14} height={14} viewBox="0 0 24 24" fill="none" stroke={tokens.accentText} strokeWidth={3} strokeLinecap="round" strokeLinejoin="round">
                          <Path d="M5 12l5 5 9-10" />
                        </Svg>
                      </View>
                    ) : null}
                    <View style={{ flex: 1, gap: 2 }}>
                      <Text style={[s.name, { color: tokens.text }]}>{r.merchant}</Text>
                      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                        {plain && ci >= 0 && <View style={[s.dot, { backgroundColor: categoryColor(ci, tokens) }]} />}
                        <Text style={[s.sub, { color: tokens.textMuted, flexShrink: 1 }]}>{phoneSub(r, categories, t, accountName)}</Text>
                      </View>
                    </View>
                    <Text style={[s.amt, { color: r.amount < 0 ? tokens.text : tokens.greenFg }]}>{formatKc(r.amount)}</Text>
                  </View>
                  {(r.kind === 'TRANSFER' || r.kind === 'CASH' || r.kind === 'INCOME') && (
                    <View style={{ flexDirection: 'row', gap: 8 }}>
                      <Pressable
                        disabled={busy}
                        onPress={() => guarded(async () => (r.kind === 'INCOME' ? void (await post(r, null, null)) : decide(r, 'TRANSFER', r.suggested_account_id)))}
                        style={[s.act, { borderColor: tokens.accentBorder, backgroundColor: tokens.cardAlt }]}
                      >
                        <Text style={{ color: tokens.accent, fontFamily: fontFamily.extrabold, fontSize: 14 }}>{primaryLabel(r, false, t)}</Text>
                      </Pressable>
                      <Pressable
                        disabled={busy}
                        onPress={() => (r.kind === 'INCOME' ? guarded(() => decide(r, 'IGNORED')) : startAsExpense(r))}
                        style={[s.act, { borderColor: tokens.border }]}
                      >
                        <Text style={{ color: tokens.text, fontFamily: fontFamily.bold, fontSize: 14 }}>{altLabel(r, t)}</Text>
                      </Pressable>
                      {r.kind === 'INCOME' && (
                        <Pressable disabled={busy} onPress={() => setDebtRow(r)} style={[s.act, { borderColor: tokens.accentBorder }]}>
                          <Text style={{ color: tokens.accent, fontFamily: fontFamily.bold, fontSize: 14 }}>{t('bank.createDebtExpense')}</Text>
                        </Pressable>
                      )}
                    </View>
                  )}
                </Pressable>
              );
            })}
          </View>
        )}
      </ScrollView>

      {showBar && (
        <View style={[s.bulk, s.sticky, { backgroundColor: tokens.card, borderColor: tokens.border }]}>
          {msg && <Text style={{ color: tokens.accent, fontFamily: fontFamily.semibold, fontSize: 13, width: '100%' }}>{msg}</Text>}
          <Text style={{ color: tokens.textMuted, fontFamily: fontFamily.semibold, fontSize: 14, flexShrink: 1 }}>
            {!review
              ? t('bank.selectedPlain').replace('{n}', String(sel.length))
              : selNeed
                ? t('bank.selectedNeed').replace('{n}', String(selRows.length)).replace('{m}', String(selNeed))
                : t('bank.selectedOk').replace('{n}', String(selRows.length))}
          </Text>
          {review && (
            <View style={{ flexDirection: 'row', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
              <Pressable onPress={() => setMore((v) => !v)} accessibilityState={{ expanded: more }}>
                <Text style={{ color: tokens.accent, fontFamily: fontFamily.bold, fontSize: 14 }}>{more ? t('bank.lessActions') : t('bank.moreActions')} {more ? '▾' : '▴'}</Text>
              </Pressable>
              <Pressable onPress={ignoreSelected} disabled={!sel.length || busy} style={[s.ghostBig, { borderColor: tokens.border, opacity: sel.length ? 1 : 0.45 }]}>
                <Text style={{ color: tokens.text, fontFamily: fontFamily.bold, fontSize: 14 }}>{t('bank.ignoreSelected')}</Text>
              </Pressable>
              <Pressable onPress={saveSelected} disabled={!selRows.length || busy} style={[s.solid, { backgroundColor: tokens.accent, opacity: selRows.length && !busy ? 1 : 0.45 }]}>
                <Text style={{ color: tokens.accentText, fontFamily: fontFamily.extrabold, fontSize: 15 }}>
                  {t('bank.saveSelected').replace('{n}', String(selRows.length - selNeed))}
                </Text>
              </Pressable>
            </View>
          )}
          {(more || !review) && (
            <BankMore
              count={sel.length}
              categories={categories}
              busy={busy}
              onCategory={bulkCategory}
              onSign={bulkSign}
              onDelete={bulkDelete}
              onTransfer={review ? bulkTransfer : undefined}
            />
          )}
        </View>
      )}

      {review && !wide && suggested.length > 0 && (
        <Pressable onPress={saveSuggested} disabled={busy} style={[s.solidBig, { backgroundColor: tokens.accent, opacity: busy ? 0.6 : 1 }]}>
          <Text style={{ color: tokens.accentText, fontFamily: fontFamily.extrabold, fontSize: 16 }}>
            {t('bank.saveSuggested').replace('{n}', String(suggested.length))}
          </Text>
        </Pressable>
      )}

      {importing && (
        <BankImportModal accounts={accounts.filter((a) => a.account_type !== 'CASH')} onClose={() => setImporting(false)} onDone={(m) => { setMsg(m); refreshAll(); setImportsVersion((v) => v + 1); }} />
      )}
      <BankDebtExpenseModal row={debtRow} onClose={() => setDebtRow(null)} onDone={(m) => { setMsg(m); refreshAll(); }} />

      {matchRow && (
        <MatchSheet
          row={matchRow}
          entry={matchRow.match_transaction_id ? entries[matchRow.match_transaction_id] ?? null : null}
          busy={busy}
          onYes={() => guarded(async () => {
            await link(matchRow);
            setMatchRow(null);
          })}
          onNo={() => {
            setDismissedMatch((p) => new Set(p).add(matchRow.id));
            setMatchRow(null);
          }}
        />
      )}
    </View>
  );

  // "It's an expense" / "It's spending": treat the row as a normal payment (local only —
  // nothing changes in the database until it is saved with a category).
  function asExpense(r: BankRow) {
    setItems((prev) => prev.map((x) => (x.id === r.id ? { ...x, kind: 'EXPENSE' } : x)));
  }
  function startAsExpense(r: BankRow) {
    asExpense(r);
    setQueue([r.id]);
    setPos(0);
  }
}

// ── helpers ─────────────────────────────────────────────────────────────────
type T = (p: string) => string;

function primaryLabel(r: BankRow, hasMatch: boolean, t: T) {
  if (hasMatch) return t('bank.matchReview');
  if (r.kind === 'TRANSFER') return t('bank.markTransfer');
  if (r.kind === 'CASH') return t('bank.moveToCash');
  if (r.kind === 'INCOME') return t('bank.addIncome');
  return t('bank.save');
}
function altLabel(r: BankRow, t: T) {
  return r.kind === 'TRANSFER' ? t('bank.itsExpense') : r.kind === 'CASH' ? t('bank.itsSpending') : t('bank.notIncome');
}
function subLine(r: BankRow, t: T, accountName: (id: string | null) => string) {
  if (r.kind === 'TRANSFER') return t('bank.looksOwn').replace('{account}', accountName(r.suggested_account_id) || '—');
  if (r.kind === 'CASH') return t('bank.cashWithdrawal');
  if (r.kind === 'INCOME') return t('bank.incomingPayment');
  const bits = [r.details && r.details !== r.merchant ? r.details : null, r.movement_type?.toLowerCase().includes('kart') ? t('bank.card') : null];
  if (r.recurring_item_id) bits.push(t('bank.repeats'));
  else if (!r.suggested_category_id) bits.push(t('bank.newMerchant'));
  return bits.filter(Boolean).join(' · ');
}
function phoneSub(r: BankRow, categories: { id: string; name: string }[], t: T, accountName: (id: string | null) => string) {
  if (r.kind !== 'EXPENSE') return `${subLine(r, t, accountName)} · ${dayLabel(r.booked_date, t)}`;
  const c = categories.find((x) => x.id === r.suggested_category_id);
  return `${c ? c.name : t('bank.chooseCategory')} · ${dayLabel(r.booked_date, t)}`;
}
function statusText(r: BankRow, t: T, accountName: (id: string | null) => string) {
  if (r.status === 'TRANSFER') return r.to_account_id ? t('bank.statusMovedTo').replace('{account}', accountName(r.to_account_id)) : t('bank.statusTransfer');
  return { POSTED: t('bank.statusPosted'), LINKED: t('bank.statusLinked'), IGNORED: t('bank.statusIgnored'), DEBT: t('bank.statusDebt') }[r.status as 'POSTED'] ?? r.status;
}

function Check({ on, onPress, label, tokens }: { on: boolean; onPress: () => void; label: string; tokens: ReturnType<typeof useTheme>['tokens'] }) {
  return (
    <Pressable onPress={onPress} accessibilityRole="checkbox" accessibilityState={{ checked: on }} accessibilityLabel={label} style={s.checkWrap}>
      <View style={[s.check, { borderColor: on ? tokens.accent : tokens.border, backgroundColor: on ? tokens.accent : tokens.cardAlt }]}>
        {on && (
          <Svg width={14} height={14} viewBox="0 0 24 24" fill="none" stroke={tokens.accentText} strokeWidth={3} strokeLinecap="round" strokeLinejoin="round">
            <Path d="M5 12l5 5 9-10" />
          </Svg>
        )}
      </View>
    </Pressable>
  );
}

/** Native <select> (web). Same trick TransactionEditor uses for its file input. */
function Select({
  value,
  options,
  onChange,
  label,
  warn,
  disabled,
  tokens,
}: {
  value: string;
  options: { id: string; name: string }[];
  onChange: (v: string) => void;
  label: string;
  warn?: boolean;
  disabled?: boolean;
  tokens: ReturnType<typeof useTheme>['tokens'];
}) {
  return createElement(
    'select',
    {
      value,
      disabled,
      'aria-label': label,
      // deno-lint-ignore no-explicit-any
      onChange: (e: any) => onChange(e.target.value),
      style: {
        width: '100%',
        height: 44,
        borderRadius: 12,
        border: `1px solid ${warn ? tokens.amberFg : tokens.border}`,
        background: tokens.bg,
        color: warn ? tokens.amberFg : tokens.text,
        fontFamily: fontFamily.semibold,
        fontSize: 14,
        padding: '0 10px',
      },
    },
    ...options.map((o) => createElement('option', { key: o.id || 'none', value: o.id }, o.name)),
  );
}

const s = StyleSheet.create({
  headRow: { flexDirection: 'row', alignItems: 'flex-end', justifyContent: 'space-between', gap: 12 },
  syncBtn: { height: 44, minWidth: 44, borderRadius: 12, borderWidth: 1, paddingHorizontal: 14, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8 },
  seg: { flexDirection: 'row', gap: 4, borderRadius: 14, padding: 4, alignSelf: 'flex-start' },
  segBtn: { height: 40, borderRadius: 10, paddingHorizontal: 16, alignItems: 'center', justifyContent: 'center' },
  panel: { borderWidth: 1, borderRadius: 18, overflow: 'hidden' },
  tr: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 16, paddingVertical: 12, minHeight: 64 },
  th: { fontFamily: fontFamily.bold, fontSize: 13 },
  date: { fontFamily: fontFamily.semibold, fontSize: 13 },
  name: { fontFamily: fontFamily.extrabold, fontSize: 15 },
  sub: { fontFamily: fontFamily.medium, fontSize: 13 },
  amt: { fontFamily: fontFamily.extrabold, fontSize: 15 },
  more: { width: 44, height: 44, borderRadius: 12, borderWidth: 1, alignItems: 'center', justifyContent: 'center' },
  detail: { paddingHorizontal: 16, paddingVertical: 14, maxWidth: 640 },
  go: { height: 44, borderRadius: 12, borderWidth: 1, alignItems: 'center', justifyContent: 'center' },
  checkWrap: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center', marginLeft: -10 },
  check: { width: 22, height: 22, borderRadius: 6, borderWidth: 1.5, alignItems: 'center', justifyContent: 'center' },
  bulk: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 12, paddingHorizontal: 16, paddingVertical: 14 },
  banner: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 12, borderWidth: 1, borderRadius: 16, padding: 14 },
  sticky: { borderWidth: 1, borderRadius: 16, marginTop: 8 },
  ghostBig: { height: 48, borderRadius: 12, borderWidth: 1, paddingHorizontal: 16, alignItems: 'center', justifyContent: 'center' },
  ghost: { height: 44, borderRadius: 12, borderWidth: 1, paddingHorizontal: 12, alignItems: 'center', justifyContent: 'center' },
  solid: { height: 48, borderRadius: 12, paddingHorizontal: 20, alignItems: 'center', justifyContent: 'center' },
  solidBig: { height: 54, borderRadius: 16, alignItems: 'center', justifyContent: 'center', marginTop: 8 },
  savedRow: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 16, paddingVertical: 12 },
  row: { paddingHorizontal: 16, paddingVertical: 14, gap: 10 },
  rowTop: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  tick: { width: 24, height: 24, borderRadius: 12, alignItems: 'center', justifyContent: 'center' },
  dot: { width: 10, height: 10, borderRadius: 5 },
  act: { height: 44, borderRadius: 12, borderWidth: 1, paddingHorizontal: 14, alignItems: 'center', justifyContent: 'center' },
});
