-- Session identity. Every function here derives identity from the JWT claims of the
-- current request (auth.uid(), auth.jwt()) and verifies it against membership.
-- Nothing here accepts an actor or tenant as a parameter.
set role ledger_owner;

-- The tenant the JWT claims, or null if the claim is missing or malformed.
create or replace function app.jwt_tenant() returns uuid
language plpgsql stable set search_path = pg_catalog, public, pg_temp as $$
begin
  return nullif(auth.jwt() ->> 'tenant_id', '')::uuid;
exception when others then
  return null;
end $$;

-- The caller's verified membership: right user, claimed tenant, active, and MFA (aal2)
-- for people. Machine logins (role 'service') cannot do MFA and are exempt.
create or replace function app.current_member() returns public.membership
language sql stable security definer set search_path = pg_catalog, public, pg_temp as $$
  select m.* from public.membership m
   where m.user_id = auth.uid()
     and m.tenant_id = app.jwt_tenant()
     and m.active
     and (m.role = 'service' or coalesce(auth.jwt() ->> 'aal', '') = 'aal2')
$$;

create or replace function app.current_tenant() returns uuid
language sql stable security definer set search_path = pg_catalog, public, pg_temp as $$
  select (app.current_member()).tenant_id
$$;

-- The caller's principal (the actor that gets recorded on entries and audit events).
create or replace function app.current_principal() returns uuid
language sql stable security definer set search_path = pg_catalog, public, pg_temp as $$
  select p.id from public.principal p
   where p.tenant_id = app.current_tenant() and p.auth_user_id = auth.uid()
$$;

create or replace function app.has_role(variadic p_roles text[]) returns boolean
language sql stable security definer set search_path = pg_catalog, public, pg_temp as $$
  select coalesce((app.current_member()).role = any(p_roles), false)
$$;

-- null = all locations (only meaningful together with a non-null current_tenant()).
create or replace function app.allowed_locations() returns uuid[]
language sql stable security definer set search_path = pg_catalog, public, pg_temp as $$
  select (app.current_member()).location_ids
$$;

-- Does everything that cites this source document sit inside the caller's locations? Counts posted
-- entries and pending drafts; a rejected draft says nothing about where a document belongs. Reversed
-- entries and their reversals count only when nothing else cites the document, so correcting an entry
-- posted to the wrong location moves its document too. null = nothing cites it yet.
-- Runs as the owner because RLS would hide the very lines (another store's) that make the answer false.
create or replace function app.document_in_scope(p_doc uuid) returns boolean
language sql stable security definer set search_path = pg_catalog, public, pg_temp as $$
  with me as materialized (select app.current_tenant() tenant, app.allowed_locations() locs),
  cited_at as (
    select l.location_id,
           e.reverses_id is null and not exists (select 1 from ledger.journal_entry r where r.reverses_id = e.id) live
      from me join ledger.entry_evidence v on v.source_document_id = p_doc and v.tenant_id = me.tenant
      join ledger.journal_entry e on e.id = v.entry_id
      join ledger.journal_line l on l.entry_id = v.entry_id
    union all
    select (l->>'location_id')::uuid, true
      from me join ledger.je_draft d on d.tenant_id = me.tenant and d.state = 'pending'
      cross join lateral jsonb_array_elements(d.payload->'lines') l
     where exists (select 1 from jsonb_array_elements_text(
                     case when jsonb_typeof(d.payload->'evidence_ids') = 'array' then d.payload->'evidence_ids' else '[]' end) x
                    -- drafts keep the id as typed; Postgres reads uuids in any case, with braces or no hyphens
                    where translate(lower(x), '{}-', '') = replace(p_doc::text, '-', ''))),
  checked as (select c.live, me.locs is null or c.location_id = any(me.locs) ok from cited_at c cross join me)
  select coalesce(bool_and(ok) filter (where live), bool_and(ok)) from checked
$$;

-- Sign-up: the signed-in (MFA) user creates a tenant and becomes its owner and first principal.
create or replace function app.create_tenant(p_name text, p_display_name text default null) returns uuid
language plpgsql security definer set search_path = pg_catalog, public, pg_temp as $$
declare
  v_uid uuid := auth.uid();
  v_tenant uuid;
  v_principal uuid;
begin
  if v_uid is null then
    raise exception 'NOT_AUTHENTICATED: sign in first';
  end if;
  if coalesce(auth.jwt() ->> 'aal', '') <> 'aal2' then
    raise exception 'MFA_REQUIRED: complete multi-factor sign-in first';
  end if;
  if coalesce(trim(p_name), '') = '' then
    raise exception 'MISSING_FIELD: tenant name is required';
  end if;
  insert into public.tenant (name) values (p_name) returning id into v_tenant;
  insert into public.membership (user_id, tenant_id, role) values (v_uid, v_tenant, 'owner');
  insert into public.principal (tenant_id, kind, name, auth_user_id)
       values (v_tenant, 'user', coalesce(p_display_name, 'Owner'), v_uid) returning id into v_principal;
  perform audit.append(v_tenant, 'user', v_principal, 'tenant.create', 'tenant', v_tenant,
                       jsonb_build_object('name', p_name));
  return v_tenant;
end $$;

reset role;
