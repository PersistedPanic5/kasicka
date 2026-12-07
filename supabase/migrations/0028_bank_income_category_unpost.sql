-- Kasička — categorised incomes + undo of a single saved bank row
-- (claude/bank-file-import-plan-v1.md, "Autosave and incomes").
-- Run after 0027.
--  1. bank_post keeps the chosen category for INCOMING payments too. It stays optional there:
--     no category = earned income; a category = money coming back for something you paid
--     (the Overview nets it against that category's spending).
--  2. bank_unpost puts a row saved by mistake (e.g. by autosave) back into the inbox and removes
--     the transaction it created. Refused when debts were already split off that transaction.

create or replace function public.bank_post(p_id uuid, p_category_id uuid, p_event_id uuid, p_note text)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  b bank_transactions%rowtype;
  v_tx uuid;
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
          updated_at = now();
  end if;
  return v_tx;
end;
$$;

create or replace function public.bank_unpost(p_id uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  b bank_transactions%rowtype;
begin
  select * into b from bank_transactions where id = p_id and owner_id = auth.uid() and status = 'POSTED' for update;
  if not found or b.transaction_id is null then
    raise exception 'bank item not found';
  end if;
  if exists (select 1 from debts where transaction_id = b.transaction_id) then
    raise exception 'has debts';
  end if;
  update bank_transactions set status = 'NEW', transaction_id = null, decided_at = null where id = b.id;
  delete from transactions where id = b.transaction_id and owner_id = auth.uid() and source = 'BANK_IMPORT';
end;
$$;

revoke all on function public.bank_unpost(uuid) from public, anon;
grant execute on function public.bank_unpost(uuid) to authenticated;
