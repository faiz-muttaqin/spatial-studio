// Disposable research harness. No production data, auth or migrations.
import { DatabaseSync } from 'node:sqlite'
import { randomBytes, createHash, timingSafeEqual } from 'node:crypto'
export function open(path){
 const d=new DatabaseSync(path);d.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;')
 d.exec(`CREATE TABLE IF NOT EXISTS jobs(id TEXT PRIMARY KEY,state TEXT NOT NULL,lease_owner TEXT,lease_until INTEGER, fence INTEGER NOT NULL DEFAULT 0, result TEXT);
 CREATE TABLE IF NOT EXISTS caps(hash TEXT PRIMARY KEY,job TEXT NOT NULL REFERENCES jobs(id), action TEXT NOT NULL, expires INTEGER NOT NULL,revoked INTEGER NOT NULL DEFAULT 0);
 CREATE TABLE IF NOT EXISTS quota(id INTEGER PRIMARY KEY CHECK(id=1),used INTEGER NOT NULL,limit_bytes INTEGER NOT NULL);
 CREATE TABLE IF NOT EXISTS reservations(job TEXT PRIMARY KEY REFERENCES jobs(id),bytes INTEGER NOT NULL);
 INSERT OR IGNORE INTO quota VALUES(1,0,100);`);return d
}
function tx(d,f){d.exec('BEGIN IMMEDIATE');try{const x=f();d.exec('COMMIT');return x}catch(e){d.exec('ROLLBACK');throw e}}
export function makeJob(d,id,bytes){if(!Number.isSafeInteger(bytes)||bytes<=0)throw Error('invalid_size');return tx(d,()=>{
 const r=d.prepare('UPDATE quota SET used=used+? WHERE id=1 AND used+?<=limit_bytes').run(bytes,bytes)
 if(!r.changes)throw Error('quota')
 d.prepare("INSERT INTO jobs(id,state) VALUES(?,'uploading')").run(id)
 d.prepare('INSERT INTO reservations VALUES(?,?)').run(id,bytes)
})}
export function issue(d,job,action,expires){const raw=randomBytes(32).toString('base64url'),hash=createHash('sha256').update(raw).digest('hex');d.prepare('INSERT INTO caps(hash,job,action,expires) VALUES(?,?,?,?)').run(hash,job,action,expires);return raw}
export function authorize(d,raw,job,action,now){if(typeof raw!=='string'||raw.length!==43)return false;const hash=createHash('sha256').update(raw).digest('hex');const row=d.prepare('SELECT hash FROM caps WHERE hash=? AND job=? AND action=? AND expires>? AND revoked=0').get(hash,job,action,now);return !!row&&timingSafeEqual(Buffer.from(hash),Buffer.from(row.hash))}
export function revoke(d,raw){const hash=createHash('sha256').update(raw).digest('hex');return d.prepare('UPDATE caps SET revoked=1 WHERE hash=?').run(hash).changes}
export function rotate(d,old,job,action,now,expiry){return tx(d,()=>{if(!authorize(d,old,job,action,now))throw Error('unauthorized');revoke(d,old);return issue(d,job,action,expiry)})}
export function heartbeat(d,id,worker,fence,now,ttl){return d.prepare("UPDATE jobs SET lease_until=? WHERE id=? AND state='running' AND lease_owner=? AND fence=? AND lease_until>?").run(now+ttl,id,worker,fence,now).changes}
export function enqueue(d,id){return d.prepare("UPDATE jobs SET state='queued' WHERE id=? AND state='uploading'").run(id).changes}
export function claim(d,worker,now,ttl){return tx(d,()=>d.prepare(`UPDATE jobs SET state='running',lease_owner=?,lease_until=?,fence=fence+1 WHERE id=(SELECT id FROM jobs WHERE state='queued' OR (state='running' AND lease_until<=?) ORDER BY id LIMIT 1) RETURNING *`).get(worker,now+ttl,now))}
export function finish(d,id,worker,fence,now,result){return d.prepare("UPDATE jobs SET state='review',result=?,lease_owner=NULL,lease_until=NULL WHERE id=? AND state='running' AND lease_owner=? AND fence=? AND lease_until>?").run(result,id,worker,fence,now).changes}
export function cancel(d,id){return d.prepare("UPDATE jobs SET state=CASE WHEN state='running' THEN 'cancel_requested' ELSE 'cancelled' END,fence=fence+1,lease_owner=CASE WHEN state='running' THEN lease_owner ELSE NULL END,lease_until=CASE WHEN state='running' THEN lease_until ELSE NULL END WHERE id=? AND state IN ('uploading','queued','running')").run(id).changes}
export function acknowledgeStopped(d,id,worker,fence){return d.prepare("UPDATE jobs SET state='cancelled',lease_owner=NULL,lease_until=NULL WHERE id=? AND state='cancel_requested' AND lease_owner=? AND fence=?").run(id,worker,fence).changes}
export function cleanup(d,id){return tx(d,()=>{
 const job=d.prepare('SELECT state FROM jobs WHERE id=?').get(id)
 if(!job||!['cancelled','expired'].includes(job.state))return false
 const r=d.prepare('SELECT bytes FROM reservations WHERE job=?').get(id)
 d.prepare('DELETE FROM caps WHERE job=?').run(id);d.prepare('DELETE FROM reservations WHERE job=?').run(id);d.prepare('DELETE FROM jobs WHERE id=?').run(id)
 if(r)d.prepare('UPDATE quota SET used=used-? WHERE id=1').run(r.bytes)
 return true
})}
