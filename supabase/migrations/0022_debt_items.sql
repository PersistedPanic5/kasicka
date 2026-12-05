-- Kasička — priced item lines on a debt (0022).
--
-- "What was this person billed for": a debt may carry any number of item lines
-- (title + price). When it has at least one, the debt's gross amount is the sum
-- of its lines (minus reciprocated expenses → debts.amount, as before), so the
-- QR / Fio matching / bill totals keep using one number maintained here, in the
-- database. A debt with no lines works exactly as before (free-text `details`
-- plus one typed amount). The public link gets the lines as `lines`.

create table public.debt_items (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references auth.users (id) on delete cascade,
  debt_id uuid not null references public.debts (id) on delete cascade,
  title text not null,
  amount numeric(12, 2) not null check (amount > 0),
  sort int not null default 0,
  created_at timestamptz not null default now()
);
create index debt_items_debt_idx on public.debt_items (debt_id);

alter table public.debt_items enable row level security;
create policy "owner full access" on public.debt_items
  for all using (owner_id = auth.uid())
  with check (owner_id = auth.uid()
    and exists (select 1 from public.debts d where d.id = debt_id and d.owner_id = auth.uid()));

-- gross = sum of lines (when there are any), net = gross − reciprocated expenses.
create or replace function public.recalc_debt_amount(p_debt uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  d debts%rowtype;
  v_off numeric;
  v_items numeric;
  v_n int;
  v_base numeric;
  v_open boolean;
begin
  select * into d from debts where id = p_debt for update;
  if not found then
    return; -- the debt itself is being deleted
  end if;
  select coalesce(sum(amount), 0) into v_off from debt_offsets where debt_id = p_debt;
  select coalesce(sum(amount), 0), count(*) into v_items, v_n from debt_items where debt_id = p_debt;
  if v_off = 0 and v_n = 0 then
    if d.base_amount is not null then
      update debts set amount = base_amount, base_amount = null where id = p_debt;
    end if;
    return;
  end if;
  v_open := d.status in ('OUTSTANDING', 'CLAIMED_PAID')
    or (d.status = 'MERGED' and exists (
         select 1 from debts p
          where p.share_token = d.merged_into_token and p.breakdown and p.status in ('OUTSTANDING', 'CLAIMED_PAID')));
  if not v_open then
    raise exception 'this debt is already closed' using errcode = 'P0001';
  end if;
  v_base := case when v_n > 0 then v_items else coalesce(d.base_amount, d.amount) end;
  if v_base - v_off <= 0 then
    raise exception 'reciprocated expenses would cancel the whole debt' using errcode = 'P0001';
  end if;
  update debts
     set base_amount = case when v_off > 0 then v_base end,
         amount = v_base - v_off
   where id = p_debt;
end;
$$;
revoke all on function public.recalc_debt_amount(uuid) from public, anon, authenticated;

-- Same trigger function as for offsets: it only needs old/new.debt_id.
create trigger debt_items_changed
  after insert or update or delete on public.debt_items
  for each row execute function public.debt_offsets_changed();

create or replace function public._debt_items(p_debt uuid)
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(jsonb_agg(jsonb_build_object('title', i.title, 'amount', i.amount)
                            order by i.sort, i.created_at, i.id), '[]'::jsonb)
  from debt_items i where i.debt_id = p_debt;
$$;
revoke all on function public._debt_items(uuid) from public, anon, authenticated;

-- get_debt_bill(): 0020's version + `lines` on the shown debt and on each bill item.
create or replace function public.get_debt_bill(p_token text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  a debts%rowtype;
  h debts%rowtype;
  n debts%rowtype;
  v_hops int := 0;
  v_token text;
  v_status text;
  v_next text;
begin
  select * into a from debts where share_token = p_token;
  if not found then
    return null;
  end if;

  if a.status = 'MERGED' then
    v_token := a.merged_into_token;
    while v_token is not null and v_hops < 20 loop
      select d.status, d.merged_into_token into v_status, v_next from debts d where d.share_token = v_token;
      exit when not found or v_status is distinct from 'MERGED';
      v_token := v_next;
      v_hops := v_hops + 1;
    end loop;
    return jsonb_build_object('status', 'MERGED', 'merged_into_token', v_token);
  end if;

  h := a;
  if a.status = 'SETTLED' then
    select * into n from debts
      where owner_id = a.owner_id
        and lower(btrim(owed_by_name)) = lower(btrim(a.owed_by_name))
        and status in ('OUTSTANDING', 'CLAIMED_PAID')
        and created_at > a.created_at
      order by created_at
      limit 1;
    if found then
      h := n;
    end if;
  end if;

  return (
    select jsonb_build_object(
      'status', h.status,
      'token', h.share_token,
      'continued', h.id <> a.id,
      'amount', h.amount,
      'base_amount', h.base_amount,
      'breakdown', h.breakdown,
      'description', coalesce(h.message, t.note, c.name, 'Kasička'),
      'details', h.details,
      'date', coalesce(t.transaction_date, (h.created_at at time zone 'Europe/Prague')::date),
      'target_account_prefix', ac.account_prefix,
      'target_account_number', ac.account_number,
      'target_bank_code', ac.bank_code,
      'fio_enabled', f.fio,
      'variable_symbol', case when f.fio then h.payment_vs end,
      'settled_automatically', coalesce(h.settled_via = 'FIO', false),
      'offsets', public._debt_offsets(h.id),
      'files', public._debt_files(h.id),
      'lines', public._debt_items(h.id),
      'items', case when h.breakdown then coalesce((
          select jsonb_agg(jsonb_build_object(
              'title', coalesce(ch.message, ct.note, cc.name, 'Kasička'),
              'amount', ch.amount,
              'base_amount', ch.base_amount,
              'details', ch.details,
              'date', coalesce(ct.transaction_date, (ch.created_at at time zone 'Europe/Prague')::date),
              'offsets', public._debt_offsets(ch.id),
              'files', public._debt_files(ch.id),
              'lines', public._debt_items(ch.id)
            ) order by ch.created_at, ch.id)
          from debts ch
          left join transactions ct on ct.id = ch.transaction_id
          left join categories cc on cc.id = ct.category_id
          where ch.merged_into_token = h.share_token and ch.status = 'MERGED'
        ), '[]'::jsonb) else '[]'::jsonb end,
      'past', coalesce((
          select jsonb_agg(jsonb_build_object(
              'amount', s.amount,
              'paid_on', (s.settled_at at time zone 'Europe/Prague')::date,
              'title', coalesce(s.message, st.note, sc.name)
            ) order by s.settled_at desc)
          from (
            select * from debts
            where owner_id = h.owner_id
              and lower(btrim(owed_by_name)) = lower(btrim(h.owed_by_name))
              and status = 'SETTLED' and id <> h.id and settled_at is not null
            order by settled_at desc limit 50
          ) s
          left join transactions st on st.id = s.transaction_id
          left join categories sc on sc.id = st.category_id
        ), '[]'::jsonb)
    )
    from (select 1) one
    left join transactions t on t.id = h.transaction_id
    left join categories c on c.id = t.category_id
    join accounts ac on ac.id = h.target_account_id
    cross join lateral (
      select ac.bank_provider = 'FIO'
             and exists (select 1 from account_secrets s2 where s2.account_id = ac.id) as fio
    ) f
  );
end;
$$;
grant execute on function public.get_debt_bill(text) to anon;
