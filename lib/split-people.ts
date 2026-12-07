import { useEffect, useState } from 'react';
import { supabase } from '@/lib/supabase';
import { insertDebtFiles, insertDebtItems, type StagedFile } from '@/lib/debt-bill';
import { buildMergedFromSnapshot, mergeDebtMessages } from '@/lib/debt-merge';
import type { MergedDebtSnapshot } from '@/types/database';

/**
 * Shared "split with someone(s)" logic — used by both
 * components/ExpenseEntryForm.tsx (split while logging a brand-new
 * expense) and app/(app)/transactions.tsx (split off an already-existing
 * transaction). The two screens have different save lifecycles (the entry
 * form creates the transaction and the debts together in one Save; the
 * transactions screen already has a transaction_id and saves the split on
 * its own separate button) so each keeps its own local state/JSX for the
 * people list, but both go through the functions here for id generation,
 * the "split evenly" math, the "merge with an existing outstanding debt"
 * offer (Pavel: "if I select the already existing person - offer me to
 * merge when confirming"), and — the part most worth not duplicating —
 * actually creating the `debts` rows, per Pavel's "It should then create
 * record one by one."
 */

/** One priced line under a person ("Milk — 45"). With at least one line the person's amount is their sum. */
export interface SplitItem {
  id: string;
  title: string;
  amount: string;
}

export interface SplitPerson {
  id: string;
  name: string;
  amount: string;
  /** optional priced lines (title + price) — the amount is then their sum */
  items: SplitItem[];
}

let idCounter = 0;
/** Local, non-persisted row keys for the people list — never sent to the
 * database (each saved row gets its own real `debts.id` + share_token). */
export function newSplitPersonId(): string {
  idCounter += 1;
  return `split-${Date.now()}-${idCounter}`;
}

/** A new person starts with one empty priced line — amounts always come from lines. */
export function emptySplitPerson(): SplitPerson {
  return { id: newSplitPersonId(), name: '', amount: '', items: [emptySplitItem()] };
}

export function emptySplitItem(): SplitItem {
  return { id: newSplitPersonId(), title: '', amount: '' };
}

const num = (v: string) => Number(v.replace(',', '.'));

/** Lines with a positive price (a line without a name is fine — it just shows the price). */
export function validSplitItems(items: SplitItem[]): { title: string; amount: number }[] {
  return items
    .map((i) => ({ title: i.title.trim(), amount: num(i.amount) }))
    .filter((i) => Number.isFinite(i.amount) && i.amount > 0);
}

/** The amount string a person shows once they have priced lines. */
export const itemsSum = (items: SplitItem[]): string =>
  (Math.round(validSplitItems(items).reduce((s, i) => s + i.amount, 0) * 100) / 100).toString();

/** Everybody's priced lines added up, named or not (what the panel shows as the total). */
export function splitItemsTotal(people: SplitPerson[]): number {
  return Math.round(people.reduce((s, p) => s + Number(itemsSum(p.items)), 0) * 100) / 100;
}

/**
 * Adds one line of `title` to every person so that `total` is shared evenly
 * (odd cents go to the first people). Empty placeholder lines are replaced.
 */
export function addEvenShare(people: SplitPerson[], total: number, title: string): SplitPerson[] {
  const n = people.length;
  const cents = Math.round(total * 100);
  if (n === 0 || !(cents > 0)) return people;
  const base = Math.floor(cents / n);
  const rest = cents - base * n;
  return people.map((p, i) => {
    const items = [...p.items.filter((it) => it.title.trim() || it.amount.trim()), { id: newSplitPersonId(), title, amount: ((base + (i < rest ? 1 : 0)) / 100).toString() }];
    return { ...p, items, amount: itemsSum(items) };
  });
}

export interface ValidSplitPerson {
  name: string;
  amount: number;
  items: { title: string; amount: number }[];
}

/** Rows with both a name and a positive amount — what actually gets saved.
 * With priced lines the amount IS their sum (whatever is typed in the amount box is ignored). */
export function validSplitPeople(people: SplitPerson[]): ValidSplitPerson[] {
  return people
    .map((p) => {
      const items = validSplitItems(p.items);
      const amount = items.length > 0 ? Number(itemsSum(p.items)) : Number(p.amount);
      return { name: p.name.trim(), amount, items };
    })
    .filter((p) => p.name.length > 0 && Number.isFinite(p.amount) && p.amount > 0);
}

export function splitPeopleSum(people: SplitPerson[]): number {
  return validSplitPeople(people).reduce((sum, p) => sum + p.amount, 0);
}

/** Divides `total` evenly across every row in `people` (not just the valid
 * ones — an empty-name row still gets an amount filled in, since the point
 * is to save typing the number before typing the name). Distributes odd
 * cents to the first few people so the parts always sum back to exactly
 * `total` rather than drifting from repeated rounding. Re-running this
 * (Pavel: "recalculate and re-write if I change the amounts") always
 * starts fresh from `total` and the current person count — it's a pure
 * function, not something that accumulates state. */
export function splitEvenly(total: number, people: SplitPerson[]): SplitPerson[] {
  // people with priced lines are fixed; the rest share what is left
  const fixed = people.filter((p) => validSplitItems(p.items).length > 0);
  const free = people.length - fixed.length;
  const left = total - fixed.reduce((s, p) => s + Number(itemsSum(p.items)), 0);
  if (free === 0 || !Number.isFinite(left) || left <= 0) return people;
  const totalCents = Math.round(left * 100);
  const baseCents = Math.floor(totalCents / free);
  const remainder = totalCents - baseCents * free;
  let k = 0;
  return people.map((p) => {
    if (validSplitItems(p.items).length > 0) return p;
    return { ...p, amount: ((baseCents + (k++ < remainder ? 1 : 0)) / 100).toFixed(2) };
  });
}

export interface CreateSplitDebtsResult {
  links: { name: string; token: string }[];
  /** Set only if at least one insert failed — the successful ones (in
   * `links`) are still real, saved debts; this just means to tell the
   * person something went wrong partway through, not that nothing saved. */
  error: string | null;
}

/** A past debtor's single most recent OUTSTANDING debt — what "merge with
 * existing debt" offers to fold a new split amount into, instead of
 * creating yet another separate debt/link for someone who already has one
 * outstanding. See useDebtHistory() below. */
export interface OutstandingDebtMatch {
  id: string;
  owed_by_name: string;
  amount: number;
  message: string | null;
  transaction_id: string | null;
  target_account_id: string;
  merged_from: MergedDebtSnapshot[] | null;
  /** True when this open debt is already a "bill with details" (0020). */
  breakdown: boolean;
}

export interface DebtHistory {
  /** Distinct names, most-recent-first, from ALL past debts (any status)
   * — feeds components/NameAutocompleteInput.tsx. Intentionally NOT
   * fuzzy-normalized/deduped beyond exact case-insensitive repeats: the
   * point is reducing "Maty" / "maty" / "Matty" drift, so this returns
   * the exact strings Pavel has actually typed before, and picking one
   * from the list is what keeps future entries consistent with past
   * ones. */
  pastNames: string[];
  /** Each name's single most recent OUTSTANDING debt, keyed by trimmed
   * lowercase name — feeds the "merge with existing debt" offer. A name
   * with no outstanding debt (or only CLAIMED_PAID/SETTLED ones) simply
   * isn't a key here. */
  outstandingByName: Map<string, OutstandingDebtMatch>;
}

/** One query serving both components/ExpenseEntryForm.tsx and
 * app/(app)/transactions.tsx — previously two separate concerns
 * (usePastDebtorNames() for autocomplete, nothing for merge-matching),
 * combined now that the merge offer needs full existing-debt rows, not
 * just names, and both screens want both. Capped at a generous 500
 * most-recent debt rows before de-duplicating, comfortably covering a
 * personal ledger's history without an unbounded query. */
export function useDebtHistory(): DebtHistory {
  const [history, setHistory] = useState<DebtHistory>({ pastNames: [], outstandingByName: new Map() });

  useEffect(() => {
    let cancelled = false;
    supabase
      .from('debts')
      .select('id, owed_by_name, amount, message, status, transaction_id, target_account_id, merged_from, created_at, breakdown')
      .order('created_at', { ascending: false })
      .limit(500)
      .then(({ data }) => {
        if (cancelled || !data) return;
        const seenNames = new Set<string>();
        const pastNames: string[] = [];
        const outstandingByName = new Map<string, OutstandingDebtMatch>();
        for (const row of data) {
          const trimmed = row.owed_by_name.trim();
          const key = trimmed.toLowerCase();
          if (!trimmed) continue;
          if (!seenNames.has(key)) {
            seenNames.add(key);
            pastNames.push(trimmed);
          }
          if (row.status === 'OUTSTANDING' && !outstandingByName.has(key)) {
            outstandingByName.set(key, {
              id: row.id,
              owed_by_name: trimmed,
              amount: Number(row.amount),
              message: row.message,
              transaction_id: row.transaction_id,
              target_account_id: row.target_account_id,
              merged_from: row.merged_from ?? null,
              breakdown: !!row.breakdown,
            });
          }
        }
        setHistory({ pastNames, outstandingByName });
      });
    return () => {
      cancelled = true;
    };
  }, []);

  return history;
}

export interface CreateOrMergeDebtsParams {
  ownerId: string;
  /** Null for an event-level split (claude/event-based-expenses-v1.md) —
   * same reasoning as a merge: one combined amount not honestly
   * attributable to a single transaction. Pass `eventId` in that case so
   * the debt can still say which event it came from. */
  transactionId: string | null;
  eventId?: string | null;
  targetAccountId: string;
  message: string | null;
  people: { name: string; amount: number; items?: { title: string; amount: number }[] }[];
  /** From useDebtHistory() — each name's existing OUTSTANDING debt, if any. */
  outstandingByName: Map<string, OutstandingDebtMatch>;
  /** Lowercased, trimmed names the person actually opted to merge (from
   * the merge-offer confirmation). A name present in `outstandingByName`
   * but NOT in this set still gets a brand-new, separate debt — merging
   * only ever happens when explicitly chosen. An empty set reproduces the
   * old "always create a new debt" behavior. */
  mergeNames: Set<string>;
  /** Lowercased names that get a "bill with details" instead: the new debt is
   * kept as its own itemised line inside that person's bill (created, or
   * extended when their open debt already is one) — one QR, full details. */
  billNames?: Set<string>;
  /** Optional attachments, put on every debt of this split. */
  files?: StagedFile[];
  /** Localized currency label ("CZK"/"Kč") for the merged message's
   * amount tags — see lib/debt-merge.ts's mergeDebtMessages. */
  currencyLabel: string;
}

/** Creates one `debts` row per valid person — same as before, except a
 * person whose (trimmed, lowercased) name matches an existing OUTSTANDING
 * debt AND was opted into merging (`mergeNames`) gets folded into that
 * debt instead of creating another one: the existing row is replaced by
 * one new row with the combined amount/message and a `merged_from`
 * snapshot (so "Unmerge" on the Debts page can undo it) — this is the
 * direct fix for Pavel's "suddenly I have one person with like 3 bills and
 * I need to share 3 links with them". Sequential, one person at a time —
 * same reasoning as before: Pavel asked for records created one by one,
 * and it keeps a partial-failure message unambiguous about which ones
 * went through. */
export async function createOrMergeDebtsForSplit(params: CreateOrMergeDebtsParams): Promise<CreateSplitDebtsResult> {
  const links: { name: string; token: string }[] = [];
  const failures: string[] = [];
  // Guards against the same existing debt getting "consumed" twice if two
  // split people in this one save happen to share a name.
  const consumedExistingIds = new Set<string>();

  for (const person of params.people) {
    const key = person.name.trim().toLowerCase();
    const candidate = params.mergeNames.has(key) ? params.outstandingByName.get(key) : undefined;
    const existing = candidate && !consumedExistingIds.has(candidate.id) ? candidate : undefined;
    const billCandidate = params.billNames?.has(key) ? params.outstandingByName.get(key) : undefined;
    const billTarget = billCandidate && !consumedExistingIds.has(billCandidate.id) ? billCandidate : undefined;

    if (existing) {
      consumedExistingIds.add(existing.id);
      const mergedAmount = existing.amount + person.amount;
      // Every contribution becomes a priced line of the merged debt (so the person's link still lists
      // what they pay for): an existing debt keeps its own lines when they add up to its amount,
      // otherwise (typed amount, or reciprocated expenses already deducted) it is one line.
      const { data: oldLines } = await supabase.from('debt_items').select('title, amount').eq('debt_id', existing.id).order('sort');
      const oldItems = (oldLines ?? []).map((i) => ({ title: i.title, amount: Number(i.amount) }));
      const oldSum = oldItems.reduce((sum, i) => sum + i.amount, 0);
      const lines = [
        ...(oldItems.length > 0 && Math.abs(oldSum - existing.amount) < 0.005 ? oldItems : [{ title: existing.message ?? '', amount: existing.amount }]),
        ...(person.items?.length ? person.items : [{ title: params.message ?? '', amount: person.amount }]),
      ];
      const mergedMessage = mergeDebtMessages(
        [
          { message: existing.message, amount: existing.amount },
          { message: params.message, amount: person.amount },
        ],
        params.currencyLabel
      );

      const { data, error } = await supabase
        .from('debts')
        .insert({
          owner_id: params.ownerId,
          // No transaction_id -- this debt now combines the existing
          // debt's origin with this new split's, so it deliberately
          // points at neither (same reasoning as the Debts page's manual
          // merge -- see supabase/migrations/0009_debts_merge_support.sql).
          transaction_id: null,
          event_id: params.eventId ?? null,
          owed_by_name: existing.owed_by_name,
          amount: mergedAmount,
          target_account_id: params.targetAccountId,
          message: mergedMessage || null,
          merged_from: buildMergedFromSnapshot([
            {
              owed_by_name: existing.owed_by_name,
              amount: existing.amount,
              message: existing.message,
              transaction_id: existing.transaction_id,
              target_account_id: existing.target_account_id,
              merged_from: existing.merged_from,
            },
            {
              owed_by_name: person.name,
              amount: person.amount,
              message: params.message,
              transaction_id: params.transactionId,
              target_account_id: params.targetAccountId,
            },
          ]),
        })
        .select('id, share_token')
        .single();

      if (error) {
        failures.push(`${person.name}: ${error.message}`);
        continue;
      }
      // Attachments of the folded-in debt move to the new one; this split's own go on it too.
      if (data) {
        await supabase.from('debt_files').update({ debt_id: data.id }).eq('debt_id', existing.id);
        await insertDebtFiles(params.ownerId, data.id, params.files ?? []);
        await insertDebtItems(params.ownerId, data.id, lines);
      }
      // Mark the old debt MERGED and point it at the replacement instead
      // of deleting it (supabase/migrations/0011_debts_merge_supersede.sql)
      // -- its share link keeps resolving, now to a "this was merged"
      // notice with a link through to this new one, rather than a dead
      // end. The merge-offer copy in the UI says so up front.
      if (data) {
        await supabase
          .from('debts')
          .update({ status: 'MERGED', merged_into_token: data.share_token })
          .eq('id', existing.id);
        links.push({ name: existing.owed_by_name, token: data.share_token });
      }
      continue;
    }

    const { data, error } = await supabase
      .from('debts')
      .insert({
        owner_id: params.ownerId,
        transaction_id: params.transactionId,
        event_id: params.eventId ?? null,
        owed_by_name: person.name,
        amount: person.amount,
        target_account_id: params.targetAccountId,
        message: params.message,
      })
      .select('id, share_token')
      .single();

    if (error) {
      failures.push(`${person.name}: ${error.message}`);
    } else if (data) {
      await insertDebtFiles(params.ownerId, data.id, params.files ?? []);
      await insertDebtItems(params.ownerId, data.id, person.items ?? []);
      let token = data.share_token;
      if (billTarget) {
        consumedExistingIds.add(billTarget.id);
        const { data: billToken, error: billError } = await supabase.rpc('bill_merge', {
          p_ids: [billTarget.id, data.id],
          p_name: billTarget.owed_by_name,
          // extending an existing bill keeps its message; a new one needs one
          p_message: billTarget.breakdown ? null : billTarget.message ?? params.message,
        });
        if (billError || !billToken) failures.push(`${person.name}: ${billError?.message ?? 'bill'}`);
        else token = billToken;
      }
      links.push({ name: person.name, token });
    }
  }

  return { links, error: failures.length > 0 ? failures.join('; ') : null };
}
