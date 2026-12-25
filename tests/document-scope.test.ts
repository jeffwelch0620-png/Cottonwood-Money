// Source documents, their storage records and import records follow the reader's location scope.
// Every check reads through the database with the app role and a JWT-claims session.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import pg from 'pg';
import { randomBytes } from 'node:crypto';
import { appClient, superClient, makeFixture, dsj, post, actAs, count, type Fixture } from './helpers.js';

let db: pg.Client;
let su: pg.Client;
let f: Fixture; // f.clerk is a bookkeeper limited to store A1; f.user2 (owner) and f.user1 see every store

beforeAll(async () => {
  db = await appClient();
  su = await superClient();
  f = await makeFixture(db);
});
afterAll(async () => {
  await db.end();
  await su.end();
});

/** Registers a stored file as `who`; returns its source document id. */
async function upload(who = f.user2): Promise<string> {
  await actAs(db, who);
  const { rows } = await db.query('select integration.register_evidence($1::jsonb) r', [JSON.stringify({
    doc_type: 'invoice', sha256: randomBytes(32).toString('hex'), size_bytes: 1, content_type: 'application/pdf',
    backend: 'memory', bucket: 'b', object_key: 'k', extracted: { total: '10.00' },
    retain_until: new Date(Date.now() + 8 * 365 * 86400_000).toISOString() })]);
  return rows[0].r.source_document_id;
}

const linesAt = (debitLoc: string, creditLoc = debitLoc) => [
  { account_id: f.acct.clearing, location_id: debitLoc, debit: '10' },
  { account_id: f.acct.sales, location_id: creditLoc, credit: '10' },
];
const cite = (doc: string, debitLoc: string, creditLoc?: string) =>
  post(db, dsj(f, { evidence_ids: [doc], lines: linesAt(debitLoc, creditLoc) }));

/** Proposes a draft citing `doc` at `loc` as the controller; returns the draft id. */
async function propose(doc: string, loc: string): Promise<string> {
  await actAs(db, f.user1);
  const { rows } = await db.query('select ledger.propose_entry($1::jsonb) id', [JSON.stringify({
    tenant_id: f.tenant, entity_id: f.entityA, entry_date: '2026-11-20', source_type: 'ap_bill',
    evidence_ids: [doc], lines: linesAt(loc) })]);
  return rows[0].id;
}

/** Reverses an entry: the controller requests, the owner approves. */
async function reverse(entry: string) {
  await actAs(db, f.user1);
  const { rows } = await db.query('select ledger.request_reversal($1::jsonb) id', [JSON.stringify({ entry_id: entry })]);
  await actAs(db, f.user2);
  await db.query('select ledger.approve_draft($1)', [rows[0].id]);
}

/** Which of the two records of a document `who` can read. */
async function seenBy(who: string, doc: string) {
  await actAs(db, who);
  return {
    document: (await count(db, 'select count(*) n from source_document where id = $1', [doc])) === 1,
    stored: (await count(db, 'select count(*) n from integration.evidence_object where source_document_id = $1', [doc])) === 1,
  };
}
const YES = { document: true, stored: true };
const NO = { document: false, stored: false };

describe('source documents follow the stores of the entries that cite them', () => {
  it("a store-limited member reads their store's documents and no other store's", async () => {
    const mine = await upload();
    const other = await upload();
    await cite(mine, f.locA1);
    await cite(other, f.locA2);
    expect(await seenBy(f.clerk, mine)).toEqual(YES);
    expect(await seenBy(f.clerk, other)).toEqual(NO);
    for (const doc of [mine, other]) expect(await seenBy(f.user1, doc)).toEqual(YES);
  });

  it('a document that also covers another store is hidden, whether in one entry or two', async () => {
    const oneEntry = await upload();
    await cite(oneEntry, f.locA1, f.locA2);
    expect(await seenBy(f.clerk, oneEntry)).toEqual(NO);
    const twoEntries = await upload();
    await cite(twoEntries, f.locA1);
    expect(await seenBy(f.clerk, twoEntries)).toEqual(YES);
    await cite(twoEntries, f.locA2);
    expect(await seenBy(f.clerk, twoEntries)).toEqual(NO);
  });

  it('a document nothing cites yet is hidden, except from the member who uploaded it', async () => {
    expect(await seenBy(f.clerk, await upload(f.user2))).toEqual(NO);
    const own = await upload(f.clerk);
    expect(await seenBy(f.clerk, own)).toEqual(YES);
    await cite(own, f.locA2); // it turned out to be another store's
    expect(await seenBy(f.clerk, own)).toEqual(NO);
    expect(await seenBy(f.user1, own)).toEqual(YES);
  });

  it('the uploader is the session principal, whatever the insert says', async () => {
    await actAs(db, f.clerk);
    const { rows } = await db.query(
      `insert into source_document (tenant_id, doc_type, storage_uri, sha256, uploaded_by)
       values ($1, 'invoice', 's3://b/k', $2, $3) returning id, uploaded_by`, [f.tenant, randomBytes(32), f.user2]);
    expect(rows[0].uploaded_by).toBe(f.clerk);
  });

  it('a reviewer can read the evidence of a pending draft for their store', async () => {
    const mine = await upload();
    const other = await upload();
    await propose(mine, f.locA1);
    await propose(other, f.locA2);
    expect(await seenBy(f.clerk, mine)).toEqual(YES);
    expect(await seenBy(f.clerk, other)).toEqual(NO);
  });

  it("a draft pending for another store hides the document, however the draft spells its id; a rejected one doesn't", async () => {
    const doc = await upload();
    await cite(doc, f.locA1);
    const wrongStore = await propose(`{${doc.toUpperCase()}}`, f.locA2);
    expect(await seenBy(f.clerk, doc)).toEqual(NO);
    await actAs(db, f.user2);
    await db.query(`select ledger.reject_draft($1, 'wrong store')`, [wrongStore]);
    expect(await seenBy(f.clerk, doc)).toEqual(YES);
  });

  it("the entry viewer leaves out documents outside the reader's stores and says how many", async () => {
    const mine = await upload();
    const shared = await upload();
    const e1 = await cite(mine, f.locA1);
    const e2 = await cite(shared, f.locA1, f.locA2);
    const evidence = async (who: string, entry: string) => {
      await actAs(db, who);
      const d = (await db.query('select ledger.entry_detail($1) d', [entry])).rows[0].d;
      return { shown: d.evidence.map((x: { id: string }) => x.id), hidden: d.evidence_hidden };
    };
    expect(await evidence(f.clerk, e1.id)).toEqual({ shown: [mine], hidden: 0 });
    expect(await evidence(f.clerk, e2.id)).toEqual({ shown: [], hidden: 1 });
    expect(await evidence(f.user1, e2.id)).toEqual({ shown: [shared], hidden: 0 });
  });

  it('after a wrong-store entry is reversed and posted to the right store, the document follows it', async () => {
    const doc = await upload();
    const wrong = await cite(doc, f.locA2);
    await reverse(wrong.id);
    expect(await seenBy(f.clerk, doc)).toEqual(NO); // only the reversed entry cites it: still the other store's
    const right = await cite(doc, f.locA1);
    expect(await seenBy(f.clerk, doc)).toEqual(YES);
    await reverse(right.id);
    await cite(doc, f.locA2);
    expect(await seenBy(f.clerk, doc)).toEqual(NO);
  });

  it("reversing an entry doesn't take its document away from its own store", async () => {
    const doc = await upload();
    await reverse((await cite(doc, f.locA1)).id);
    expect(await seenBy(f.clerk, doc)).toEqual(YES);
  });

  it("the citations themselves don't reveal another store's document ids", async () => {
    const mine = await upload();
    const other = await upload();
    await cite(mine, f.locA1);
    await cite(other, f.locA2);
    const cited = async (who: string) => {
      await actAs(db, who);
      return count(db, 'select count(*) n from ledger.entry_evidence where source_document_id = any($1)', [[mine, other]]);
    };
    expect(await cited(f.clerk)).toBe(1);
    expect(await cited(f.user1)).toBe(2);
  });

  it('a malformed evidence list in a pending draft does not break reading documents', async () => {
    const doc = await upload();
    await cite(doc, f.locA1);
    await actAs(db, f.user1);
    await db.query('select ledger.propose_entry($1::jsonb)', [JSON.stringify({
      tenant_id: f.tenant, entity_id: f.entityA, entry_date: '2026-11-20', source_type: 'ap_bill',
      evidence_ids: 'not a list', lines: linesAt(f.locA2) })]);
    expect(await seenBy(f.clerk, doc)).toEqual(YES);
  });
});

describe('import records', () => {
  it('sync runs, jobs and job attempts are readable only by members who see every store', async () => {
    await actAs(db, f.user2);
    const connector = (await db.query('select integration.create_connector($1::jsonb) id', [JSON.stringify({
      kind: 'sample_pos', name: 'Scope POS', entity_id: f.entityA, run_as: f.integration, config: {} })])).rows[0].id;
    const job = (await db.query(`select integration.request_sync($1, '2026-11-20') id`, [connector])).rows[0].id;
    await su.query('begin');
    await su.query('set local role worker_role');
    for (;;) { // other files may have left jobs behind; fail each until we have held ours
      const got = (await su.query(`select job_id from integration.claim_job('scope-test', 60)`)).rows[0];
      if (!got) throw new Error('job not claimable');
      await su.query(`select integration.fail_job($1, 'scope-test', 'UNBALANCED: debits 10 <> credits 9', 3600)`, [got.job_id]);
      if (got.job_id === job) break;
    }
    await su.query('commit');
    await actAs(db, f.integration);
    await db.query(`select integration.start_sync_run($1, '2026-11-20')`, [connector]);

    const seen = async (who: string) => {
      await actAs(db, who);
      return {
        runs: await count(db, 'select count(*) n from integration.sync_run where connector_id = $1', [connector]),
        jobs: await count(db, 'select count(*) n from integration.job where id = $1', [job]),
        attempts: await count(db, 'select count(*) n from integration.job_attempt where job_id = $1', [job]),
      };
    };
    expect(await seen(f.user1)).toEqual({ runs: 1, jobs: 1, attempts: 1 });
    expect(await seen(f.clerk)).toEqual({ runs: 0, jobs: 0, attempts: 0 });
  });
});
