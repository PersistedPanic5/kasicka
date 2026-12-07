-- Kasička — undo a statement import (claude/bank-file-import-plan-v1.md).
-- Every import gets a batch id (made by the app, shared by its 500-row chunks). For 7 days
-- the batch can be undone from the Bank page: rows still waiting in the inbox (and ignored
-- ones) are deleted, debts the import settled by variable symbol are re-opened. Rows you
-- already saved / linked stay (their transactions are real) and are only counted.
-- Run after 0025. Replaces bank_import with a version that takes p_batch.

create table public.bank_import_batches (
  id uuid primary key,
  owner_id uuid not null references auth.users (id) on delete cascade,
  account_id uuid not null references public.accounts (id) on delete cascade,
  created_at timestamptz not null default now(),
  row_count int not null default 0,
  undone_at timestamptz
);
alter table public.bank_import_batches enable row level security;
create policy "owner can read" on public.bank_import_batches for select using (owner_id = auth.uid());
revoke insert, update, delete on public.bank_import_batches from anon, authenticated;

alter table public.bank_transactions
  add column import_batch_id uuid references public.bank_import_batches (id) on delete set null;
create index bank_transactions_batch_idx on public.bank_transactions (import_batch_id) where import_batch_id is not null;

drop function public.bank_import(uuid, jsonb);

create or replace function public.bank_import(p_account_id uuid, p_rows jsonb, p_batch uuid default null)
returns int
language plpgsql
security definer
set search_path = public
as $$
declare
  v_owner uuid := auth.uid();
  r jsonb;
  v_amount numeric;
  v_date date;
  v_text text;
  v_merch text;
  v_key text;
  v_cat uuid;
  v_uses int;
  v_match uuid;
  v_new int := 0;
  v_got int;
  v_vs text;
  v_debt uuid;
  v_name text;
  v_lang text;
begin
  if not exists (select 1 from accounts where id = p_account_id and owner_id = v_owner) then
    raise exception 'account not found';
  end if;
  select language into v_lang from profile where id = v_owner;
  if jsonb_typeof(p_rows) <> 'array' or jsonb_array_length(p_rows) > 2000 then
    raise exception 'bad rows';
  end if;

  if p_batch is not null then
    if exists (select 1 from bank_import_batches where id = p_batch and owner_id <> v_owner) then
      raise exception 'bad batch';
    end if;
    -- imports older than a week can no longer be undone
    delete from bank_import_batches where owner_id = v_owner and created_at < now() - interval '7 days';
    insert into bank_import_batches (id, owner_id, account_id) values (p_batch, v_owner, p_account_id) on conflict (id) do nothing;
  end if;

  for r in select * from jsonb_array_elements(p_rows) loop
    v_amount := round((r ->> 'amount')::numeric, 2);
    v_date := (r ->> 'date')::date;
    continue when v_amount is null or v_amount = 0 or v_date is null or coalesce(r ->> 'id', '') = '';

    -- same cleanup as the Fio card-text fix (0018): drop "Nákup:" and trailing digits
    v_text := btrim(regexp_replace(coalesce(r ->> 'text', ''), '\s+', ' ', 'g'));
    v_merch := left(coalesce(nullif(btrim(regexp_replace(
                 regexp_replace(v_text, '^(Nákup|Nakup|Platba kartou|Online platba)\s*:\s*', '', 'i'),
                 '(\s+\d+)+$', '')), ''), 'Bank payment'), 80);
    select string_agg(w, ' ' order by o) into v_key
      from (select w, o from unnest(regexp_split_to_array(lower(v_merch), '[^[:alpha:]]+')) with ordinality as u(w, o)
            where w <> '' order by o limit 2) x;
    v_key := coalesce(v_key, '');

    v_cat := null;
    v_uses := null;
    if v_amount < 0 and v_key <> '' then
      select category_id, uses into v_cat, v_uses from bank_rules where owner_id = v_owner and match_key = v_key;
    end if;

    -- "Is this the one you entered?": a manual entry with the same amount within 3 days
    select t.id into v_match
      from transactions t
      where t.owner_id = v_owner and t.account_id = p_account_id and t.fio_movement_id is null
        and t.status = 'PAID'
        and t.type = case when v_amount < 0 then 'EXPENSE' else 'INCOME' end
        and t.amount = abs(v_amount)
        and abs(t.transaction_date - v_date) <= 3
        and not exists (select 1 from bank_transactions b where b.match_transaction_id = t.id and b.status = 'NEW')
      order by abs(t.transaction_date - v_date)
      limit 1;

    insert into bank_transactions
      (owner_id, account_id, movement_id, booked_date, amount, merchant, merchant_key, details, vs, kind,
       suggested_category_id, suggested_uses, match_transaction_id, import_batch_id)
    values
      (v_owner, p_account_id, left(r ->> 'id', 200), v_date, v_amount, v_merch, v_key,
       nullif(btrim(coalesce(r ->> 'details', '')), ''),
       left(nullif(btrim(coalesce(r ->> 'vs', '')), ''), 20),
       case when v_amount < 0 then 'EXPENSE' else 'INCOME' end,
       v_cat, v_uses, v_match, p_batch)
    on conflict (account_id, movement_id) do nothing;
    get diagnostics v_got = row_count;
    v_new := v_new + v_got;

    -- an incoming payment carrying a debt's variable symbol settles that debt, same as the Fio sync
    -- (underpayments are left for you to confirm by hand)
    v_vs := nullif(ltrim(btrim(coalesce(r ->> 'vs', '')), '0'), '');
    if v_got = 1 and v_amount > 0 and v_vs is not null then
      select d.id, d.owed_by_name into v_debt, v_name
        from debts d
        where d.owner_id = v_owner and d.target_account_id = p_account_id
          and d.status in ('OUTSTANDING', 'CLAIMED_PAID')
          and d.payment_vs = v_vs and v_amount >= d.amount - 0.001
          and not exists (select 1 from debts x where x.fio_movement_id = left(r ->> 'id', 200))
        limit 1;
      if v_debt is not null and fio_settle_debt(v_debt, left(r ->> 'id', 200),
           case when v_lang = 'cs' then 'Vyrovnáno' else 'Settled' end || ': ' || v_name || ' (import)') then
        update bank_transactions set status = 'DEBT', matched_debt_id = v_debt, decided_at = now()
          where account_id = p_account_id and movement_id = left(r ->> 'id', 200);
      end if;
    end if;
  end loop;
  if p_batch is not null then
    update bank_import_batches set row_count = (select count(*) from bank_transactions where import_batch_id = p_batch)
      where id = p_batch;
    delete from bank_import_batches where id = p_batch and row_count = 0;  -- nothing new: nothing to undo
  end if;
  return v_new;
end;
$$;
revoke all on function public.bank_import(uuid, jsonb, uuid) from public, anon;
grant execute on function public.bank_import(uuid, jsonb, uuid) to authenticated;


-- Undo one import. Returns { removed, kept, debts }.
create or replace function public.bank_import_undo(p_batch uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_owner uuid := auth.uid();
  d record;
  v_ids uuid[] := '{}';
  v_removed int;
  v_kept int;
  v_debts int := 0;
begin
  if not exists (select 1 from bank_import_batches where id = p_batch and owner_id = v_owner and undone_at is null) then
    raise exception 'import not found';
  end if;

  -- debts this import settled by variable symbol go back to open
  for d in
    select bt.id as bank_id, bt.matched_debt_id as debt_id, x.settlement_transaction_id as tx_id
      from bank_transactions bt
      join debts x on x.id = bt.matched_debt_id
      where bt.import_batch_id = p_batch and bt.owner_id = v_owner and bt.status = 'DEBT'
        and x.settled_via = 'FIO' and x.fio_movement_id = bt.movement_id and x.status = 'SETTLED'
  loop
    update debts
      set status = case when claimed_paid_at is not null then 'CLAIMED_PAID' else 'OUTSTANDING' end,
          settled_at = null, settlement_transaction_id = null, settled_via = null, fio_movement_id = null
      where id = d.debt_id;
    delete from transactions where id = d.tx_id and source = 'DEBT_SETTLEMENT' and owner_id = v_owner;
    v_ids := v_ids || d.bank_id;
    v_debts := v_debts + 1;
  end loop;

  delete from bank_transactions
    where import_batch_id = p_batch and owner_id = v_owner and (status in ('NEW', 'IGNORED') or id = any (v_ids));
  get diagnostics v_removed = row_count;
  select count(*) into v_kept from bank_transactions where import_batch_id = p_batch;

  if v_kept = 0 then
    delete from bank_import_batches where id = p_batch;
  else
    update bank_import_batches set undone_at = now() where id = p_batch;
  end if;
  return jsonb_build_object('removed', v_removed, 'kept', v_kept, 'debts', v_debts);
end;
$$;
revoke all on function public.bank_import_undo(uuid) from public, anon;
grant execute on function public.bank_import_undo(uuid) to authenticated;
