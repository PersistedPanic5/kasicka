-- Bank inbox: an incoming payment can arrive before the expense was typed in
-- (or from another system). The app then creates the expense + the debt with
-- the payer prefilled, and this function marks that new debt as paid by the
-- bank movement: a DEBT_SETTLEMENT_CREDIT on the account, the debt SETTLED,
-- the bank row finished (status DEBT). Same result as Fio auto-settlement.
create or replace function public.bank_settle_new_debt(p_id uuid, p_debt_token text)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  b bank_transactions%rowtype;
  d debts%rowtype;
  v_cat uuid;
  v_credit uuid;
begin
  select * into b from bank_transactions
    where id = p_id and owner_id = auth.uid() and status = 'NEW' and amount > 0 for update;
  if not found then
    raise exception 'bank item not found';
  end if;
  select * into d from debts
    where share_token = p_debt_token and owner_id = auth.uid() and status in ('OUTSTANDING', 'CLAIMED_PAID') for update;
  if not found then
    raise exception 'debt not found';
  end if;

  select category_id into v_cat from transactions where id = d.transaction_id;

  insert into transactions
    (owner_id, budget_month, transaction_date, type, category_id, account_id, amount, note, source, fio_movement_id)
  values
    (b.owner_id, bank_budget_month(b.owner_id, b.booked_date), b.booked_date, 'DEBT_SETTLEMENT_CREDIT', v_cat,
     b.account_id, b.amount, coalesce(nullif(btrim(b.merchant), ''), d.owed_by_name), 'DEBT_SETTLEMENT', b.movement_id)
  returning id into v_credit;

  update debts
    set status = 'SETTLED', settled_at = now(), settlement_transaction_id = v_credit,
        settled_via = 'FIO', fio_movement_id = b.movement_id
    where id = d.id;

  update bank_transactions
    set status = 'DEBT', transaction_id = v_credit, matched_debt_id = d.id, decided_at = now()
    where id = b.id;
end;
$$;

revoke all on function public.bank_settle_new_debt(uuid, text) from public, anon;
grant execute on function public.bank_settle_new_debt(uuid, text) to authenticated;
