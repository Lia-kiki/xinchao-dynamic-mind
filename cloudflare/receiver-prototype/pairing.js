import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { audit } from './schema.js';
import { mailboxDisplayName } from './discovery.js';
const sha = s => createHash('sha256').update(s).digest('hex');
const equal = (a,b) => typeof a === 'string' && typeof b === 'string' && a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const reply = (x,status=200) => Response.json(x,{status,headers:{'Cache-Control':'no-store'}});

export function pairingOperation(box, action, body, origin) {
  const sql = box.sql;
  if (action === 'pairing/start') {
    const token = randomBytes(32).toString('base64url'), now=Date.now();
    sql.exec('INSERT INTO pairing VALUES(1,?,?,NULL) ON CONFLICT(slot) DO UPDATE SET tokenHash=excluded.tokenHash,issued=excluded.issued,consumed=NULL', sha(token),now);
    const serverId=sql.exec('SELECT serverId FROM schema_info').one().serverId;
    const params=new URLSearchParams({canonicalUrl:origin,serverId,pairingToken:token,manifestUrl:origin+'/.well-known/aru.json'});
    audit(sql,'pairing_invitation_issued');
    return reply({pairingURL:'aru://pair?'+params.toString(),expiresAt:now+600000});
  }
  if(action==='pairing/revoke') {
    if(typeof body?.deviceId!=='string')return reply({error:'invalid device'},400);
    sql.exec('UPDATE devices SET revoked=COALESCE(revoked,?) WHERE id=?',Date.now(),body.deviceId);
    audit(sql,'device_revoked');return reply({revoked:true});
  }
  return null;
}

export async function pairingRoute(box,request,url,readBody) {
  const sql=box.sql;
  if(url.pathname==='/aru/v1/pair' && request.method==='POST') {
    const body=await readBody(request,65536), token=String(body.pairingToken??'').trim();
    if(!token)return reply({error:'pairing.missing_token',message:'pairingToken required'},400);
    if(body.deviceRole!==undefined && body.deviceRole!==null && body.deviceRole!=='') return reply({error:'pairing.device_role_unsupported'},400);
    const grant=sql.exec('SELECT * FROM pairing WHERE slot=1').toArray()[0];
    const error=!grant || !equal(sha(token),grant.tokenHash)?'pairing.token_mismatch':grant.consumed?'pairing.token_used':Date.now()-grant.issued>600000?'pairing.token_expired':null;
    if(error)return reply({error,message:error},401);
    const now=Date.now(), secret=randomBytes(32).toString('base64url'), id='dev_'+randomUUID();
    const label=String(body.deviceLabel??'').trim()||'unnamed device';
    if(Buffer.byteLength(label)>256)return reply({error:'pairing.invalid_label'},400);
    box.ctx.storage.transactionSync(()=>{
      sql.exec('UPDATE pairing SET consumed=? WHERE slot=1',now);
      sql.exec('INSERT INTO devices VALUES(?,?,?,?,NULL)',id,label,sha(secret),now);
      audit(sql,'device_paired');
    });
    return reply({schema:'aru.selfhost.pairing-grant.v1',serverId:sql.exec('SELECT serverId FROM schema_info').one().serverId,
      deviceId:id,credentialSecret:secret,credentialScope:'device',issuedAt:now,expiresAt:null,
      rotationPolicy:'manual',nextRotationAt:null,bootstrapTokenConsumedAt:now});
  }
  if(url.pathname==='/aru/v1/diagnostics' && request.method==='GET') {
    const value=(request.headers.get('authorization')??'').replace(/^Bearer\s+/i,'').trim();
    const d=sql.exec('SELECT * FROM devices WHERE hash=?',sha(value)).toArray()[0];
    const auth=!value?'credential.missing':!d?'credential.unknown':d.revoked?'credential.revoked':'ok';
    return reply({schema:'aru.selfhost.diagnostics.v1',serverId:sql.exec('SELECT serverId FROM schema_info').one().serverId,
      displayName:mailboxDisplayName(box.env),serverVersion:'stub-0.30',serverTime:Date.now(),manifest:'ok',auth,
      networkAddress:{mode:'fixed',url:url.origin,status:'configured'},capabilities:[{id:'external-wake-bridge',enabled:true}],
      deviceCount:sql.exec('SELECT COUNT(*) AS n FROM devices WHERE revoked IS NULL').one().n});
  }
  return null;
}
