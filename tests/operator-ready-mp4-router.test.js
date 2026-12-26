"use strict";
const {test}=require("node:test"),assert=require("node:assert/strict");
const express=require("express"),fs=require("node:fs"),os=require("node:os"),path=require("node:path");
const {createOperatorVideoRouter}=require("../src/operator-ready-mp4/router");
test("operator endpoints validate runner, refuse web origins and clean up multipart video",async t=>{
  const tmp=fs.mkdtempSync(path.join(os.tmpdir(),"operator-mp4-"));
  const app=express();let uploads=0;
  app.use("/v",createOperatorVideoRouter({tmp,
    authenticate:(req,res,next)=>{req.user={bot_runner:req.get("x-test")==="runner"};next()},
    admin:()=>true,execute:async(action,details)=>{
      if(action==="schedule"){
        assert.equal(details.fields.caption,"Teste 💚");assert.equal(details.file.size,14);
        uploads++;
      }
      return {ok:true,action,id:"a".repeat(64),state:"accepted",date:"2026-12-25",time:"21:38"};
    }}));
  const server=await new Promise(resolve=>{const live=app.listen(0,"127.0.0.1",()=>resolve(live))});
  t.after(()=>{server.close();fs.rmSync(tmp,{recursive:true,force:true})});
  const url="http://127.0.0.1:"+server.address().port+"/v/";
  const headers={"x-test":"runner"};
  assert.equal((await fetch(url+"contas")).status,403);
  assert.equal((await fetch(url+"contas",{headers:{...headers,origin:"https://example.invalid"}})).status,403);
  assert.equal((await fetch(url+"contas",{headers})).status,200);
  assert.equal((await fetch(url+"agendar",{method:"POST",headers})).status,403);
  const body=new FormData();
  for(const k of ["account","date","time","sha256","caption"])body.set(k,"Teste 💚");
  body.set("video",new Blob([Buffer.alloc(14)],{type:"video/mp4"}),"video.mp4");
  const r=await fetch(url+"agendar",{method:"POST",headers:{...headers,"x-operator-at":"1234567890","x-operator-proof":"A".repeat(86)},body});
  assert.equal((await r.json()).action,"schedule");
  assert.equal(uploads,1);
  for(let n=0;n<20&&fs.readdirSync(tmp).length;n++)await new Promise(res=>setTimeout(res,10));
  assert.deepEqual(fs.readdirSync(tmp),[]);
});
