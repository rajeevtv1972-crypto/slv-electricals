import { json } from "../_shared/auth.js";

// DB_1 ... DB_10 form one logical store. DB is supported as a legacy alias for DB_1.
function databases(env) {
  const first = env.DB_1 || env.DB;
  const numbered = [first, env.DB_2, env.DB_3, env.DB_4, env.DB_5, env.DB_6, env.DB_7, env.DB_8, env.DB_9, env.DB_10];
  const hasAdditionalBinding = !!env.DB_1 || [env.DB_2, env.DB_3, env.DB_4, env.DB_5, env.DB_6, env.DB_7, env.DB_8, env.DB_9, env.DB_10].some(Boolean);
  if (numbered.every(Boolean)) return numbered;
  if (!hasAdditionalBinding && env.DB) return [env.DB];
  return null;
}
function requireCurrentClient(request) {
  // Old tabs treated a recent-history response as an import trigger and rewrote their local backup.
  if (request.headers.get("X-SLV-Documents-Version") === "2") return null;
  return json({error:"This tab is using an older version. Copy any unsaved work, then reload the page before using shared documents."}, 409);
}
function parseRow(row) {
  try { const d = JSON.parse(row.data); return {...d, id:row.id, savedAt:row.saved_at || d.savedAt}; }
  catch { return null; }
}
function shardFor(id, count) {
  let hash = 2166136261;
  for (const ch of String(id)) { hash ^= ch.charCodeAt(0); hash = Math.imul(hash, 16777619); }
  return (hash >>> 0) % count;
}
async function findExistingShard(dbs, id) {
  for (const db of dbs) {
    const row = await db.prepare("SELECT id FROM documents WHERE id = ? LIMIT 1").bind(String(id)).first();
    if (row) return db;
  }
  return null;
}
async function save(env, doc, editing) {
  const dbs = databases(env);
  if (!dbs) return json({error:"D1 storage is not fully configured. Bind DB_1 through DB_10 to the ten SLV databases, then redeploy."}, 503);
  if (!doc || typeof doc !== "object" || !doc.id || !doc.number || !doc.customer || !Array.isArray(doc.items)) {
    return json({error:"Document is missing required fields."}, 400);
  }
  const serialized = JSON.stringify(doc);
  if (serialized.length > 900000) return json({error:"Document is too large."}, 413);
  const savedAt = doc.savedAt || new Date().toISOString();
  const id = String(doc.id);
  const existingDb = await findExistingShard(dbs, id);
  const values = [String(doc.number), String(doc.type || "quotation"), String(doc.customer), String(doc.date || ""), Number(doc.totals?.total || 0), serialized, savedAt];
  if (editing) {
    const missing = () => json({error:"This document no longer exists in shared history. Your changes were not saved."}, 409);
    if (!existingDb) return missing();
    const result = await existingDb.prepare("UPDATE documents SET number=?, type=?, customer=?, doc_date=?, total=?, data=?, saved_at=? WHERE id=?")
      .bind(...values, id).run();
    if (!result.meta.changes) return missing();
  } else {
    const duplicate = () => json({error:"This document already exists in shared history. No saved document was overwritten."}, 409);
    if (existingDb) return duplicate();
    const target = dbs[shardFor(id, dbs.length)];
    const result = await target.prepare("INSERT INTO documents (id, number, type, customer, doc_date, total, data, saved_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING")
      .bind(id, ...values).run();
    if (!result.meta.changes) return duplicate();
  }
  return json({ok:true, id:String(doc.id), savedAt});
}
const HISTORY_PAGE_SIZE = 30;
const utf8 = new TextEncoder();
function compareBinary(left, right) {
  const a = utf8.encode(left), b = utf8.encode(right);
  for (let i=0; i<Math.min(a.length,b.length); i++) if (a[i] !== b[i]) return a[i]-b[i];
  return a.length-b.length;
}
async function historyPage(dbs, params) {
  const beforeTime = params.get("beforeTime"), beforeId = params.get("beforeId");
  const past = beforeTime !== null || beforeId !== null;
  if (past && (!beforeTime || beforeTime.length > 128 || !beforeId || beforeId.length > 512)) {
    return json({error:"Invalid history position. Reload recent documents and try again."},400);
  }
  const max = HISTORY_PAGE_SIZE + 1;
  // Merge in the same order as SQLite's BINARY text collation. saved_at may be shared by many records.
  const sort = " ORDER BY saved_at DESC, id DESC LIMIT ?";
  const where = past ? " WHERE (saved_at,id) < (?,?)" : "";
  const args = past ? [beforeTime,beforeId,max] : [max];
  const batches = await Promise.all(dbs.map(db => db.prepare("SELECT id, saved_at FROM documents"+where+sort).bind(...args).all()));
  const candidates = batches.flatMap(({results},shard) => (results || []).map(row => ({...row,shard})))
    .sort((a,b) => compareBinary(b.saved_at,a.saved_at) || compareBinary(b.id,a.id));
  const page = candidates.slice(0,HISTORY_PAGE_SIZE);
  const wanted = dbs.map(() => []);
  page.forEach(row => wanted[row.shard].push(row.id));
  const rows = await Promise.all(wanted.map(async (ids,shard) => {
    if (!ids.length) return new Map();
    const {results} = await dbs[shard].prepare("SELECT id, data, saved_at FROM documents WHERE id IN ("+ids.map(()=>"?").join(",")+")")
      .bind(...ids).all();
    return new Map((results || []).map(row => [row.id,parseRow(row)]));
  }));
  const documents = page.map(row => rows[row.shard].get(row.id)).filter(Boolean);
  const last = page.at(-1);
  const nextCursor = candidates.length > HISTORY_PAGE_SIZE ? {savedAt:last.saved_at,id:last.id} : null;
  return json({documents,nextCursor});
}
export async function onRequestGet({request, env}) {
  const outdated = requireCurrentClient(request);
  if (outdated) return outdated;
  const dbs = databases(env);
  if (!dbs) return json({error:"D1 storage is not fully configured. Bind DB_1 through DB_10 to the ten SLV databases, then redeploy."}, 503);
  try {
    const params = new URL(request.url).searchParams;
    if (params.get("history") === "paged") return await historyPage(dbs,params);
    const batches = await Promise.all(dbs.map(db => db.prepare("SELECT id, data, saved_at FROM documents ORDER BY saved_at DESC LIMIT 500").all()));
    const documents = batches.flatMap(result => (result.results || []).map(parseRow).filter(Boolean))
      .sort((a,b) => String(b.savedAt || "").localeCompare(String(a.savedAt || ""))).slice(0,500);
    return json({documents});
  } catch {
    return json({error:"Could not load saved documents. Check that schema.sql was run on every bound database."}, 500);
  }
}
export async function onRequestPost({request, env}) {
  const outdated = requireCurrentClient(request);
  if (outdated) return outdated;
  try { return await save(env, await request.json(), false); } catch { return json({error:"Could not save document. Check that schema.sql was run on every bound database."}, 500); }
}
export async function onRequestPut({request, env}) {
  const outdated = requireCurrentClient(request);
  if (outdated) return outdated;
  try { return await save(env, await request.json(), true); } catch { return json({error:"Could not update document. Check that schema.sql was run on every bound database."}, 500); }
}
export async function onRequestDelete({request, env}) {
  const outdated = requireCurrentClient(request);
  if (outdated) return outdated;
  const dbs = databases(env);
  if (!dbs) return json({error:"D1 storage is not fully configured. Bind DB_1 through DB_10 to the ten SLV databases, then redeploy."}, 503);
  try {
    const id = new URL(request.url).searchParams.get("id");
    if (id) {
      await Promise.all(dbs.map(db => db.prepare("DELETE FROM documents WHERE id = ?").bind(id).run()));
    } else {
      await Promise.all(dbs.map(db => db.prepare("DELETE FROM documents").run()));
    }
    return json({ok:true});
  } catch {
    return json({error:"Could not delete documents. Check that schema.sql was run on every bound database."}, 500);
  }
}
