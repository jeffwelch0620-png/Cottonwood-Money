-- Source documents follow the reader's location scope (rule: app.document_in_scope, applied in
-- db/functions/90_rls.sql). A document has no location of its own; it takes the locations of the
-- entries and pending drafts that cite it. Until something cites it, only its uploader and members
-- who see every location can read it, so the uploader is recorded here.
-- (0016 is the agent runtime; the two migrations are independent and apply in either order.)
alter table source_document add column uploaded_by uuid;
alter table source_document add foreign key (tenant_id, uploaded_by) references principal (tenant_id, id);

-- Always the session principal (null for a login without one), never what the caller sent.
create function source_document_uploader() returns trigger language plpgsql as $$
begin
  new.uploaded_by := app.current_principal();
  return new;
end $$;
create trigger sd_uploader before insert on source_document
  for each row execute function source_document_uploader();

-- "What cites this document?" The primary key leads with entry_id.
set role ledger_owner;
create index entry_evidence_document_idx on ledger.entry_evidence (source_document_id);
reset role;
