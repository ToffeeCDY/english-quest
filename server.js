// English Quest multiplayer server. Requires Node.js 20+ and PostgreSQL.
"use strict";
const http=require("node:http"),fs=require("node:fs"),path=require("node:path"),crypto=require("node:crypto");
const PORT=Number(process.env.PORT||3000),HOST=process.env.HOST||"0.0.0.0";
let db={users:{},sessions:{},duels:{}};
const now=()=>Date.now(),id=()=>crypto.randomBytes(18).toString("hex"),hash=s=>crypto.createHash("sha256").update(s).digest("hex");
let pool,revision,pending=Promise.resolve(),storageFault=false;
async function initStorage(){
 if(!process.env.DATABASE_URL)throw Error("DATABASE_URL is required");
 const {Pool}=require("pg");
 const url=new URL(process.env.DATABASE_URL);
 if(!["postgres:","postgresql:"].includes(url.protocol))throw Error("Invalid database URL");
 url.searchParams.set("sslmode","verify-full");
 pool=new Pool({connectionString:url.toString(),max:3,connectionTimeoutMillis:20000,idleTimeoutMillis:30000});
 pool.on("error",()=>console.error("PostgreSQL idle connection error"));
 await pool.query("CREATE TABLE IF NOT EXISTS english_quest_state (id integer PRIMARY KEY, revision bigint NOT NULL, state jsonb NOT NULL)");
 await pool.query("INSERT INTO english_quest_state (id,revision,state) VALUES (1,0,$1::jsonb) ON CONFLICT (id) DO NOTHING",[JSON.stringify(db)]);
 const result=await pool.query("SELECT revision,state FROM english_quest_state WHERE id=1");
 if(result.rowCount!==1)throw Error("Database initialization failed");
 revision=result.rows[0].revision;db=result.rows[0].state;
 let changed=false;
 for(const d of Object.values(db.duels))if(d.status==="active"){d.status="cancelled";d.reason="เซิร์ฟเวอร์เริ่มใหม่";d.ended=now();changed=true}
 for(const [token,s] of Object.entries(db.sessions))if(s.expires<=now()){delete db.sessions[token];changed=true}
 if(changed){persist();await pending;if(storageFault)throw Error("Database write failed")}
}
// Serialize writes and use a revision check to prevent two instances overwriting each other.
function persist(){
 const snapshot=JSON.stringify(db);
 pending=pending.then(async()=>{
  if(storageFault)return;
  const r=await pool.query("UPDATE english_quest_state SET state=$1::jsonb, revision=revision+1 WHERE id=1 AND revision=$2::bigint RETURNING revision",[snapshot,revision]);
  if(r.rowCount!==1)throw Error("Revision conflict");
  revision=r.rows[0].revision;
 }).catch(()=>{storageFault=true;console.error("Database write failed or another instance is running. Restart a single instance after checking the database.")});
}
const presence=new Map(),limits=new Map();
const levels=["L0","A1","A2","B1","B2","C1"];
// prompt, options, correct index. Answers remain on the server.
const questions={
 L0:[
 ["Hello แปลว่าอะไร?","สวัสดี|ขอบคุณ|ลาก่อน",0],["คำว่า cat หมายถึงอะไร?","สุนัข|แมว|นก",1],
 ["Thank you แปลว่าอะไร?","ขอโทษ|สวัสดี|ขอบคุณ",2],["คำว่า water หมายถึงอะไร?","น้ำ|ไฟ|ขนม",0],
 ["one คือเลขใด?","2|1|3",1],["red คือสีอะไร?","เขียว|น้ำเงิน|แดง",2]
 ],
 A1:[
 ["I _____ happy.","am|is|are",0],["She _____ games every day.","play|plays|playing",1],
 ["My friends _____ me laugh.","makes|make|is",1],["What _____ your name?","are|am|is",2],
 ["I _____ play after school. (ปกติ)","usually|yesterday|now",0],["We play _____ Saturday.","in|on|at",1]
 ],
 A2:[
 ["Yesterday, I _____ home early.","go|went|going",1],["I have _____ my homework.","finish|finished|finishing",1],
 ["This game is _____ than that one.","more difficult|most difficult|difficult",0],
 ["We _____ playing when it rained.","were|was|are",0],["I want _____ English.","speak|speaking|to speak",2],
 ["There aren't _____ players here.","much|many|anyone",1]
 ],
 B1:[
 ["If I had time, I _____ practice more.","will|would|am",1],["I've lived here _____ two years.","since|for|during",1],
 ["She asked where I _____.","was going|am I going|going",0],["I look forward to _____ you.","see|seeing|saw",1],
 ["By the time we arrived, they _____ left.","have|had|were",1],["Choose the meaning of give up.","stop trying|start again|help out",0]
 ],
 B2:[
 ["Had I known, I _____ earlier.","would have left|will leave|would leave",0],
 ["She insisted _____ the instructions.","to read|on reading|read",1],["The report should _____ by Friday.","be completed|completed|completing",0],
 ["We need a solution _____ everyone can agree.","which|on which|what",1],
 ["In spite of means…","despite|because of|instead of",0],["He denied _____ the message.","to send|sending|send",1]
 ],
 C1:[
 ["Rarely _____ such a convincing argument.","I have heard|have I heard|I heard",1],
 ["The proposal is contingent _____ funding.","to|on|with",1],
 ["Not until later _____ the implications.","we understood|did we understand|we had understood",1],
 ["The evidence is insufficient to _____ that claim.","substantiate|implement|postpone",0],
 ["Were it not for her advice, we _____ in trouble now.","will be|would be|had been",1],
 ["The findings were _____ from a small sample.","drawn|made out|taken up",0]
 ]
};
function shuffle(a){a=[...a];for(let i=a.length-1;i>0;i--){const j=crypto.randomInt(i+1);[a[i],a[j]]=[a[j],a[i]]}return a}
function makeRound(d,at){
 const level=Math.min(d.round,levels.length-1),bank=questions[levels[level]];
 let used=d.used[levels[level]]||[];if(used.length===bank.length)used=[];
 const ix=shuffle(bank.map((_,i)=>i).filter(i=>!used.includes(i)))[0];
 d.used[levels[level]]=[...used,ix];const q=bank[ix],order=shuffle(q[1].split("|").map((_,i)=>i));
 d.question={prompt:q[0],options:order.map(i=>q[1].split("|")[i]),answer:order.indexOf(q[2]),level:levels[level]};
 d.answers={};d.starts=at+3000;d.deadline=d.starts+20000;
}
function finish(d,winner,reason){
 d.status="finished";d.winner=winner;d.loser=d.a===winner?d.b:d.a;d.reason=reason;d.ended=now();
 const w=db.users[winner],l=db.users[d.loser];w.coins++;w.streak++;w.wins++;l.streak=0;l.losses++;
 d.homework={status:"required",text:"",words:0};
}
function tick(){
 const t=now();let changed=false;
 for(const d of Object.values(db.duels)){
  if(d.status==="pending"&&t>d.expires){d.status="expired";changed=true}
  if(d.status!=="active")continue;
  const aOnline=t-(presence.get(d.a)||0)<45000,bOnline=t-(presence.get(d.b)||0)<45000;
  if(!aOnline||!bOnline){
   if(!aOnline&&!bOnline){d.status="cancelled";d.reason="ผู้เล่นทั้งสองออกจากเกม";d.ended=t}
   else finish(d,aOnline?d.a:d.b,"คู่แข่งขาดการเชื่อมต่อเกิน 45 วินาที");
   changed=true;continue;
  }
  if(t>=d.deadline||(Object.hasOwn(d.answers,d.a)&&Object.hasOwn(d.answers,d.b))){
   const ac=d.answers[d.a]===d.question.answer,bc=d.answers[d.b]===d.question.answer;
   if(ac!==bc){finish(d,ac?d.a:d.b,"อีกฝ่ายตอบผิดหรือหมดเวลา");changed=true}
   else{d.round++;makeRound(d,t);changed=true}
  }
 }
 if(changed)persist();
}
async function send(res,status,obj,headers={}){
 await pending;
 if(storageFault){status=503;obj={error:"ฐานข้อมูลขัดข้อง กรุณาติดต่อผู้ดูแล"};headers={}}
 res.writeHead(status,{"Content-Type":"application/json; charset=utf-8","Cache-Control":"no-store","X-Content-Type-Options":"nosniff",...headers});res.end(JSON.stringify(obj));
}
function publicUser(u){return {id:u.id,name:u.name,coins:u.coins,streak:u.streak,wins:u.wins,losses:u.losses,title:u.streak>=3?"Undefeated":""}}
function view(d,uid){
 const v={id:d.id,status:d.status,a:publicUser(db.users[d.a]),b:publicUser(db.users[d.b]),round:d.round,reason:d.reason||"",winner:d.winner||null,loser:d.loser||null,expires:d.expires};
 if(d.status==="active"){v.starts=d.starts;v.deadline=d.deadline;v.question={prompt:d.question.prompt,options:d.question.options,level:d.question.level};v.answered=Object.hasOwn(d.answers,uid)}
 if(d.homework){v.homework={status:d.homework.status,words:d.homework.words};if(uid===d.a||uid===d.b)v.homework.text=d.homework.text}
 return v;
}
function cookieToken(req){const m=(req.headers.cookie||"").match(/(?:^|;\s*)eq_session=([a-f0-9]{64})(?:;|$)/);return m?m[1]:""}
function auth(req){const token=cookieToken(req),s=token&&db.sessions[hash(token)];return s&&s.expires>now()?db.users[s.uid]:null}
function session(res,uid){
 const token=crypto.randomBytes(32).toString("hex");db.sessions[hash(token)]={uid,expires:now()+30*86400000};persist();
 send(res,200,{user:publicUser(db.users[uid])},{"Set-Cookie":"eq_session="+token+"; HttpOnly; SameSite=Lax; Path=/; Max-Age=2592000"+(process.env.SECURE_COOKIE==="1"?"; Secure":"")});
}
function passwordHash(p,salt){return crypto.scryptSync(p,salt,64).toString("hex")}
function active(uid){return Object.values(db.duels).some(d=>d.status==="active"&&(d.a===uid||d.b===uid))}
function outgoing(uid){return Object.values(db.duels).some(d=>d.status==="pending"&&d.a===uid)}
function wordCount(s){return (s.trim().match(/[A-Za-z]+(?:['’-][A-Za-z]+)*/g)||[]).length}
async function body(req){
 let chunks=[],size=0;for await(const c of req){size+=c.length;if(size>24000)throw Error("body");chunks.push(c)}
 return JSON.parse(Buffer.concat(chunks).toString("utf8")||"{}");
}
function limited(key,max,ms){const t=now(),v=limits.get(key)||{n:0,until:t+ms};if(t>v.until){v.n=0;v.until=t+ms}v.n++;limits.set(key,v);return v.n>max}
const server=http.createServer(async(req,res)=>{
 try{
  const url=new URL(req.url,"http://localhost"),route=url.pathname;
  if(req.method==="GET"&&(route==="/"||route==="/english-quest.html")){
   const file=path.join(__dirname,"english-quest.html");res.writeHead(200,{"Content-Type":"text/html; charset=utf-8","X-Content-Type-Options":"nosniff"});fs.createReadStream(file).pipe(res);return;
  }
  if(storageFault)return send(res,503,{error:"ฐานข้อมูลขัดข้อง"});
  if(!route.startsWith("/api/"))return send(res,404,{error:"ไม่พบหน้า"});
  if(req.method!=="GET"&&req.method!=="POST")return send(res,405,{error:"Method not allowed"});
  if(req.method==="POST"){
   const origin=req.headers.origin;
   if(!origin||new URL(origin).host!==req.headers.host)return send(res,403,{error:"คำขอไม่ถูกต้อง"});
   if(!String(req.headers["content-type"]||"").startsWith("application/json"))return send(res,415,{error:"JSON required"});
  }
  tick();const u=auth(req);if(u)presence.set(u.id,now());
  if(route==="/api/session"&&req.method==="GET")return send(res,200,{user:u?publicUser(u):null});
  if((route==="/api/login"||route==="/api/register")&&req.method==="POST"){
   if(limited(req.socket.remoteAddress+":auth",20,600000))return send(res,429,{error:"ลองใหม่ภายหลัง"});
   const b=await body(req),name=String(b.name||"").trim(),pw=String(b.password||"");
   if(!/^[a-zA-Z0-9_\u0E00-\u0E7F]{3,24}$/.test(name)||pw.length<8||pw.length>128)return send(res,400,{error:"ชื่อ 3–24 ตัว ใช้ตัวอักษร ตัวเลข หรือ _ และรหัสผ่าน 8–128 ตัว"});
   const found=Object.values(db.users).find(x=>x.name.toLowerCase()===name.toLowerCase());
   if(route==="/api/register"){
    if(found)return send(res,409,{error:"ชื่อนี้ถูกใช้แล้ว"});
    const salt=id(),uid=id();db.users[uid]={id:uid,name,salt,password:passwordHash(pw,salt),coins:0,streak:0,wins:0,losses:0};return session(res,uid);
   }
   if(!found||!crypto.timingSafeEqual(Buffer.from(found.password,"hex"),Buffer.from(passwordHash(pw,found.salt),"hex")))return send(res,401,{error:"ชื่อหรือรหัสผ่านไม่ถูกต้อง"});
   return session(res,found.id);
  }
  if(!u)return send(res,401,{error:"กรุณาเข้าสู่ระบบ"});
  if(route==="/api/logout"&&req.method==="POST"){delete db.sessions[hash(cookieToken(req))];persist();return send(res,200,{ok:true},{"Set-Cookie":"eq_session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0"})}
  if(route==="/api/state"&&req.method==="GET"){
   const duels=Object.values(db.duels).filter(d=>d.a===u.id||d.b===u.id).sort((a,b)=>b.created-a.created).map(d=>view(d,u.id));
   return send(res,200,{user:publicUser(u),duels,serverTime:now()});
  }
  if(route==="/api/challenge"&&req.method==="POST"){
   if(limited(u.id+":challenge",10,60000))return send(res,429,{error:"ส่งคำท้าบ่อยเกินไป"});
   const b=await body(req),op=Object.values(db.users).find(x=>x.name.toLowerCase()===String(b.name||"").trim().toLowerCase());
   if(!op||op.id===u.id)return send(res,400,{error:"ไม่พบคู่แข่ง หรือเป็นชื่อของคุณเอง"});
   if(active(u.id)||active(op.id)||outgoing(u.id))return send(res,409,{error:"ผู้เล่นกำลังดวล หรือคุณมีคำท้าค้างอยู่"});
   if(Object.values(db.duels).filter(d=>d.status==="pending"&&d.b===op.id).length>=10)return send(res,409,{error:"ผู้เล่นนี้มีคำท้ารอจำนวนมาก"});
   const did=id();db.duels[did]={id:did,a:u.id,b:op.id,status:"pending",created:now(),expires:now()+900000,round:0,used:{}};persist();return send(res,200,{ok:true});
  }
  const m=route.match(/^\/api\/duel\/([a-f0-9]{36})\/(accept|decline|cancel|answer|homework)$/);
  if(m&&req.method==="POST"){
   const d=db.duels[m[1]],action=m[2];if(!d||![d.a,d.b].includes(u.id))return send(res,404,{error:"ไม่พบการดวล"});
   const b=await body(req);tick();
   if(action==="accept"&&d.status==="pending"&&u.id===d.b&&now()-(presence.get(d.a)||0)>15000)return send(res,409,{error:"ผู้ท้ายังไม่ได้ออนไลน์ กรุณารอให้ผู้ท้าเปิดเว็บก่อน"});
   if(action==="accept"&&d.status==="pending"&&u.id===d.b&&!active(d.a)&&!active(d.b)){
    for(const other of Object.values(db.duels))if(other.id!==d.id&&other.status==="pending"&&[other.a,other.b].some(x=>x===d.a||x===d.b))other.status="cancelled";
    d.status="active";presence.set(d.a,now());presence.set(d.b,now());makeRound(d,now());
   }else if(action==="decline"&&d.status==="pending"&&u.id===d.b){d.status="declined"}
   else if(action==="cancel"&&d.status==="pending"&&u.id===d.a){d.status="cancelled"}
   else if(action==="answer"&&d.status==="active"){
    if(b.round!==d.round||now()<d.starts||now()>=d.deadline||Object.hasOwn(d.answers,u.id)||!Number.isInteger(b.choice)||b.choice<0||b.choice>=d.question.options.length)return send(res,409,{error:"รอบนี้ตอบไม่ได้แล้ว"});
    d.answers[u.id]=b.choice;
   }else if(action==="homework"&&d.status==="finished"&&u.id===d.loser&&d.homework.status==="required"){
    const text=String(b.text||"").trim(),words=wordCount(text);
    if(text.length>10000||words<200)return send(res,400,{error:"ต้องมีคำภาษาอังกฤษอย่างน้อย 200 คำ และไม่เกิน 10,000 ตัวอักษร"});
    d.homework={status:"submitted",text,words,submitted:now()};
   }else return send(res,409,{error:"ดำเนินการไม่ได้ในสถานะนี้"});
   persist();tick();return send(res,200,{ok:true});
  }
  return send(res,404,{error:"ไม่พบรายการ"});
 }catch(e){if(!res.headersSent)send(res,400,{error:"คำขอไม่ถูกต้อง"});else res.end()}
});
async function start(){
 await initStorage();
 setInterval(()=>{try{if(!storageFault)tick()}catch(e){console.error("Duel timer error")}},500).unref();
 server.listen(PORT,HOST,()=>console.log("English Quest listening on port "+PORT));
}
start().catch(()=>{console.error("Cannot start. Check DATABASE_URL and database access.");process.exitCode=1;if(pool)pool.end().catch(()=>{})});
