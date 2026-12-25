"use strict";
// Only called by the isolated PostgreSQL 18 harness. No live account or token.
const fs = require("node:fs");
const path = require("node:path");
const assert = require("node:assert/strict");
const { randomUUID: id, randomBytes } = require("node:crypto");
const { fixtureContext } = require("./helpers/publication-atomic-memory-pool");
const { createPostgresConnectorStore } = require("../src/persistence/postgres/social-connector-store");
const { verifyRuntimeSchema } = require("../src/persistence/postgres/runtime-validation");
const digest = () => randomBytes(32).toString("hex");
const scopes = ["instagram_business_basic","instagram_business_content_publish"];
module.exports = async function scenario({runtime,migration,admin,database}) {
  assert.equal(process.env.NODE_ENV,"test");
  assert.equal(admin.options.host,"127.0.0.1");
  assert.equal(admin.options.database,database);
  const db = async (q,v=[]) => (await admin.query(q,v)).rows;
  const store = createPostgresConnectorStore({pool:runtime});
  const statements = fs.readFileSync(path.join(__dirname,"../db/instagram-relink/001_authorized_relink.sql"),"utf8");
  const tenant = async (subject=digest(), ext=id())=>{
    const {context} = fixtureContext("mock-"+id());
    const {companyId:co,userId:u}=context;
    const c=id(), api=store.scope(context);
    let o=id(), rev=1;
    await db("INSERT INTO ia4tube_social.companies(id,name,identity_derivation_version) VALUES($1,'Synthetic','v1')",[co]);
    await db("INSERT INTO ia4tube_social.users(company_id,id,login_key_digest) VALUES($1,$2,$3)",[co,u,digest()]);
    await db("INSERT INTO ia4tube_social.social_connections(company_id,id,provider,status,created_by_user_id) VALUES($1,$2,'instagram','authorization_pending',$3)",[co,c,u]);
    await db(`INSERT INTO ia4tube_social.social_oauth_transactions
      (company_id,id,provider,purpose,state_digest,redirect_uri_digest,initiated_by_user_id,session_jti_digest,expires_at,consumed_at,connection_id,audit_event_id,correlation_id)
      VALUES($1,$2,'instagram','connect',$3,$4,$5,$6,now()+interval '10 minutes',now(),$7,$8,$9)`,[co,o,digest(),digest(),u,digest(),c,id(),id()]);
    const activate = async ({rollback=false, fakeId=false, grants=scopes}={})=>api.runExclusive(async tx=>{
      const result=await tx.activateConnectionWithCredential(
        {companyId:co,id:c,provider:"instagram",state:"connected",revision:rev+1,
          account:{accountType:"business",externalId:ext,username:"example_test",displayName:"Test"}},
        rev,{id:fakeId?id():o,credentialType:"instagram_user_access_token",ciphertext:randomBytes(24),nonce:randomBytes(12),authTag:randomBytes(16),keyVersion:"lab1",aadVersion:1,expiresAt:new Date(Date.now()+86400000)},
        {subjectMapping:{provider:"instagram",subjectDigest:subject,digestVersion:"hmac-sha256-app-secret-v1"},grantedScopes:grants});
      assert.equal(result.connection.state,"connected");
      if(rollback)throw Error("forced_rollback");
      return true;
    });
    const restart=async ()=>{
      const [row]=await db("UPDATE ia4tube_social.social_connections SET status='authorization_pending',connected_at=NULL,expires_at=NULL,revoked_at=NULL,disconnected_at=NULL,updated_at=now(),revision=revision+1 WHERE company_id=$1 AND id=$2 AND status='disconnected' RETURNING revision",[co,c]);
      rev=Number(row.revision);
      o=id();
      await db(`INSERT INTO ia4tube_social.social_oauth_transactions
        (company_id,id,provider,purpose,state_digest,redirect_uri_digest,initiated_by_user_id,session_jti_digest,expires_at,consumed_at,connection_id,audit_event_id,correlation_id)
        VALUES($1,$2,'instagram','reconnect',$3,$4,$5,$6,now()+interval '10 minutes',now(),$7,$8,$9)`,[co,o,digest(),digest(),u,digest(),c,id(),id()]);
      return activate();
    };
    return {co,u,c,o,api,subject,ext,activate,restart,disconnect:()=>api.disconnectConnectionLocally(c)};
  };
  const check=async (a,status,count,cred)=>{
    const [r] = await db(`SELECT status,
      (SELECT count(*)::integer FROM ia4tube_social.social_meta_subject_mappings WHERE company_id=$1) AS n,
      (SELECT count(*)::integer FROM ia4tube_social.social_encrypted_credentials WHERE company_id=$1) AS creds
      FROM ia4tube_social.social_connections WHERE company_id=$1 AND id=$2`,[a.co,a.c]);
    assert.deepEqual(r,{status,n:count,creds:cred});
  };
  const deny=async (a,options)=>{await assert.rejects(()=>a.activate(options));await check(a,"authorization_pending",0,0);};
  const mirror=a=>tenant(a.subject,a.ext);
  let mark="first activation";
  try{
    await db("INSERT INTO ia4tube_social_admin.vault_key_versions(key_version) VALUES ('lab1')");
    const a=await tenant(), b=await mirror(a);
    await a.activate();await check(a,"connected",1,1);
    mark="old schema refuses cross-account takeover";
    await deny(b);
    const m=await migration.connect();
    try{
      mark="install";
      await m.query("BEGIN"); await m.query("SET LOCAL ROLE ia4tube_social_owner");
      await m.query(statements); await m.query("COMMIT");
    }catch(e){await m.query("ROLLBACK");throw e}finally{m.release()}
    mark="schema verification";
    await require("../src/persistence/postgres/migrations").verifySocialPhysicalProfile(admin,"social-schema-0008");
    const [proof]=await db(`SELECT prosrc,prosecdef,proconfig,pg_get_userbyid(proowner) AS owner,
        NOT EXISTS(SELECT 1 FROM aclexplode(proacl) x WHERE x.grantee=0) AS locked,
        has_function_privilege('ia4tube_social_runtime',oid,'EXECUTE') AS executable
        FROM pg_proc WHERE oid='ia4tube_instagram_relink.claim(uuid,uuid,uuid,uuid,text)'::regprocedure`);
    assert.equal(proof.prosrc,statements.split("$claim$")[1]);
    assert.equal(proof.owner,"ia4tube_social_owner");
    assert.equal(proof.proconfig.join(),"search_path=pg_catalog");
    assert.ok(proof.locked&&proof.executable&&proof.prosecdef);
    assert.equal((await verifyRuntimeSchema(runtime,"ia4tube_social_runtime")).migrationCount,8);
    await check(a,"connected",1,1);await deny(b);
    mark="normal local disconnection";
    await a.disconnect();await check(a,"disconnected",1,1);
    mark="no matching fresh authorization";
    await deny(b,{fakeId:true});await deny(b,{grants:[scopes[0]]});
    await db("UPDATE ia4tube_social.social_oauth_transactions SET consumed_at=NULL WHERE id=$1",[b.o]);
    await deny(b);
    await db("UPDATE ia4tube_social.social_oauth_transactions SET consumed_at=now() WHERE id=$1",[b.o]);
    await deny(await tenant(a.subject,id()));
    await check(a,"disconnected",1,1);
    mark="do not mix prior destination profiles";
    const reused=await mirror(a);
    await db("INSERT INTO ia4tube_social.social_meta_subject_mappings (company_id,provider,subject_digest,digest_version,user_id,connection_id) VALUES($1,'instagram',$2,'hmac-sha256-app-secret-v1',$3,$4)",[reused.co,digest(),reused.u,reused.c]);
    await assert.rejects(()=>reused.activate());
    await check(reused,"authorization_pending",1,0);
    await check(a,"disconnected",1,1);
    mark="hold the old connection lock";
    const lock=await admin.connect();
    try{
      await lock.query("BEGIN");
      await lock.query("SELECT pg_advisory_xact_lock(hashtextextended($1::text,0))",[a.co+":instagram"]);
      await deny(b);
    }finally{await lock.query("ROLLBACK");lock.release()}
    mark="transaction rollback after full claim";
    await assert.rejects(()=>b.activate({rollback:true}),/forced_rollback/);
    await check(a,"disconnected",1,1);await check(b,"authorization_pending",0,0);
    mark="successful handoff";
    await b.activate();await check(a,"disconnected",0,0);await check(b,"connected",1,1);
    const [route]=await db("SELECT company_id,connection_id FROM ia4tube_social.resolve_meta_subject_mapping('instagram',$1)",[a.subject]);
    assert.deepEqual(route,{company_id:b.co,connection_id:b.c});
    const events=await db("SELECT action FROM ia4tube_social.social_audit_events WHERE action LIKE 'social.instagram.relink_%' ORDER BY action");
    assert.deepEqual(events.map(x=>x.action),["social.instagram.relink_received","social.instagram.relink_released"]);
    mark="late deauthorization, replay and fresh deletion via actual repository";
    const {createPostgresMetaComplianceRepository}=require("../src/persistence/postgres/meta-compliance-repository");
    const repo=createPostgresMetaComplianceRepository({pool:runtime,appSecret:randomBytes(36)});
    const event={provider:"instagram",companyId:b.co,userId:b.u,connectionId:b.c,
      subjectDigest:b.subject,kind:"deauthorization",eventKey:digest(),candidateConfirmationCode:digest(),
      occurredAt:new Date().toISOString(),issuedAt:new Date(Date.now()-120000).toISOString()};
    const old=await repo.executeComplianceRequest(event);
    assert.equal(old.tokenMaterialsDeleted,0);
    await check(b,"connected",1,1);
    const replay=await repo.executeComplianceRequest({...event,candidateConfirmationCode:digest()});
    assert.equal(replay.replayed,true);assert.equal(replay.confirmationCode,old.confirmationCode);
    const current=await repo.executeComplianceRequest({...event,kind:"data_deletion",
      issuedAt:new Date().toISOString(),eventKey:digest(),candidateConfirmationCode:digest()});
    assert.equal(current.tokenMaterialsDeleted,1);
    await check(b,"revoked",1,0);repo.destroy();
    mark="in-flight publication blocks the handoff";
    const pending=await tenant();await pending.activate();await pending.disconnect();
    const op=id(),req=digest();
    await db("INSERT INTO ia4tube_social.social_idempotency_operations(company_id,operation_id,provider,capability,request_hash) VALUES($1,$2,'instagram','publishImage',$3)",[pending.co,op,req]);
    await db("INSERT INTO ia4tube_social.social_publications(company_id,id,connection_id,provider,media_reference,media_metadata_digest,state,idempotency_key,request_hash) VALUES($1,$2,$3,'instagram','fixture',$4,'ready',$5,$6)",[pending.co,id(),pending.c,digest(),op,req]);
    await deny(await mirror(pending));await check(pending,"disconnected",1,1);
    mark="concurrent new authorizations";
    const src=await tenant();await src.activate();await src.disconnect();
    const x=await mirror(src),y=await mirror(src);
    const answers=await Promise.allSettled([x.activate(),y.activate()]);
    assert.equal(answers.filter(x=>x.status==="fulfilled").length,1);
    await check(src,"disconnected",0,0);
    mark="prior data deletion history";
    const h=await tenant();await h.activate();await h.disconnect();
    await db(`INSERT INTO ia4tube_social.social_compliance_requests
      (company_id,id,provider,kind,event_key,subject_digest,user_id,connection_id,confirmation_code,confirmation_code_digest,requested_at)
      VALUES ($1,$2,'instagram','data_deletion',$3,$4,$5,$6,$7,$8,now())`,[h.co,id(),digest(),h.subject,h.u,h.c,digest(),digest()]);
    await deny(await mirror(h));await check(h,"disconnected",1,1);
    mark="multi-login cycle, 14 retired credentials, reconnection using original login";
    const first=await tenant(), second=await mirror(first);
    await first.activate();await first.disconnect();
    for(let i=0;i<13;i++){await first.restart();await first.disconnect()}
    await check(first,"disconnected",1,14);
    await second.activate();
    await check(first,"disconnected",0,0);await check(second,"connected",1,1);
    await second.disconnect();await first.restart();
    await check(first,"connected",1,1);await check(second,"disconnected",0,0);
    mark="unrevoked old material must stop a move";
    const bad=await tenant();await bad.activate();await bad.disconnect();
    await db("UPDATE ia4tube_social.social_encrypted_credentials SET revoked_at=NULL WHERE company_id=$1",[bad.co]);
    await deny(await mirror(bad));await check(bad,"disconnected",1,1);
    mark="ordinary profile and tenant isolation";
    const fresh=await tenant();await fresh.activate();await check(fresh,"connected",1,1);
    const r=await runtime.connect();
    try {
      await r.query("BEGIN");await r.query("SET LOCAL ROLE ia4tube_social_runtime");
      await r.query("SELECT set_config('ia4tube.company_id',$1,true)",[a.co]);
      assert.equal((await r.query("SELECT * FROM ia4tube_social.social_meta_subject_mappings WHERE company_id=$1",[b.co])).rowCount,0);
      const res=await r.query("SELECT ia4tube_instagram_relink.claim($1,$2,$3,$4,$5) ok",[b.co,b.u,b.c,b.o,b.subject]);
      assert.equal(res.rows[0].ok,false);
    } finally {await r.query("ROLLBACK");r.release()}
    console.log("Ordinary/OAuth/active/disconnected/race/history/rollback/isolation: OK");
  }catch(e){
    console.error("Synthetic lab failed",mark,e.code,e.constraint,e.message?.slice(0,240),e.where?.slice(0,150),e.stack?.split("\n").filter(l=>/\.js:|cjs:/.test(l)).slice(0,5));
    throw e;
  }
};
