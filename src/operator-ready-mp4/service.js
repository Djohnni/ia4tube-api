"use strict";
// One owner-approved trial, intentionally separate from general video eligibility.
// Only the server selects a principal. No session, tenant or destination from HTTP.
const {createHash,randomUUID,verify,createPublicKey}=require("node:crypto");
const {createReadStream}=require("node:fs");
const {loadReadyVideoConfig}=require("../social/calendar/imports/ready-video-config");
const {storedGoogleSubject}=require("../company-assistant/day-image-google");
const {createConnectorContext}=require("../social/connectors/contract");
const {canProductionOperation}=require("../social/production-operation-policy");
const {calendarConnectionFromDetails}=require("../social/calendar/connection");
const {sameBinding,dateTime,caption,TIME_ZONE}=require("../social/calendar/model");
const {inspectReadyVideo}=require("../company-monthly-planning/ready-video");
const {transfer}=require("./transfer");
const account=Object.freeze({id:"hidroponia-ascurra",label:"Hidroponia Ascurra",username:"hidroponia_ascurra"});
const emailDigest="9aab768b480366cbdcd6f62f3b646812f29c11073fb5b37eeb7c3790e6f716b9";
const key=createPublicKey({format:"der",type:"spki",key:Buffer.from("MCowBQYDK2VwAyEAkdOQXeYL8gtoXOwE8QPqswlw6Set6M0akn2gFmSHatU=","base64")});
const digest=s=>createHash("sha256").update(s).digest("hex");
const ID=/^[a-f0-9]{64}$/;
function check(ok,code="op_ineligible",statusCode=403){
  if(!ok)throw Object.assign(new Error(code),{code,statusCode});
}
function input(fields,headers,now=Date.now()){
  check(fields && Object.keys(fields).sort().join(",")==="account,caption,date,sha256,time" &&
    Object.values(fields).every(v=>typeof v==="string") && fields.account===account.id && ID.test(fields.sha256),"op_fields",400);
  const {date,time,sha256}=fields;
  const text=caption(fields.caption);
  check(text&&[...text].length<=1500,"op_caption",400);
  const at=dateTime(date,time);
  check(at>now && at<=now+180*86400000,"op_time",400);
  const id=digest(["op1",account.id,date,time,sha256].join("|"));
  const stamp=headers["x-operator-at"],proof=headers["x-operator-proof"];
  check(/^[0-9]{10}$/.test(stamp) && Math.abs(now-1000*Number(stamp))<=180000 &&
    /^[a-zA-Z0-9_-]{86}$/.test(proof) && verify(null,Buffer.from(["reel-v1",stamp,id,digest(text)].join("|")),key,Buffer.from(proof,"base64url")),"op_proof");
  return {id,date,time,sha256,at,text};
}
const grants=new WeakSet();
function consume(grant){return Boolean(grant && grants.delete(grant));}
function resolveSubject(env,readClients) {
  const config=loadReadyVideoConfig(env),users=readClients();
  const matched=config.subjects.filter(s=>{
    if (!Object.hasOwn(users,s))return false;
    const c=users[s];
    return storedGoogleSubject(s,c)&&typeof c.email==="string"&&digest(c.email.trim().toLowerCase())===emailDigest;
  });
  check(config.enabled && matched.length===1);
  return matched[0];
}
const eligible=(prefs,connection)=>prefs?.enabled===true&&sameBinding(prefs.binding,connection?.binding);
const sameOwner=(row,ctx)=>row?.companyId===ctx.companyId&&row?.userId===ctx.userId;
const messages={accepted:"Vídeo recebido. O calendário está preparando o Reel.",preparing:"Preparando o Reel para o calendário.",
  attention:"Confira o calendário antes de qualquer novo envio.",scheduled:"Reel agendado e publicação automática confirmada.",
  cancelled:"Agendamento cancelado.",published:"Publicação confirmada.",dispatching:"Publicando o Reel.",confirming:"Aguardando confirmação da publicação."};
function describe(state,ctx,service,connection,id) {
  const row=Object.values(state.importSubmissions||{}).find(s=>sameOwner(s,ctx)&&s.request?.idempotencyKey==="op_s_"+id);
  if(!row)return null;
  const job=state.jobs[row.id];
  let status=row.state,automatic=false;
  if(job){
    check(job.import?.userId===ctx.userId&&job.import?.assetId===row.request.assetId&&job.sourceKind==="upload","op_source",409);
    status=service.scheduling.status(job,state.preferences,connection,true);
    automatic=Boolean(job.authorization && job.automaticEnabled===true && job.destination==="reel" &&
      job.import?.sourceSha256===row.request.sourceSha256 && eligible(state.preferences,connection) &&
      sameBinding(job.authorization.binding,connection?.binding));
    if (status==="scheduled"&&!automatic)status="attention";
  }
  if(!Object.hasOwn(messages,status)||(!job&&status==="scheduled"))status="attention";
  if(!["scheduled","dispatching","confirming","published"].includes(status))automatic=false;
  return {ok:true,id,state:status,automatic,date:job?.date||row.date,time:job?.time||row.time,
    message:messages[status],calendarItemId:job?.id||null};
}
function existing(state,ctx,service,connection,op){
  const receipt=describe(state,ctx,service,connection,op.id);
  if(receipt){
    const row=Object.values(state.importSubmissions).find(s=>sameOwner(s,ctx)&&s.request.idempotencyKey==="op_s_"+op.id);
    check(row.request.caption===op.text&&row.request.sourceSha256===op.sha256,"op_taken",409);
    return receipt;
  }
  check(eligible(state.preferences,connection),"op_consent",409);
  check(!Object.values(state.jobs).some(j=>j.phase!=="cancelled"&&j.scheduledAt===op.at) &&
    !Object.values(state.importSubmissions||{}).some(r=>["accepted","preparing"].includes(r.state)&&r.scheduledAt===op.at),"op_taken",409);
  return null;
}
async function scope({env,readClients,runtime,ports}){
  const service=runtime?.calendar?.imports;
  check(ports&&service?.ready&&service.submissions?.request&&service.scheduling?.capabilities?.networkDelivery===true,"op_unavailable",503);
  const subject=resolveSubject(env,readClients);
  const ids=ports.identity(subject,subject);
  const owner=await runtime.companies.findActiveOwner({companyId:ids.companyId,userId:ids.userId});
  check(sameOwner(owner,ids)&&owner.role==="owner"&&owner.identityDerivationVersion===ids.derivationVersion);
  const grant=Object.freeze({companyId:ids.companyId,userId:ids.userId,requestId:randomUUID()});
  grants.add(grant);
  const principal=ports.auth.fromVerifiedOperatorReel(grant);
  const connector=createConnectorContext({principal,provider:"instagram",environment:"production",
    correlationId:grant.requestId,auditEventId:randomUUID()});
  check(canProductionOperation(ports.config,connector,"externalPublicationEnabled"),"op_gate");
  const ctx=service.contextForPrincipal(principal);
  check(service.allowed(ctx)&&service.canAdmit(ctx));
  const connection=calendarConnectionFromDetails(await ports.connectorStore.scope(connector).getCurrentConnectionDetails());
  check(connection?.binding&&String(connection.username).replace(/^@/,"").toLowerCase()===account.username,"op_destination",409);
  const read=fn=>service.scheduling.store.update(ctx.companyId,fn);
  return {ctx,service,connection,read};
}
async function execute(deps,action,details={}){
  const {ctx,service,connection,read}=await scope(deps);
  if(action==="accounts"){
    const ready=await read(state=>eligible(state.preferences,connection));
    check(ready,"op_consent",409);
    return {ok:true,accounts:[account]};
  }
  if(action==="status"){
    check(ID.test(details.id),"op_fields",400);
    const receipt=await read(state=>describe(state,ctx,service,connection,details.id));
    check(receipt,"op_not_found",404);return receipt;
  }
  check(action==="schedule","op_fields",400);
  const op=input(details.fields,details.headers);
  const prior=await read(state=>existing(state,ctx,service,connection,op));
  if(prior)return prior;
  const file=details.file;
  check(file?.mimetype==="video/mp4"&&file.size>0&&file.size<=100*1024*1024,"op_media",422);
  const h=createHash("sha256");
  for await(const part of createReadStream(file.path))h.update(part);
  check(h.digest("hex")===op.sha256,"op_media",422);
  let meta;try{meta=inspectReadyVideo(file.path)}catch{check(false,"op_media",422)}
  check(meta.width===1080&&meta.height===1920&&meta.durationSeconds>=3&&meta.durationSeconds<=60&&meta.hasAudio,"op_media",422);
  const {assetId,uploadId}=await transfer({service,context:ctx,filePath:file.path,sha256:op.sha256,sizeBytes:file.size,key:"op_u_"+op.id});
  // Revalidate eligibility and the precise Instagram connection after the upload.
  const fresh=await scope(deps);
  check(sameOwner(fresh.ctx,ctx)&&sameBinding(fresh.connection.binding,connection.binding),"op_destination",409);
  const conflict=await fresh.read(state=>existing(state,ctx,service,connection,op));
  if(conflict)return conflict;
  check(op.at>Date.now(),"op_time",409);
  await service.submissions.request(fresh.ctx,{assetId,uploadId,idempotencyKey:"op_s_"+op.id,expectedMediaRevision:0,caption:op.text,
    schedule:{date:op.date,time:op.time,timeZone:TIME_ZONE},
    selection:{kind:"video",targets:["reel"],audioMode:"original",musicTrackId:null,musicalTargets:[],shareToFeed:true}});
  const result=await read(state=>describe(state,ctx,service,connection,op.id));
  check(result,"op_pending",503);return result;
}
module.exports={execute,consume,input,describe,existing,resolveSubject};
