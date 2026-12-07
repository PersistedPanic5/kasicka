-- Kasička — bank file import: variable symbol + automatic debt settlement.
-- Replaces bank_import (0024). New per row: `vs`. An incoming row whose VS equals an open
-- debt's payment_vs (target account = the imported account) and pays at least its amount
-- settles that debt and is filed as DEBT — exactly what the Fio sync does for Fio accounts.
-- Group-bill symbols are not matched from a file (use the Fio sync for those).
-- Safe to run whether or not 0024 ran before (it only needs the function from 0024).

create or replace function public.bank_import(p_account_id uuid, p_rows jsonb)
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
       suggested_category_id, suggested_uses, match_transaction_id)
    values
      (v_owner, p_account_id, left(r ->> 'id', 200), v_date, v_amount, v_merch, v_key,
       nullif(btrim(coalesce(r ->> 'details', '')), ''),
       left(nullif(btrim(coalesce(r ->> 'vs', '')), ''), 20),
       case when v_amount < 0 then 'EXPENSE' else 'INCOME' end,
       v_cat, v_uses, v_match)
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
  return v_new;
end;
$$;
revoke all on function public.bank_import(uuid, jsonb) from public, anon;
grant execute on function public.bank_import(uuid, jsonb) to authenticated;
