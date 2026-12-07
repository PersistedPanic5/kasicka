-- Kasička — bank inbox bulk tools (claude/bank-file-import-plan-v1.md, "Inbox filter and bulk tools").
-- Run after 0028.
--  1. Remembered merchants now reach rows that are ALREADY waiting: saving a payment updates the
--     suggested category of every other waiting payment from the same merchant (before, a suggestion
--     was only stored when a row arrived, so rows imported earlier never lit up). One-off catch-up below.
--  2. bank_delete(ids)   — remove rows (and the transaction a saved row created). Skips rows with debts.
--  3. bank_set_sign(ids, mode) — 'income' | 'expense' | 'flip': fix the sign of old imports, also on
--     saved rows (the transaction changes type; a payment turned into income loses its category).

-- ── 1. catch-up ──────────────────────────────────────────────────────────
update bank_transactions b
  set suggested_category_id = r.category_id, suggested_uses = r.uses
  from bank_rules r
  where b.owner_id = r.owner_id and b.merchant_key = r.match_key and b.merchant_key <> ''
    and b.status = 'NEW' and b.kind = 'EXPENSE' and b.amount < 0
    and b.suggested_category_id is distinct from r.category_id;

create or replace function public.bank_post(p_id uuid, p_category_id uuid, p_event_id uuid, p_note text)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  b bank_transactions%rowtype;
  v_tx uuid;
  v_uses int;
begin
  select * into b from bank_transactions where id = p_id and owner_id = auth.uid() and status = 'NEW' for update;
  if not found then
    raise exception 'bank item not found';
  end if;
  if b.amount < 0 and p_category_id is null then
    raise exception 'category required';
  end if;
  if p_category_id is not null
     and not exists (select 1 from categories where id = p_category_id and owner_id = auth.uid()) then
    raise exception 'category not found';
  end if;
  if p_event_id is not null
     and not exists (select 1 from events where id = p_event_id and owner_id = auth.uid()) then
    raise exception 'event not found';
  end if;

  insert into transactions
    (owner_id, budget_month, transaction_date, type, category_id, account_id, amount, note,
     source, event_id, fio_movement_id, recurring_item_id)
  values
    (b.owner_id, bank_budget_month(b.owner_id, b.booked_date), b.booked_date,
     case when b.amount < 0 then 'EXPENSE' else 'INCOME' end,
     p_category_id,
     b.account_id, abs(b.amount), coalesce(nullif(btrim(p_note), ''), b.merchant),
     'BANK_IMPORT', p_event_id, b.movement_id, b.recurring_item_id)
  returning id into v_tx;

  update bank_transactions set status = 'POSTED', transaction_id = v_tx, decided_at = now() where id = b.id;

  if b.amount < 0 and b.merchant_key <> '' then
    insert into bank_rules (owner_id, match_key, category_id)
      values (b.owner_id, b.merchant_key, p_category_id)
    on conflict (owner_id, match_key) do update
      set uses = case when bank_rules.category_id = excluded.category_id then bank_rules.uses + 1 else 1 end,
          category_id = excluded.category_id,
          updated_at = now()
    returning uses into v_uses;
    -- the waiting payments from the same merchant now know their category too
    update bank_transactions
      set suggested_category_id = p_category_id, suggested_uses = v_uses
      where owner_id = b.owner_id and status = 'NEW' and kind = 'EXPENSE' and amount < 0
        and merchant_key = b.merchant_key;
  end if;
  return v_tx;
end;
$$;

-- ── 2. delete ────────────────────────────────────────────────────────────
create or replace function public.bank_delete(p_ids uuid[])
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  b bank_transactions%rowtype;
  v_done int := 0;
  v_skip int := 0;
begin
  if cardinality(p_ids) > 2000 then
    raise exception 'too many';
  end if;
  for b in select * from bank_transactions where owner_id = auth.uid() and id = any(p_ids) for update loop
    if b.status = 'DEBT'
       or (b.transaction_id is not null and exists (select 1 from debts where transaction_id = b.transaction_id)) then
      v_skip := v_skip + 1;
      continue;
    end if;
    delete from bank_transactions where id = b.id;
    if b.status = 'POSTED' and b.transaction_id is not null then
      delete from transactions where id = b.transaction_id and owner_id = auth.uid() and source = 'BANK_IMPORT';
    end if;
    v_done := v_done + 1;
  end loop;
  return jsonb_build_object('done', v_done, 'skipped', v_skip);
end;
$$;

-- ── 3. sign ──────────────────────────────────────────────────────────────
create or replace function public.bank_set_sign(p_ids uuid[], p_mode text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  b bank_transactions%rowtype;
  v_new numeric;
  v_rule bank_rules%rowtype;
  v_done int := 0;
  v_skip int := 0;
begin
  if p_mode not in ('income', 'expense', 'flip') then
    raise exception 'bad mode';
  end if;
  if cardinality(p_ids) > 2000 then
    raise exception 'too many';
  end if;
  for b in select * from bank_transactions where owner_id = auth.uid() and id = any(p_ids) for update loop
    v_new := case p_mode when 'income' then abs(b.amount) when 'expense' then -abs(b.amount) else -b.amount end;
    if b.kind not in ('EXPENSE', 'INCOME') or b.status not in ('NEW', 'IGNORED', 'POSTED') or v_new = b.amount
       or (b.status = 'POSTED' and (b.transaction_id is null
            or exists (select 1 from debts where transaction_id = b.transaction_id))) then
      v_skip := v_skip + 1;
      continue;
    end if;
    if b.status = 'POSTED' then
      update transactions
        set type = case when v_new < 0 then 'EXPENSE' else 'INCOME' end,
            category_id = case when v_new > 0 then null else category_id end
        where id = b.transaction_id and owner_id = auth.uid();
    end if;
    v_rule := null;
    if v_new < 0 and b.merchant_key <> '' then
      select * into v_rule from bank_rules where owner_id = b.owner_id and match_key = b.merchant_key;
    end if;
    update bank_transactions
      set amount = v_new,
          kind = case when v_new < 0 then 'EXPENSE' else 'INCOME' end,
          match_transaction_id = null,
          suggested_category_id = v_rule.category_id,
          suggested_uses = v_rule.uses
      where id = b.id;
    v_done := v_done + 1;
  end loop;
  return jsonb_build_object('done', v_done, 'skipped', v_skip);
end;
$$;

revoke all on function public.bank_delete(uuid[]) from public, anon;
revoke all on function public.bank_set_sign(uuid[], text) from public, anon;
grant execute on function public.bank_delete(uuid[]) to authenticated;
grant execute on function public.bank_set_sign(uuid[], text) to authenticated;
