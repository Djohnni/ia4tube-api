"use strict";
const express=require("express"), multer=require("multer"), fs=require("node:fs/promises");
const allowedErrors=new Set(["op_ineligible","op_unavailable","op_consent","op_fields","op_caption","op_time","op_proof",
  "op_not_found","op_destination","op_source","op_taken","op_media","op_gate","op_pending","op_busy"]);
function createOperatorVideoRouter({authenticate,admin,execute,tmp}){
  const router=express.Router(), receive=multer({dest:tmp,limits:{files:1,fields:5,parts:7,fieldSize:8192,fileSize:100*1024*1024+1}}).single("video");
  let uploading=false;
  function failure(res,err){
    const safe=allowedErrors.has(err?.code);
    const code=safe?err.code:["calendar_import_time_occupied","calendar_import_submission_time_occupied"].includes(err?.code)?"op_taken":"op_unavailable";
    const diag=/^(import_|calendar_|op_|ready_video_|social_|LIMIT_)[a-zA-Z_]{1,85}$/.test(err?.code)?err.code:"other";
    console.warn("[operator-reel]",code,diag);
    return res.status(safe&&Number.isInteger(err.statusCode)?err.statusCode:503).json({ok:false,code,message:"Confira a conta, o horário e o arquivo antes de continuar."});
  }
  router.use((req,res,next)=>{
    res.set("Cache-Control","private, no-store");
    if(req.headers.origin||req.headers["sec-fetch-site"]||Object.keys(req.query).length)return res.status(403).json({ok:false,code:"op_origin"});
    return next();
  },authenticate,(req,res,next)=>{
    if(req.user?.bot_runner!==true||!admin(req))return res.status(403).json({ok:false,code:"op_access"});
    next();
  });
  router.get("/contas",async(req,res)=>{
    try {return res.json(await execute("accounts"))}catch(e){return failure(res,e)}
  });
  router.get("/status/:id",async(req,res)=>{
    try {return res.json(await execute("status",{id:req.params.id}))}catch(e){return failure(res,e)}
  });
  router.post("/agendar",async(req,res)=>{
    if(uploading)return failure(res,{code:"op_busy",statusCode:409});
    if(!req.is("multipart/form-data")||!/^\d{10}$/.test(req.get("X-Operator-At")||"")||
       !/^[\w-]{86}$/.test(req.get("X-Operator-Proof")||""))return failure(res,{code:"op_proof",statusCode:403});
    uploading=true;
    try{
      await new Promise((resolve,reject)=>receive(req,res,e=>e?reject(e):resolve()));
      const receipt=await execute("schedule",{fields:req.body,headers:req.headers,file:req.file});
      console.info("[operator-reel]",receipt.id?.slice(0,12),receipt.state,receipt.date,receipt.time);
      return res.json(receipt);
    }catch(e){return failure(res,e)}
    finally{
      if(req.file?.path)await fs.unlink(req.file.path).catch(()=>{});
      uploading=false;
    }
  });
  return router;
}
module.exports={createOperatorVideoRouter};
