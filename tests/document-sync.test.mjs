import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { onRequest as authenticate } from "../functions/api/_middleware.js";
import { createSession } from "../functions/_shared/auth.js";
import { onRequestGet, onRequestPost, onRequestPut, onRequestDelete } from "../functions/api/docs.js";

const schema = readFileSync(new URL("../schema.sql", import.meta.url), "utf8");
const fixture = (id, overrides = {}) => ({
  id, type: "quotation", number: "EXAMPLE-1", customer: "Sample customer",
  items: [{description:"Example item", qty:1, rate:10}],
  savedAt: "2026-01-01T00:00:00.000Z", ...overrides,
});
const handlers = {GET:onRequestGet, POST:onRequestPost, PUT:onRequestPut, DELETE:onRequestDelete};
function workspace(t, shardCount = 1) {
  const raw = Array.from({length:shardCount}, () => new DatabaseSync(":memory:"));
  for (const db of raw) db.exec(schema);
  t.after(() => raw.forEach(db => db.close()));
  const bindings = raw.map(db => ({
    prepare(query) {
      const stmt = db.prepare(query);
      const bound = (...args) => ({
        first: async () => stmt.get(...args) ?? null,
        all: async () => ({results:stmt.all(...args)}),
        run: async () => ({meta:{changes:stmt.run(...args).changes}}),
      });
      return {...bound(), bind:bound};
    },
  }));
  const env = shardCount === 1 ? {DB:bindings[0]} :
    Object.fromEntries(bindings.map((binding, index) => ["DB_"+(index+1), binding]));
  const call = (method, body, {version="2", id, query=""} = {}) => handlers[method]({
    env,
    request:new Request("https://example.test/api/docs"+(id ? "?id="+encodeURIComponent(id) : query), {
      method, headers:version ? {"X-SLV-Documents-Version":version} : {},
      ...(body === undefined ? {} : {body:JSON.stringify(body)}),
    }),
  });
  const list = async () => (await (await call("GET")).json()).documents;
  return {raw, call, list, env};
}

test("outdated tabs cannot load the import-triggering list or change shared records", async t => {
  const {call, list} = workspace(t);
  const kept = fixture("fictional-kept");
  assert.equal((await call("POST", kept)).status, 200);
  for (const method of Object.keys(handlers)) {
    const body = ["POST","PUT"].includes(method) ? fixture("fictional-deleted") : undefined;
    const result = await call(method, body, {version:null});
    assert.equal(result.status, 409);
    assert.match((await result.json()).error, /copy any unsaved work.*reload/i);
  }
  assert.deepEqual(await list(), [kept]);
});

test("current clients can create, edit, read and delete across shards", async t => {
  const {call, list} = workspace(t, 10);
  const original = fixture("fictional-new");
  assert.equal((await call("POST", original)).status, 200);
  const edited = {...original, customer:"Sample revised"};
  assert.equal((await call("PUT", edited)).status, 200);
  assert.deepEqual(await list(), [edited]);
  assert.equal((await call("DELETE", undefined, {id:original.id})).status, 200);
  assert.equal((await call("PUT", original)).status, 409);
  assert.deepEqual(await list(), []);
  assert.equal((await call("POST", fixture("another-fictional-record"))).status, 200);
  assert.equal((await call("DELETE")).status, 200);
  assert.deepEqual(await list(), []);
});

test("create cannot overwrite an existing document outside recent history", async t => {
  const {raw, call, list} = workspace(t, 10);
  const kept = fixture("fictional-older");
  const insert = raw[9].prepare("INSERT INTO documents (id, number, type, customer, data, saved_at) VALUES (?, ?, ?, ?, ?, ?)");
  insert.run(kept.id, kept.number, kept.type, kept.customer, JSON.stringify(kept), kept.savedAt);
  for (let i=0; i<500; i++) {
    const later = fixture("fictional-"+i, {savedAt:"2026-06-01T00:00:00.000Z"});
    insert.run(later.id, later.number, later.type, later.customer, JSON.stringify(later), later.savedAt);
  }
  assert.equal((await list()).some(doc => doc.id === kept.id), false);
  assert.equal((await call("POST", {...kept, customer:"Sample stale copy"})).status, 409);
  assert.equal(raw[9].prepare("SELECT customer FROM documents WHERE id = ?").get(kept.id).customer, kept.customer);
});

test("parallel creates with the same identifier do not overwrite each other", async t => {
  const {call,list} = workspace(t);
  const first = fixture("fictional-same");
  const second = {...first, customer:"Sample conflicting"};
  const responses = await Promise.all([call("POST",first), call("POST",second)]);
  assert.deepEqual(responses.map(res => res.status).sort(), [200,409]);
  assert.deepEqual(await list(), [responses[0].status === 200 ? first : second]);
});


test("paged history reaches past 500 across ten shards with no gaps at tied dates", async t => {
  const {raw,call,list} = workspace(t,10);
  const date="2026-01-01T00:00:00.000Z";
  const all=[];
  for (let shard=0; shard<10; shard++) {
    const insert=raw[shard].prepare("INSERT INTO documents (id, number, type, customer, data, saved_at) VALUES (?, ?, ?, ?, ?, ?)");
    for (let i=0; i<53; i++) {
      const id="fictional-"+String(shard*53+i).padStart(3,"0");
      const d=fixture(id,{savedAt:i%2?date:"2026-07-01T09:00:00.000Z"});
      all.push(d);
      insert.run(id,d.number,d.type,d.customer,JSON.stringify(d),d.savedAt);
    }
  }
  assert.equal((await list()).length,500);
  let q="?history=paged", actual=[], pages=0;
  do {
    const response=await call("GET",undefined,{query:q});
    assert.equal(response.status,200);
    const {documents,nextCursor}=await response.json();
    actual.push(...documents);
    assert.ok(documents.length>0 && documents.length<=30);
    assert.ok(++pages<=18);
    q=nextCursor?"?history=paged&"+new URLSearchParams({beforeTime:nextCursor.savedAt,beforeId:nextCursor.id}):null
  } while (q);
  const cmp=(a,b)=>Buffer.compare(Buffer.from(b),Buffer.from(a));
  all.sort((a,b)=>cmp(a.savedAt,b.savedAt)||cmp(a.id,b.id));
  assert.deepEqual(actual.map(d=>d.id),all.map(d=>d.id));
  assert.equal(actual.length,530);
  assert.equal(pages,18);
  assert.equal((await call("GET",undefined,{query:"?history=paged&beforeId=missing-date"})).status,400);
});

test("the existing login middleware protects paged history", async t => {
 const {env}=workspace(t,10);
 env.SESSION_SECRET="fixture-only-secret";
 const url="https://example.test/api/docs?history=paged";
 const go=(cookie)=> {
  const request=new Request(url,{headers:{"X-SLV-Documents-Version":"2",...(cookie?{Cookie:cookie}:{})}});
  return authenticate({request,env,next:()=>onRequestGet({request,env})});
 };
 const anon=await go(null);
 assert.equal(anon.status,401);
 const cookie=(await createSession(env)).split(";")[0];
 const ok=await go(cookie);
 assert.equal(ok.status,200);
 assert.equal(ok.headers.get("Cache-Control"),"no-store");
 assert.deepEqual(await ok.json(),{documents:[],nextCursor:null});
});
