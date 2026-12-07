-- Kasička — overwrite already imported rows (claude/bank-file-import-plan-v1.md).
-- An import that finds a row with the SAME bank id but another amount or date (say, the sign was
-- wrong the first time) asks you: overwrite or ignore. "Overwrite" calls this function.
-- Only rows still waiting (NEW) or ignored are changed — a row you already saved has a real
-- transaction behind it, so it is left alone (the app says so).
-- p_rows: [{ id, date, amount (signed, CZK), text, details }] — same shape as bank_import.
-- Returns how many rows were changed.
create or replace function public.bank_import_overwrite(p_account_id uuid, p_rows jsonb)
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
  v_n int := 0;
  v_got int;
begin
  if not exists (select 1 from accounts where id = p_account_id and owner_id = v_owner) then
    raise exception 'account not found';
  end if;
  if jsonb_typeof(p_rows) <> 'array' or jsonb_array_length(p_rows) > 2000 then
    raise exception 'bad rows';
  end if;

  for r in select * from jsonb_array_elements(p_rows) loop
    v_amount := round((r ->> 'amount')::numeric, 2);
    v_date := (r ->> 'date')::date;
    continue when v_amount is null or v_amount = 0 or v_date is null or coalesce(r ->> 'id', '') = '';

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

    update bank_transactions
      set booked_date = v_date,
          amount = v_amount,
          merchant = v_merch,
          merchant_key = v_key,
          details = coalesce(nullif(btrim(coalesce(r ->> 'details', '')), ''), details),
          kind = case when kind in ('EXPENSE', 'INCOME') then (case when v_amount < 0 then 'EXPENSE' else 'INCOME' end) else kind end,
          suggested_category_id = v_cat,
          suggested_uses = v_uses,
          match_transaction_id = v_match
      where owner_id = v_owner and account_id = p_account_id
        and movement_id = left(r ->> 'id', 200)
        and status in ('NEW', 'IGNORED');
    get diagnostics v_got = row_count;
    v_n := v_n + v_got;
  end loop;
  return v_n;
end;
$$;
revoke all on function public.bank_import_overwrite(uuid, jsonb) from public, anon;
grant execute on function public.bank_import_overwrite(uuid, jsonb) to authenticated;
