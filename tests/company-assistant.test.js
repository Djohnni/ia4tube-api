"use strict";
const test = require("node:test"), assert = require("node:assert/strict"), fs = require("node:fs"), os = require("node:os"), path = require("node:path"), crypto = require("node:crypto"), sharp = require("sharp");
const { createAssistantService, MODEL } = require("../src/company-assistant/service");
const { admissionOrderId } = require("../src/company-edit-calendar/admission-contract");
const { PENDING_NOTICE } = require("../src/company-assistant/pending-preparation");
const billing = require("../src/billing/billing.service"), plans = require("../src/billing/plans");
const uuid = () => crypto.randomUUID(), hash = x => crypto.createHash("sha256").update(x).digest("hex");
const NOW = Date.parse("2099-01-16T12:00:00Z"), OWNER = "159911205989";
const claims = (owner=OWNER) => ({whatsapp:owner,company_id:owner,token_version:2,sub:owner});
async function fixture(t, options={}) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"i4-assistant-")), client={ativo:true};
  if(!options.free)billing.applyManualPlanPayment(client,plans.getPlan("i4_combo_20i_15v_v1"),{paymentId:"test",paidAt:"2099-01-15T12:00:00Z"});
  const png=await sharp({create:{width:100,height:80,channels:3,background:"#ff8800"}}).png().toBuffer();
  const contextCalls=[],submissions=[],providerCalls=[],captionCalls=[];let output={reply:"Envie uma foto para preparar seu mês.",photoDescriptions:[],items:[]};
  const service=createAssistantService({root,clock:()=>NOW,apiKey:"fake-test-key",dispatchSpacingMs:0,
    readClient:o=>o===OWNER?client:null, profile:{get:()=>({profile:{has_logo:true,...options.profile}}),logo:()=>png},
    observeConnection:async()=>({state:options.disconnected ? "disconnected" : "connected",health:"healthy"}),
    privateMedia:options.privateMedia,resultResolver:options.resultResolver,
    calendar:{...(options.trialCount===undefined?{}:{assistantTrialRemaining:async()=>options.trialCount}),availability:async()=>({availability:{canImage:true,canVideo:true}}),createContext:async(c,v)=>{
      contextCalls.push(v);return {ticket:v.requestId+"."+"T".repeat(43)};
    },generateImageCaption:async(input,file)=>{
      captionCalls.push({input,file});if(options.captionFailure)throw Error("uncertain_caption");
      return {ok:true,requestId:input.requestId,caption:options.blankCaption?"":"Confira esta oferta por R$ 39,90!"};
    }},
    fetchImpl:async(url,opt)=>{providerCalls.push({url,body:JSON.parse(opt.body)});if(options.providerFailure)throw Error("network");
      return {ok:true,json:async()=>({status:"completed",usage:{input_tokens:1000,output_tokens:200},output:[{content:[{type:"output_text",text:JSON.stringify(output)}]}]})};},
    submitFetch:async(url,opt)=>{const data=JSON.parse(opt.body.get("data"));submissions.push({url,data,key:opt.headers["Idempotency-Key"]});
      if(options.submitFailure)throw Error("network");const id=admissionOrderId(data.appCalendar.ticket),context=data.appCalendar.ticket.split(".")[0].replaceAll("-","");
      return {ok:true,json:async()=>({status:"awaiting_authorization",totalCents:0,orderId:options.badReceipt?uuid():id,admission:{schemaVersion:1,admissionId:uuid(),requestHash:hash("request"),contextHash:hash(data.appCalendar.ticket),mediaKind:data.mediaKind,quantity:1,state:"reserved",reservedAt:NOW,editOrderId:id,planningId:"pm_edit_"+context,pedidoId:"edit_"+context}})};
    }});
  t.after(()=>{service.close();fs.rmSync(root,{recursive:true,force:true});});
  return {service,root,png,client,contextCalls,submissions,providerCalls,captionCalls,setOutput:o=>{output=o;}};
}
async function draft(f,kind="image",overrides={},message="Crie uma oferta por R$ 39,90.") {
  const id=uuid();await f.service.upload(claims(),id,f.png,"foto.png");
  f.setOutput({reply:"Preparei esta publicação. Confira antes de criar.",photoDescriptions:[{photoId:id,description:"Produto fotografado em uma mesa."}],
    items:[{photoId:id,kind,title:"Sua oferta",caption:"Confira nossa oferta!",imageText:"R$ 39,90",segment:"Comércio; visual limpo",date:"2099-01-17",time:"18:05",destination:"both",...overrides}]});
  return f.service.message(claims(),{requestId:uuid(),message,photoIds:[id]});
}
const confirmation = snapshot => ({draftId:snapshot.draft.id,version:snapshot.draft.version,confirmed:true,items:snapshot.draft.items.map(({id,date,time,destination})=>({id,date,time,destination}))});
const tick=()=>new Promise(r=>setImmediate(r));
const stateFile=f=>path.join(f.root,hash("assistant-v1\0"+OWNER),"state.json");
const providerContext=f=>JSON.parse(f.providerCalls.at(-1).body.input[0].content[0].text);
const proposal=(photoId,kind="image",imageText="R$ 41,41")=>({reply:"Preparei sua publicação.",
  photoDescriptions:[{photoId,description:"Hambúrguer fotografado sobre uma mesa."}],items:[{photoId,kind,title:"Oferta atual",
    caption:"Seu hambúrguer para hoje!",imageText,segment:"Hamburgueria",visualInstructions:"Arte profissional e limpa com a logo da empresa.",
    date:"2099-01-17",time:"18:05",destination:"both"}]});
for(const paid of [true,false])test(`${paid?"paid":"trial"} conversation enforces its own message allowance without changing media credits`,async t=>{
  const f=await fixture(t,{free:!paid}),limit=paid?120:20,before=structuredClone(f.client);
  assert.equal((await f.service.state(claims())).messageLimit,limit);
  await f.service.message(claims(),{requestId:uuid(),message:"Olá",photoIds:[]});
  const file=path.join(f.root,hash("assistant-v1\0"+OWNER),"state.json"),saved=JSON.parse(fs.readFileSync(file,"utf8"));
  const counter=Object.values(saved.counters)[0];counter.messages=limit-1;counter.usd=paid ? .30 : .02;
  fs.writeFileSync(file,JSON.stringify(saved));
  const last=await f.service.message(claims(),{requestId:uuid(),message:"Minha última mensagem permitida",photoIds:[]});
  assert.equal(last.messagesUsed,limit);assert.equal(last.messageLimit,limit);
  await assert.rejects(f.service.message(claims(),{requestId:uuid(),message:"Acima do limite",photoIds:[]}),{code:"assistant_conversation_limit"});
  assert.equal(f.providerCalls.length,2);assert.deepEqual(f.client,before);assert.equal(f.submissions.length,0);
});
test("active account and ownership are enforced before any provider call",async t=>{
  const f=await fixture(t);await assert.rejects(f.service.state(claims("other")),{code:"assistant_session_required"});
  await assert.rejects(f.service.state({...claims(),company_id:"other"}),{code:"assistant_session_required"});assert.equal(f.providerCalls.length,0);
});
test("message retry reuses completed attempt and key never appears in saved state",async t=>{
  const f=await fixture(t),input={requestId:uuid(),message:"Planeje meu mês",photoIds:[]};
  await f.service.message(claims(),input);await f.service.message(claims(),input);
  assert.equal(f.providerCalls.length,1);assert.equal(f.providerCalls[0].body.model,MODEL);assert.equal(f.providerCalls[0].body.store,false);
  await assert.rejects(f.service.message(claims(),{...input,message:"Alterado"}),{code:"assistant_request_conflict"});
  for(const dir of fs.readdirSync(f.root,{withFileTypes:true}).filter(d=>d.isDirectory())){const raw=fs.readFileSync(path.join(f.root,dir.name,"state.json"),"utf8");assert(!raw.includes("fake-test-key"));}
});
test("uncertain OpenAI call is preserved and never called again automatically",async t=>{
  const f=await fixture(t,{providerFailure:true}),input={requestId:uuid(),message:"Olá",photoIds:[]};
  await assert.rejects(f.service.message(claims(),input));await assert.rejects(f.service.message(claims(),input),{code:"assistant_attempt_preserved"});
  assert.equal(f.providerCalls.length,1);assert.equal((await f.service.state(claims())).messagesUsed,1);
});
test("gallery bytes are checked, idempotent, and isolated from other accounts",async t=>{
  const f=await fixture(t),id=uuid();await f.service.upload(claims(),id,f.png,"foto.png");await f.service.upload(claims(),id,f.png,"foto.png");
  assert.equal((await f.service.state(claims())).photos.length,1);assert((f.service.photo(claims(),id)).length>0);
  await assert.rejects(f.service.upload(claims(),uuid(),Buffer.from("not image"),"bad.png"));
  assert.throws(()=>f.service.photo(claims(),"../private"),{code:"assistant_photo_not_found"});
});
test("photo instruction becomes a reviewable draft without creating an order",async t=>{
  const f=await fixture(t),s=await draft(f);assert.equal(s.draft.items[0].imageText,"R$ 39,90");
  assert.equal(f.providerCalls[0].body.input[0].content.filter(c=>c.type==="input_image").length,1);
  assert.equal(f.submissions.length,0);assert.equal(f.contextCalls.length,0);
  const id=s.messages.find(m=>m.role==="assistant").id;assert.deepEqual(f.service.report(claims(),{messageId:id}),{ok:true});
});

for (const [version, kind] of [["127", "image"], ["127", "video"], ["128", "image"], ["128", "video"]]) test(`${version}: ${kind} can be requested privately without Instagram, a date or a calendar order`, async t => {
  const reserved=new Set(),produced=[];
  let enabled=true;
  const media={canProduce:()=>enabled,balances:()=>({sharedMonthly:false}),reserve:(owner,[item])=>{
    assert.equal(owner,OWNER);reserved.add(item.requestId);
  },submit:async input=>{
    assert.equal(input.row.ticket,undefined);assert(reserved.has(input.row.requestId));produced.push(input);
    return {requestId:input.row.requestId,kind,status:"ready"};
  },lookup:(_owner,requestId)=>produced.some(x=>x.row.requestId===requestId)
    ? {status:"ready",kind,file:"private-fixture",version:"private-v1"} : {status:"missing"}};
  const f=await fixture(t,{disconnected:true,privateMedia:media,resultResolver:()=>({status:"missing"})});
  const photoId=uuid();await f.service.upload(claims(),photoId,f.png,"foto.png");f.setOutput(proposal(photoId,kind));
  const snapshot=await f.service.message(claims(),{requestId:uuid(),message:"Prepare para baixar",photoIds:[photoId]},{androidVersion:version});
  assert.equal(snapshot.capabilities.privateDownloads,true);
  assert.equal(snapshot.connected,false);
  assert.equal(snapshot.messages.at(-1).text,"Preparei sua arte. Toque em Continuar para criar.");
  const body=confirmation(snapshot);
  body.items=[{id:body.items[0].id,kind,destination:"download"}];
  await assert.rejects(f.service.confirm(claims(),body,{androidVersion:"126"}),{code:"assistant_instagram_required"});
  assert.equal(reserved.size,0);
  await assert.rejects(f.service.confirm(claims(),{...body,items:[{...body.items[0],date:"2099-01-17"}]},{androidVersion:version}),{code:"assistant_input_invalid"});
  const receipt=await f.service.confirm(claims(),body,{androidVersion:version});
  await tick();await f.service.processPending();await tick();
  assert.equal((await f.service.confirm(claims(),body,{androidVersion:version})).campaignId,receipt.campaignId);
  assert.equal(produced.length,1);assert.equal(reserved.size,1);
  assert.equal(f.contextCalls.length,0);assert.equal(f.captionCalls.length,0);assert.equal(f.submissions.length,0);
  const result=f.service.resultImages(claims(),version);
  const item=(kind==="image"?result.images:result.videos)[0];
  assert.equal(item.campaignId,receipt.campaignId);
  assert.equal(f.service.resultDownload(claims(),version,item.pedidoId,kind),"private-fixture");
  assert.equal(f.service.resultDownload(claims(),version==="127"?"128":"127",item.pedidoId,kind),"private-fixture");
  assert.throws(()=>f.service.resultDownload(claims(),"126",item.pedidoId,kind),{code:"assistant_result_unavailable"});
  assert.throws(()=>f.service.resultDownload({...claims(),company_id:"another"},version,item.pedidoId,kind),{code:"assistant_session_required"});
  enabled=false;
  const disabled=await f.service.state(claims(),{androidVersion:version});
  assert.equal(disabled.capabilities.privateDownloads,undefined);
  assert.equal(disabled.campaigns[0].downloadCount,1);
  assert.equal(f.service.resultDownload(claims(),version,item.pedidoId,kind),"private-fixture");
});

test("127: intentionally choosing Instagram still uses the legacy Feed reservation and delivery", async t => {
  const never=()=>assert.fail("the private renderer must not run for a scheduled Feed item");
  const f=await fixture(t,{privateMedia:{canProduce:()=>true,reserve:never,submit:never,lookup:never}});
  const snapshot=await draft(f);
  const body=confirmation(snapshot);body.items[0].destination="feed";
  await f.service.confirm(claims(),body,{androidVersion:"127"});await tick();
  assert.equal(f.contextCalls.length,1);assert.equal(f.contextCalls[0].destination,"feed");
  assert.equal(f.submissions.length,1);
});

test("127: a mixed batch schedules only the photo explicitly marked for Instagram", async t => {
  const privateItems=[];
  const media={canProduce:()=>true,balances:()=>({sharedMonthly:false}),reserve:()=>{},
    submit:async input=>{privateItems.push(input.row);return {requestId:input.row.requestId,kind:"image",status:"ready"};}};
  const f=await fixture(t,{privateMedia:media});
  const photos=[uuid(),uuid()];
  for (const photo of photos) await f.service.upload(claims(),photo,f.png,"foto.png");
  f.setOutput({...proposal(photos[0]),items:photos.map(photo=>proposal(photo).items[0])});
  const snapshot=await f.service.message(claims(),{requestId:uuid(),message:"Prepare as duas fotos",photoIds:photos},{androidVersion:"127"});
  const body=confirmation(snapshot);
  body.items[0]={id:body.items[0].id,destination:"download"};
  body.items[1].destination="feed";
  const receipt=await f.service.confirm(claims(),body,{androidVersion:"127"});
  await tick();await f.service.processPending();await tick();
  assert.equal(privateItems.length,1);assert.equal(privateItems[0].photoId,photos[0]);
  assert.equal(f.contextCalls.length,1);assert.equal(f.contextCalls[0].destination,"feed");
  assert.equal(f.submissions.length,1);
  const status=await f.service.state(claims(),{androidVersion:"127"});
  assert.deepEqual(status.campaigns.find(c=>c.id===receipt.campaignId)?.downloadCount,1);
});

for(const kind of ["image","video"])test(`${kind}: a confirmed order cannot supply creative inputs to the next order; company profile remains`,async t=>{
  const profile={nome:"Empresa permanente",ramo:"Hamburgueria",descricao:"Atendimento no bairro"},f=await fixture(t,{profile});
  const first=await draft(f),oldPhoto=first.draft.items[0].photoId;
  let saved=JSON.parse(fs.readFileSync(stateFile(f),"utf8"));
  saved.messages[0].text="Só adicione a logo e escreva x-tudo 39,32";
  saved.photos[0].description="X-tudo 39,32";
  saved.creativeContext.photoDescriptions[oldPhoto]="X-tudo 39,32";
  saved.draft.items[0].caption="X-tudo 39,32 #XTudo";
  fs.writeFileSync(stateFile(f),JSON.stringify(saved));
  const oldConfirmation=confirmation(first);await f.service.confirm(claims(),oldConfirmation);await tick();
  const newPhoto=uuid();await f.service.upload(claims(),newPhoto,f.png,"atual.png");
  f.setOutput(proposal(newPhoto,kind));
  const second=await f.service.message(claims(),{requestId:uuid(),message:"Faça uma arte completa, preço 41,41",photoIds:[newPhoto]});
  const context=providerContext(f);
  assert.deepEqual(context.profile,{has_logo:true,...profile});assert.equal(context.hasLogo,true);
  assert.deepEqual(context.preferredPhotoIds,[newPhoto]);assert.deepEqual(context.photos.map(p=>p.photoId),[newPhoto]);
  assert.deepEqual(context.recentMessages,[]);assert.deepEqual(context.currentDraft,[]);
  assert(!JSON.stringify(context).includes("x-tudo"));assert(!JSON.stringify(context).includes("39,32"));
  assert(!JSON.stringify(context).includes(oldPhoto));
  assert(second.messages.some(m=>m.text.includes("x-tudo")),"past conversation remains visible");
  assert.equal(second.draft.items[0].kind,kind);
  // Repeating the old confirmation cannot clear or reset a newer preparation.
  await f.service.confirm(claims(),oldConfirmation);
  assert.equal((await f.service.state(claims())).draft.id,second.draft.id);
  const body=confirmation(second),receipt=await f.service.confirm(claims(),body);await tick();await f.service.processPending();await tick();
  assert.equal((await f.service.confirm(claims(),body)).campaignId,receipt.campaignId);
  assert.equal(f.submissions.length,2);assert.equal(f.submissions[1].data.mediaKind,kind);
  assert.equal(f.submissions[1].data.imageText,"R$ 41,41");
  saved=JSON.parse(fs.readFileSync(stateFile(f),"utf8"));
  assert.equal(saved.photos.length,2);assert.equal(saved.campaigns.length,2);assert.equal(saved.draft,null);
  assert.deepEqual(saved.creativeContext.photoIds,[]);
});

test("after confirmation a request without a photo cannot silently use the old attachment",async t=>{
  const f=await fixture(t),first=await draft(f);await f.service.confirm(claims(),confirmation(first));await tick();
  f.setOutput({reply:"Envie a foto para preparar esta publicação.",photoDescriptions:[],items:[]});
  const state=await f.service.message(claims(),{requestId:uuid(),message:"Crie uma arte nova por 41,41",photoIds:[]});
  const context=providerContext(f);assert.deepEqual(context.photos,[]);assert.deepEqual(context.preferredPhotoIds,[]);
  assert.equal(state.draft,null);assert.equal(f.providerCalls.at(-1).body.input[0].content.filter(v=>v.type==="input_image").length,0);
});

test("explicit reuse of an old photo reanalyzes its bytes without a previous product label",async t=>{
  const f=await fixture(t),first=await draft(f),photoId=first.draft.items[0].photoId;
  await f.service.confirm(claims(),confirmation(first));await tick();
  const saved=JSON.parse(fs.readFileSync(stateFile(f),"utf8"));saved.photos[0].description="X-tudo 39,32";
  fs.writeFileSync(stateFile(f),JSON.stringify(saved));
  f.setOutput(proposal(photoId));
  await f.service.message(claims(),{requestId:uuid(),message:"Nova publicação com esta foto, preço 41,41",photoIds:[photoId]});
  const context=providerContext(f);assert.equal(context.photos[0].description,"");
  assert(!JSON.stringify(context).includes("X-tudo"));
  assert.equal(f.providerCalls.at(-1).body.input[0].content.filter(v=>v.type==="input_image").length,1);
});

test("a provider cannot select a historical photo that is outside the current preparation",async t=>{
  const f=await fixture(t),first=await draft(f),oldPhoto=first.draft.items[0].photoId;
  await f.service.confirm(claims(),confirmation(first));await tick();
  const current=uuid();await f.service.upload(claims(),current,f.png,"nova.png");f.setOutput(proposal(oldPhoto));
  await assert.rejects(f.service.message(claims(),{requestId:uuid(),message:"Crie com esta foto",photoIds:[current]}),{code:"assistant_draft_invalid"});
  assert.equal((await f.service.state(claims())).draft,null);assert.equal(f.submissions.length,1);
});

test("text adjustments in a pending preparation show the notice and preserve its exact photo and directions",async t=>{
  const f=await fixture(t),photoId=uuid();await f.service.upload(claims(),photoId,f.png,"foto.png");
  const output=proposal(photoId);output.items[0].visualInstructions="Fundo verde e logo no canto direito.";f.setOutput(output);
  const first=await f.service.message(claims(),{requestId:uuid(),message:"Quero fundo verde e logo no canto direito, preço 41,41",photoIds:[photoId]});
  f.setOutput({...output,items:[{...output.items[0],visualInstructions:"Fundo verde e logo no canto esquerdo."}]});
  const after=await f.service.message(claims(),{requestId:uuid(),message:"Mude só a logo para a esquerda",photoIds:[]});
  assert.deepEqual(after.draft,first.draft);assert.equal(after.messages.at(-1).text,PENDING_NOTICE);
  assert.equal(f.providerCalls.length,1);
  assert.equal(f.submissions.length,0);
});

test("explicitly discarding an unsent preparation closes its creative context without deleting history",async t=>{
  const f=await fixture(t),first=await draft(f);f.setOutput({reply:"Preparação descartada.",photoDescriptions:[],items:[]});
  const cleared=await f.service.message(claims(),{requestId:uuid(),message:"Nova arte",photoIds:[]});
  assert.equal(cleared.draft,null);assert(cleared.messages.length>=4);
  await f.service.message(claims(),{requestId:uuid(),message:"Quero uma nova arte",photoIds:[]});
  assert.deepEqual(providerContext(f).photos,[]);assert(!JSON.stringify(providerContext(f).recentMessages).includes('39,90'));
  assert(cleared.photos.some(p=>p.id===first.draft.items[0].photoId));assert.equal(f.submissions.length,0);
});
test("confirmed image uses unchanged Modo iA4tube receiver and calendar entry once",async t=>{
  const f=await fixture(t),s=await draft(f),body=confirmation(s),first=await f.service.confirm(claims(),body);
  await tick();await f.service.processPending();await tick();
  const repeat=await f.service.confirm(claims(),body);assert.equal(first.campaignId,repeat.campaignId);
  assert.equal(f.submissions.length,1);assert.equal(f.contextCalls.length,1);
  const v=f.submissions[0];assert.equal(v.data.mediaKind,"image");assert.equal(v.data.imageText,"R$ 39,90");
  assert.equal(v.data.imageCaption,"Confira nossa oferta!");assert.equal(v.key,hash(s.draft.items[0].requestId));
  assert.equal((await f.service.state(claims())).campaigns[0].status,"sent");
  await assert.rejects(f.service.confirm(claims(),{...body,items:body.items.map(i=>({...i,time:"19:00"}))}),{code:"assistant_request_conflict"});
});
for(const issue of ["submitFailure","badReceipt"])test(`${issue}: no automatic repeat, original campaign remains for attention`,async t=>{
  const f=await fixture(t,{[issue]:true}),s=await draft(f);await f.service.confirm(claims(),confirmation(s));await tick();await f.service.processPending();await tick();
  assert.equal((await f.service.state(claims())).campaigns[0].status,"needs_attention");await f.service.processPending();assert.equal(f.submissions.length,1);
});
test("each confirmed photo keeps its own text, format and schedule without duplicate dispatch",async t=>{
  const f=await fixture(t),first=uuid(),second=uuid();
  await f.service.upload(claims(),first,f.png,"primeira.png");await f.service.upload(claims(),second,f.png,"segunda.png");
  f.setOutput({reply:"Preparei duas publicações.",photoDescriptions:[],items:[first,second].map(photoId=>({photoId,kind:"image",title:"Oferta",caption:"Legenda original",imageText:"Antes",segment:"Comércio",date:null,time:null,destination:"both"}))});
  const s=await f.service.message(claims(),{requestId:uuid(),message:"Prepare as duas fotos",photoIds:[first,second]});
  const body=confirmation(s);body.items[0]={...body.items[0],date:"2099-01-17",time:"18:11",destination:"feed",kind:"image",imageText:"R$ 29,90"};
  body.items[1]={...body.items[1],date:"2099-01-18",time:"19:22",destination:"story",kind:"video",imageText:"Promoção só hoje"};
  const c=await f.service.confirm(claims(),body);await tick();await f.service.processPending();await tick();
  assert.equal((await f.service.confirm(claims(),body)).campaignId,c.campaignId);
  assert.equal(f.submissions.length,2);assert.deepEqual(f.submissions.map(v=>[v.data.mediaKind,v.data.imageText]),[["image","R$ 29,90"],["video","Promoção só hoje"]]);
  assert.deepEqual(f.contextCalls.map(v=>[v.date,v.time,v.destination]),[["2099-01-17","18:11","feed"],["2099-01-18","19:22","story"]]);
  assert(f.submissions.every(v=>v.data.imageCaption==="Legenda original"));
  await assert.rejects(f.service.confirm(claims(),{...body,items:body.items.map(i=>({...i,imageText:"Alterado depois"}))}),{code:"assistant_request_conflict"});
});
test("unbounded or malformed image information is rejected before calendar admission",async t=>{
  const f=await fixture(t),s=await draft(f);
  for(const imageText of ["x".repeat(301),null,{},"\u0000"]){
    const body=confirmation(s);body.items[0].imageText=imageText;
    await assert.rejects(f.service.confirm(claims(),body),{code:"assistant_input_invalid"});
  }
  assert.equal(f.contextCalls.length,0);assert.equal(f.submissions.length,0);
  const body=confirmation(s);body.items[0].imageText="";await f.service.confirm(claims(),body);await tick();await f.service.processPending();await tick();
  assert.equal(f.submissions[0].data.imageText,undefined);
});
test("expired date is refused before any order or provider generation",async t=>{
  const f=await fixture(t),s=await draft(f),body=confirmation(s);body.items[0].date="2099-01-15";
  await assert.rejects(f.service.confirm(claims(),body),{code:"assistant_schedule_invalid"});assert.equal(f.submissions.length,0);
});
test("video is one video quota and retains the established ten second model",async t=>{
  const f=await fixture(t),s=await draft(f,"video");await f.service.confirm(claims(),confirmation(s));await tick();await f.service.processPending();await tick();
  assert.equal(f.submissions[0].data.mediaKind,"video");assert.equal(f.submissions[0].data.sextou.durationSeconds,10);
  assert.equal(f.submissions[0].data.showcase.videoId,"d0591ca4-1c6a-470a-9f78-57ba4d266b8c");
});
test("changing the conversation invalidates a discarded draft before creation",async t=>{
  const f=await fixture(t),s=await draft(f);f.setOutput({reply:"Certo, vamos mudar o planejamento.",photoDescriptions:[],items:[]});
  await f.service.message(claims(),{requestId:uuid(),message:"Nova arte",photoIds:[]});
  await assert.rejects(f.service.confirm(claims(),confirmation(s)),{code:"assistant_draft_changed"});assert.equal(f.submissions.length,0);
});
test("one shared standalone credit cannot fund an image plus a video",async t=>{
  const f=await fixture(t),p=uuid();await f.service.upload(claims(),p,f.png,"foto.png");
  f.client.artes_mensais_restantes=0;f.client.videos_mensais_restantes=0;f.client.artes_avulsas_restantes=1;
  const item={photoId:p,kind:"image",title:"Imagem",caption:"Oferta",imageText:null,segment:"Loja",date:null,time:null,destination:"both"};
  f.setOutput({reply:"Duas propostas",photoDescriptions:[],items:[item,{...item,kind:"video"}]});
  await assert.rejects(f.service.message(claims(),{requestId:uuid(),message:"Faça uma imagem e um vídeo",photoIds:[p]}),{code:"assistant_balance_required"});
  assert.equal(f.submissions.length,0);
});
test("six messages per minute are allowed and a burst cannot add a seventh paid call",async t=>{
  const f=await fixture(t);for(let n=0;n<6;n++)await f.service.message(claims(),{requestId:uuid(),message:"Planejar",photoIds:[]});
  await assert.rejects(f.service.message(claims(),{requestId:uuid(),message:"Planejar",photoIds:[]}),{code:"assistant_rate_limit"});assert.equal(f.providerCalls.length,6);
});

test("one photo plus an amount uses concise BRL guidance and prepares scheduling without media generation",async t=>{
  const f=await fixture(t),s=await draft(f),body=f.providerCalls[0].body;
  assert.match(body.instructions,/Nunca pergunte se é em reais/);
  assert.match(body.instructions,/Prepare items imediatamente/);
  assert.equal(body.text.format.schema.properties.reply.maxLength,120);
  assert(s.messages.at(-1).text.length<=90);
  assert.equal(s.draft.items[0].imageText,"R$ 39,90");
  assert.equal(f.submissions.length,0);assert.equal(f.contextCalls.length,0);
});

test("sim preserves the same draft, does not spend another chat call and never creates an order",async t=>{
  const f=await fixture(t),before=await draft(f),input={requestId:uuid(),message:"sim",photoIds:[]};
  const after=await f.service.message(claims(),input),repeat=await f.service.message(claims(),input);
  assert.deepEqual(after.draft,before.draft);assert.deepEqual(repeat.draft,before.draft);
  assert.equal(after.messagesUsed,before.messagesUsed);assert.equal(f.providerCalls.length,1);
  assert.equal(f.submissions.length,0);assert.equal(f.contextCalls.length,0);
});

test("a long provider reply is bounded locally with no second call or draft/caption rewrite",async t=>{
  const f=await fixture(t);
  f.setOutput({reply:"Envie uma foto. "+"Explicação desnecessária. ".repeat(40),photoDescriptions:[],items:[]});
  const s=await f.service.message(claims(),{requestId:uuid(),message:"Como enviar?",photoIds:[]});
  assert(s.messages.at(-1).text.length<=120);assert.equal(f.providerCalls.length,1);assert.equal(s.draft,null);
  assert.equal(f.submissions.length,0);
});

test("assistant receives the real photo-to-video capabilities, rather than asking for an uploaded movie",async t=>{
  const f=await fixture(t);
  f.setOutput({reply:"Consigo fazer. Envie o vídeo do lanche.",photoDescriptions:[],items:[]});
  const s=await f.service.message(claims(),{requestId:uuid(),message:"Transforme minha foto em vídeo",photoIds:[]});
  const payload=JSON.parse(f.providerCalls[0].body.input[0].content[0].text);
  assert.equal(payload.capabilities.videoFromPhoto,true);assert.equal(payload.capabilities.uploadVideo,false);
  assert.equal(payload.capabilities.videoSeconds,10);assert.equal(payload.capabilities.voiceNarration,false);
  assert.equal(payload.capabilities.publishDirectlyFromChat,false);
  assert.match(s.messages.at(-1).text,/a partir de uma foto/);assert.doesNotMatch(s.messages.at(-1).text,/envie.*vídeo/i);
  assert.equal(s.draft,null);assert.equal(f.submissions.length,0);
});

test("a provider's false publication claim cannot become an operational acknowledgement",async t=>{
  const f=await fixture(t);f.setOutput({reply:"Publiquei sua arte!",photoDescriptions:[],items:[]});
  const s=await f.service.message(claims(),{requestId:uuid(),message:"Já foi?",photoIds:[]});
  assert.doesNotMatch(s.messages.at(-1).text,/publiquei/i);assert.equal(s.campaigns.length,0);assert.equal(f.submissions.length,0);
});

test("format chosen at confirmation sends one video through the same receiver, preserving photo and caption",async t=>{
  const f=await fixture(t),s=await draft(f),input=confirmation(s);
  input.items[0].kind="video";f.client.artes_mensais_restantes=0;
  const receipt=await f.service.confirm(claims(),input);await tick();await f.service.processPending();await tick();
  assert.equal(f.submissions.length,1);assert.equal(f.submissions[0].data.mediaKind,"video");
  assert.equal(f.submissions[0].data.showcase.videoId,"d0591ca4-1c6a-470a-9f78-57ba4d266b8c");
  assert.equal(f.submissions[0].data.imageCaption,s.draft.items[0].caption);
  const completed=await f.service.state(claims());assert.equal(completed.campaigns[0].afterMessageId,s.messages.at(-1).id);
  assert.equal(completed.campaigns[0].status,"sent");assert.equal(completed.campaigns[0].sent,1);
  assert.equal((await f.service.confirm(claims(),input)).campaignId,receipt.campaignId);assert.equal(f.submissions.length,1);
  await assert.rejects(f.service.confirm(claims(),{...input,items:input.items.map(i=>({...i,kind:"image"}))}),{code:"assistant_request_conflict"});
});

test("a free image credit cannot be converted into a free video at confirmation",async t=>{
  const f=await fixture(t,{free:true}),s=await draft(f),input=confirmation(s);input.items[0].kind="video";
  await assert.rejects(f.service.confirm(claims(),input),{code:"assistant_balance_required"});
  assert.equal(f.contextCalls.length,0);assert.equal(f.submissions.length,0);
});

test("invalid output kind is refused before calendar or production",async t=>{
  const f=await fixture(t),s=await draft(f),input=confirmation(s);input.items[0].kind="audio";
  await assert.rejects(f.service.confirm(claims(),input),{code:"assistant_draft_changed"});assert.equal(f.contextCalls.length,0);
});

test("last photo refers to the last submitted chat attachment, not an unused upload",async t=>{
  const f=await fixture(t),shared=uuid(),unused=uuid();
  await f.service.upload(claims(),shared,f.png,"foto.png");
  f.setOutput({reply:"Diga o que quer criar.",photoDescriptions:[{photoId:shared,description:"Produto na mesa."}],items:[]});
  await f.service.message(claims(),{requestId:uuid(),message:"Minha foto",photoIds:[shared]});
  await f.service.upload(claims(),unused,f.png,"foto-nao-enviada.png");
  f.setOutput({reply:"Vou usar a foto enviada.",photoDescriptions:[],items:[]});
  await f.service.message(claims(),{requestId:uuid(),message:"Use a última foto",photoIds:[]});
  const content=f.providerCalls.at(-1).body.input[0].content,payload=JSON.parse(content[0].text);
  assert.deepEqual(payload.preferredPhotoIds,[shared]);
  assert(payload.recentMessages.some(m=>m.photoIds.includes(shared)));
  assert(!payload.preferredPhotoIds.includes(unused));
  assert.equal(content.filter(c=>c.type==="input_image").length,0);assert.equal(f.submissions.length,0);
});

test("a completed receipt outside the visible history cannot close an unrelated new conversation",async t=>{
  const f=await fixture(t),s=await draft(f);await f.service.confirm(claims(),confirmation(s));await tick();await f.service.processPending();await tick();
  const file=path.join(f.root,hash("assistant-v1\0"+OWNER),"state.json"),raw=JSON.parse(fs.readFileSync(file,"utf8"));
  assert.equal(raw.campaigns[0].status,"sent");
  raw.messages.push(...Array.from({length:40},(_,n)=>({id:uuid(),role:n%2?"assistant":"user",text:"Outro assunto",photoIds:[]})));
  fs.writeFileSync(file,JSON.stringify(raw));
  assert.equal((await f.service.state(claims())).campaigns.length,0);
  assert.equal(JSON.parse(fs.readFileSync(file,"utf8")).campaigns[0].status,"sent");assert.equal(f.submissions.length,1);
});

for (const kind of ["image", "video"]) test(`${kind}: a pending-stage Instagram question shows the notice and preserves the original confirmation`, async t => {
  const f=await fixture(t),before=await draft(f,kind),client=structuredClone(f.client);
  const input={requestId:uuid(),message:"Como conectar meu Instagram?",photoIds:[]};
  const after=await f.service.message(claims(),input),repeat=await f.service.message(claims(),input);
  assert.equal(after.messages.at(-1).text,PENDING_NOTICE);
  assert.deepEqual(after.draft,before.draft);assert.deepEqual(repeat.draft,before.draft);
  assert.equal(after.messagesUsed,before.messagesUsed);assert.equal(repeat.messagesUsed,after.messagesUsed);
  assert.equal(f.providerCalls.length,1);assert.equal(f.submissions.length,0);assert.equal(f.contextCalls.length,0);
  assert.deepEqual(f.client,client);
  const body=confirmation(after),receipt=await f.service.confirm(claims(),body);
  await tick();await f.service.processPending();await tick();
  assert.equal((await f.service.confirm(claims(),body)).campaignId,receipt.campaignId);
  assert.equal(f.submissions.length,1);assert.equal(f.submissions[0].data.mediaKind,kind);
  assert.equal(f.submissions[0].data.imageCaption,before.draft.items[0].caption);
  assert.equal(f.submissions[0].data.imageText,before.draft.items[0].imageText);
});

test("known app help works on a fresh conversation without an AI call, media order or media credit change", async t => {
  const f=await fixture(t),client=structuredClone(f.client);
  const after=await f.service.message(claims(),{requestId:uuid(),message:"Como conectar o Instagram?",photoIds:[]});
  assert.equal(after.draft,null);assert.equal(after.messagesUsed,1);assert.equal(f.providerCalls.length,0);
  assert.equal(f.submissions.length,0);assert.equal(f.contextCalls.length,0);assert.deepEqual(f.client,client);
  const saved=JSON.parse(fs.readFileSync(path.join(f.root,hash("assistant-v1\0"+OWNER),"state.json"),"utf8"));
  assert.equal(Object.values(saved.counters)[0].usd,0);assert.equal(Object.values(saved.attempts)[0].usd,0);
});

test("a general app question cannot replace the pending draft even if the model mistakenly proposes new items", async t => {
  const f=await fixture(t),before=await draft(f),item=before.draft.items[0];
  const {id,requestId,...providerItem}=item;
  f.setOutput({reply:"Preparei outra publicação.",photoDescriptions:[],items:[{...providerItem,imageText:"Texto indevido"}]});
  const after=await f.service.message(claims(),{requestId:uuid(),message:"Por que meu app está mostrando esse aviso?",photoIds:[]});
  assert.deepEqual(after.draft,before.draft);assert.equal(after.messages.at(-1).text,PENDING_NOTICE);
  assert.equal(f.providerCalls.length,1,'the pending-stage notice never calls the model');
  assert.equal(f.submissions.length,0);assert.equal(f.contextCalls.length,0);
});

test("pending-stage conversation and price requests show the notice and preserve photo identity, schedule and captions", async t => {
  const f=await fixture(t),before=await draft(f);
  f.setOutput({reply:"Pode explicar o que você quer mudar?",photoDescriptions:[],items:[]});
  const after=await f.service.message(claims(),{requestId:uuid(),message:"Tenho uma dúvida",photoIds:[]});
  assert.deepEqual(after.draft,before.draft);assert.equal(f.submissions.length,0);
  const {id,requestId,...providerItem}=before.draft.items[0];
  f.setOutput({reply:"Preparei a nova versão.",photoDescriptions:[],items:[{...providerItem,imageText:"R$ 49,90"}]});
  const changed=await f.service.message(claims(),{requestId:uuid(),message:"Mude o valor para 49,90",photoIds:[]});
  assert.deepEqual(changed.draft,before.draft);assert.equal(changed.messages.at(-1).text,PENDING_NOTICE);
  assert.equal(f.providerCalls.length,1);assert.equal(f.contextCalls.length,0);
});

test("asking how to cancel does not discard the proposal or create a calendar order", async t => {
  const f=await fixture(t),before=await draft(f);
  f.setOutput({reply:"Para descartar a preparação, diga: Descarte esta proposta.",photoDescriptions:[],items:[]});
  const after=await f.service.message(claims(),{requestId:uuid(),message:"Como cancelar essa proposta?",photoIds:[]});
  assert.deepEqual(after.draft,before.draft);assert.equal(f.submissions.length,0);assert.equal(f.contextCalls.length,0);
});

test("app help retains the existing message and per-minute limits", async t => {
  const f=await fixture(t);
  for(let n=0;n<6;n++)await f.service.message(claims(),{requestId:uuid(),message:"Como conectar o Instagram?",photoIds:[]});
  await assert.rejects(f.service.message(claims(),{requestId:uuid(),message:"Onde vejo meu login?",photoIds:[]}),{code:"assistant_rate_limit"});
  assert.equal(f.providerCalls.length,0);assert.equal((await f.service.state(claims())).messagesUsed,6);
});

for (const kind of ["image", "video"]) test(`${kind}: pending-stage discovery and plan questions show the notice and preserve the original confirmation`, async t => {
  const f=await fixture(t),before=await draft(f,kind),client=structuredClone(f.client);
  for (const message of [
    "Eu vim pelo Instagram e queria saber mais sobre",
    "Quero saber sobre esse app",
    "Quanto custa?",
    "Qual plano tem 4 vídeos?"
  ]) {
    const after=await f.service.message(claims(),{requestId:uuid(),message,photoIds:[]});
    assert.equal(after.messages.at(-1).text,PENDING_NOTICE);assert.deepEqual(after.draft,before.draft);
  }
  assert.equal(f.providerCalls.length,1);assert.deepEqual(f.client,client);assert.equal(f.submissions.length,0);
  const body=confirmation(before);await f.service.confirm(claims(),body);await tick();await f.service.processPending();await tick();
  await f.service.confirm(claims(),body);assert.equal(f.submissions.length,1);assert.equal(f.submissions[0].data.mediaKind,kind);
});

test("unknown app questions on a fresh conversation receive catalog/account facts without billing changes", async t => {
  const f=await fixture(t),before=await f.service.state(claims()),client=structuredClone(f.client);
  f.setOutput({reply:"O app prepara divulgações de diferentes ramos com suas fotos e informações.",photoDescriptions:[],items:[]});
  const after=await f.service.message(claims(),{requestId:uuid(),message:"Minha loja é de roupas. Como o app pode ajudar?",photoIds:[]});
  const payload=JSON.parse(f.providerCalls.at(-1).body.input[0].content[0].text);
  assert.deepEqual(payload.currentCatalog.map(p=>p.price),[69,99,139,199,259]);
  assert.equal(payload.plan.active,true);assert.equal(payload.plan.name,"Empresarial");assert.equal(payload.trialImages,0);
  assert.deepEqual(after.draft,before.draft);assert.deepEqual(f.client,client);
  assert.equal(f.submissions.length,0);assert.equal(f.contextCalls.length,0);
});

for (const kind of ["image","video"]) test(`${kind}: blank caption uses My Images caption service once before the same receiver admission`,async t=>{
  const f=await fixture(t),blank=await draft(f,kind,{caption:""});
  assert.equal(blank.draft.items[0].caption,"");assert.equal(f.captionCalls.length,0);
  const client=structuredClone(f.client),body=confirmation(blank),confirmed=await f.service.confirm(claims(),body);
  await tick();await f.service.processPending();await tick();await f.service.confirm(claims(),body);await f.service.processPending();
  assert.equal(f.captionCalls.length,1);assert.equal(f.submissions.length,1);
  const generated=f.captionCalls[0],submitted=f.submissions[0],row=blank.draft.items[0];
  assert.equal(generated.input.requestId,row.requestId);assert.equal(generated.input.ticket,submitted.data.appCalendar.ticket);
  assert.equal(generated.input.guidance,"Informação autorizada para a publicação: R$ 39,90");
  assert.equal(generated.input.mediaKind,kind==="video"?"video":undefined);
  assert.equal(generated.file.path,path.join(f.root,hash("assistant-v1\0"+OWNER),row.photoId+".png"));
  assert.equal(generated.file.mimetype,"image/png");assert.equal(submitted.data.imageCaption,"Confira esta oferta por R$ 39,90!");
  assert.equal(submitted.data.mediaKind,kind);assert.equal(submitted.key,hash(row.requestId));assert.deepEqual(f.client,client);
  const stored=JSON.parse(fs.readFileSync(path.join(f.root,hash("assistant-v1\0"+OWNER),"state.json"),"utf8"));
  assert.equal(stored.campaigns.find(c=>c.id===confirmed.campaignId).items[0].caption,submitted.data.imageCaption);
});

test("a customer caption is preserved exactly and never calls caption AI",async t=>{
  const f=await fixture(t),s=await draft(f);await f.service.confirm(claims(),confirmation(s));await tick();await f.service.processPending();await tick();
  assert.equal(f.captionCalls.length,0);assert.equal(f.submissions[0].data.imageCaption,s.draft.items[0].caption);
});

for(const option of ["captionFailure","blankCaption"])test(`${option}: no receiver submission or automatic repetition after unconfirmed caption`,async t=>{
  const f=await fixture(t,{[option]:true}),blank=await draft(f,"image",{caption:""});
  await f.service.confirm(claims(),confirmation(blank));await tick();await f.service.processPending();await tick();
  await f.service.processPending();assert.equal(f.captionCalls.length,1);assert.equal(f.submissions.length,0);
  const c=(await f.service.state(claims())).campaigns[0];assert.equal(c.status,"needs_attention");assert.equal(c.error,"assistant_caption_preserved");
});

test("a generated caption survives a later receiver failure and is not regenerated automatically",async t=>{
  const f=await fixture(t,{submitFailure:true}),blank=await draft(f,"image",{caption:""});
  await f.service.confirm(claims(),confirmation(blank));await tick();await f.service.processPending();await tick();await f.service.processPending();
  assert.equal(f.captionCalls.length,1);assert.equal(f.submissions.length,1);
  const stored=JSON.parse(fs.readFileSync(path.join(f.root,hash("assistant-v1\0"+OWNER),"state.json"),"utf8"));
  assert.equal(stored.campaigns[0].items[0].caption,"Confira esta oferta por R$ 39,90!");assert.equal(stored.campaigns[0].status,"needs_attention");
});

for(const kind of ["image","video"])test(`${kind}: customer visual directions reach existing receiver notes separately from caption and visible text`,async t=>{
  const f=await fixture(t);
  const message="Deixe o fundo mais verde-escuro, mantenha o lanche e coloque a logo pequena no canto direito.";
  const visualInstructions="Fundo verde-escuro; preservar o lanche e suas cores; logo pequena no canto direito; acabamento limpo.";
  const changed=await draft(f,kind,{visualInstructions},message),item=changed.draft.items[0];
  assert.equal(changed.draft.clientRequest,message);assert.equal(changed.draft.items[0].visualInstructions,visualInstructions);
  await f.service.message(claims(),{requestId:uuid(),message:"Como conectar o Instagram?",photoIds:[]});
  const body=confirmation(changed);await f.service.confirm(claims(),body);await tick();await f.service.processPending();await tick();
  await f.service.confirm(claims(),body);assert.equal(f.submissions.length,1);
  const data=f.submissions[0].data;assert.match(data.notes,/Orientação visual do cliente — iA4tube/);
  assert(data.notes.includes(visualInstructions));assert(data.notes.includes(message));
  assert.equal(data.imageCaption,item.caption);assert.equal(data.imageText,item.imageText);assert.equal(data.mediaKind,kind);
  assert.equal(f.contextCalls.length,1);assert.equal(f.captionCalls.length,0);
});

test("photo-specific visual guidance stays with the correct photo in a multi-image draft",async t=>{
  const f=await fixture(t),a=uuid(),b=uuid();await f.service.upload(claims(),a,f.png,"a.png");await f.service.upload(claims(),b,f.png,"b.png");
  const make=(photoId,direction)=>({photoId,kind:"image",title:"Oferta",caption:"Legenda",imageText:null,segment:"Comércio",visualInstructions:direction,date:"2099-01-17",time:"18:05",destination:"both"});
  f.setOutput({reply:"Preparei.",photoDescriptions:[],items:[make(a,"Fundo verde e logo no canto direito."),make(b,"Preservar foto e adicionar só a logo.")]});
  const s=await f.service.message(claims(),{requestId:uuid(),message:"A primeira verde e a segunda só com a logo",photoIds:[a,b]});
  await f.service.confirm(claims(),confirmation(s));await tick();await f.service.processPending();await tick();
  assert.equal(f.submissions.length,2);assert(f.submissions[0].data.notes.includes("Fundo verde e logo no canto direito."));
  assert(f.submissions[1].data.notes.includes("Preservar foto e adicionar só a logo."));
});

test("one-off Story balance reaches the chat, prepares Story-only and refuses a later Feed override",async t=>{
  const f=await fixture(t,{free:true,trialCount:0});
  const storyQuota = require("../src/billing/story-quota");
  storyQuota.credit(f.client, "synthetic-story-payment", "synthetic-story-purchase", "today", storyQuota.LEGACY_STORY_PACKAGE.id);
  const s=await draft(f);
  assert.equal(s.storyImages,5);assert.equal(s.images,5);assert.equal(s.videos,0);
  assert.equal(s.draft.items[0].destination,"story");
  const input=confirmation(s); input.items[0].destination="both";
  await assert.rejects(f.service.confirm(claims(),input),{code:"assistant_balance_required"});
  assert.equal(f.submissions.length,0);assert.equal(require("../src/billing/story-quota").remaining(f.client),5);
});
