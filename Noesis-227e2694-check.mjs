import {buildServer} from './apps/server/dist/main.js'
import {createServer} from 'node:http'
import {randomUUID} from 'node:crypto'
import {setTimeout as wait} from 'node:timers/promises'
import {readFileSync,mkdtempSync,writeFileSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
const tmp=mkdtempSync(tmpdir()+'/noesis-check-')
writeFileSync(tmp+'/key',randomUUID(),{mode:0o600})
import Database from 'better-sqlite3'
import {execFileSync} from 'node:child_process'
const wires=[]
const calls=[], stages=[], failures=[]
function check(ok,name){console.log(ok?'PASS':'FAIL',name);if(!ok)failures.push(name)}
const mock=createServer(async(q,s)=>{
 let t='';for await(const x of q)t+=x
 const b=JSON.parse(t);wires.push(t);calls.push([b.model,b.messages.length,Object.keys(b),b.reasoning,b["reasoning.effort"],b.tools?.length,t.includes("FIRSTMARK")])
 s.writeHead(200,{'content-type':'text/event-stream'})
 for(const [content,finish_reason] of [[stages.length?JSON.stringify(stages.shift()):'REPLY',null],['','stop']])s.write('data: '+JSON.stringify({choices:[{index:0,delta:{content},finish_reason}]})+'\n\n')
 s.end('data: [DONE]\n\n')
})
await new Promise(r=>mock.listen(0,'127.0.0.1',r))
const {app,db,worker}=await buildServer({webRoot:process.cwd()+'/apps/web/dist',dataDir:tmp+'/data',masterKeyPath:tmp+'/key',logLevel:'error'})
let cookie=''
async function req(path,payload){
const r=await app.inject({method:payload?'POST':'GET',url:'/api/v1/'+path,payload,headers:cookie?{cookie}:{}})
if(r.cookies.length)cookie=r.cookies.map(c=>c.name+'='+c.value).join('; ')
if(r.statusCode>=400)throw Error(path+' '+r.statusCode+' '+r.body.slice(0,240))
if(path.endsWith('events')) console.log(r.headers['content-type'])
return r.json()
}
let browser;try{
await req('bootstrap',{setupSecret:readFileSync(tmp+'/data/setup-secret','utf8').trim(),password:randomUUID()})
const {connection}=await req('connections',{name:'fixture',kind:'chat_completions',baseUrl:'http://127.0.0.1:'+mock.address().port,defaultModelId:'model-A',modelIds:['model-A']})
await req('connections/'+connection.id+'/models',{modelIds:['model-A','local:8b'],defaultModelId:'model-A'})
const url=await app.listen({port:0,host:'127.0.0.1'})
const {chromium}=await import('@playwright/test')
browser=await chromium.launch()
const page=await browser.newPage()
page.setDefaultTimeout(5000)
await page.context().addCookies([{name:cookie.split('=')[0],value:cookie.slice(cookie.indexOf('=')+1),url}])
page.on('response',r=>{if(/events|turns|actions/.test(r.url())) console.log(r.url().split('/').pop(),r.status(),r.headers()['content-type'])})
page.on('pageerror',e=>console.log(e.message))
try{await page.goto(url)
await page.getByRole('button',{name:/New chat/i}).first().click()
await page.locator('.model-picker').waitFor({state:'attached'})
const optLabel=(await page.locator('.model-picker').locator('option',{hasText:'local:8b'}).first().textContent()).trim()
await page.locator('.model-picker').selectOption({label:optLabel})
await page.locator('textarea').fill('FIRSTMARK')
await page.locator('textarea').press('Enter')
await wait(3200)
console.log('wire',calls,'db',db.prepare('select content,status from messages').all(),'visible',await page.getByText('REPLY').count(),'stop',await page.locator('[aria-label="Stop generation"]').count())
check(calls[0]?.[0]==='local:8b','Preserve model ID local:8b')
check((await page.getByText('REPLY').count())===1,'Browser renders REPLY')
check(!(await page.locator('[aria-label="Stop generation"]').count()),'Terminal clears Stop')
if(await page.locator('[aria-label="Stop generation"]').count())await page.locator('[aria-label="Stop generation"]').click()
await wait(500)
const up=page.waitForResponse(r=>r.url().includes('/sources/upload'))
await page.locator('input[type=file]').setInputFiles({name:'note.txt',mimeType:'text/plain',buffer:Buffer.from('DISCARDME929')})
console.log('upload',(await up).status())
await page.getByLabel('Remove attachment').click()
await page.locator('textarea').fill('SECONDTURN')
await page.locator('textarea').press('Enter')
await wait(2000)
check(wires.length===2&&wires[1].includes('FIRSTMARK')&&wires[1].includes('SECONDTURN'),'browser followup')
check(wires.length===2&&!wires[1].includes('DISCARDME929'),'removed file absent from wire')
console.log('count',wires.length,'removed marker',wires.at(-1).includes('DISCARDME929'))
await page.locator('textarea').fill('THIRDTURN')
await page.locator('textarea').press('Enter')
await wait(2000)
check(wires.length===3&&wires[2].includes('SECONDTURN')&&wires[2].includes('FIRSTMARK'),'third browser turn')
}catch(e){check(false,'Browser interaction');console.log(e.message.slice(0,200), (await page.locator('body').innerText()).slice(0,200))}
calls.length=0
const {chat}=await req('chats',{title:'probe'})
for(const [text,workScope] of [['FIRSTMARK','chat'],['recall','chat'],['plan','write']]){
const r=await req('chats/'+chat.id+'/turns',{text,workScope,effort:'high',budget:{maxModelCalls:1},idempotencyKey:randomUUID()})
let run
for(let i=0;i<60;i++){await wait(100);run=(await req('runs/'+r.runId)).run;if(!['queued','running'].includes(run.state))break}
if(text==='recall')check(calls[0]?.[6]&&calls[0]?.[1]>=3,'Prior user and assistant included')
if(text==='plan')check(calls.length<=1&&calls.length===JSON.parse(run.consumed_json).modelCalls,'Paid attempts within cap and counted')
console.log(workScope,run.state,run.state_version,run.budget_json,run.consumed_json,run.error,calls.splice(0))

}
const fork=await req('chats/'+chat.id+'/branches',{fromMessageId:db.prepare("select id from messages where chat_id=? and role='assistant' order by created_at limit 1").get(chat.id).id,mode:'fork',idempotencyKey:randomUUID()})
console.log('fork before',(await req('chats/'+fork.chatId)).messages.map(m=>m.content))
await app.inject({method:'DELETE',url:'/api/v1/chats/'+chat.id,headers:{cookie}})
console.log('fork after',(await req('chats/'+fork.chatId)).messages.map(m=>m.content))
const temp=(await req('chats',{title:'temp',temporary:true})).chat
await req('chats/'+temp.id+'/turns',{text:'SUNFLOWERPROBE',idempotencyKey:randomUUID()})
await wait(1100)
check(!!db.prepare('select temporary_expires_at from chats where id=?').get(temp.id).temporary_expires_at,'Temporary expiry assigned')
check(!JSON.stringify(await req('search?q=SUNFLOWERPROBE')).includes('SUNFLOWERPROBE'),'Temporary marker excluded from search')
console.log('expiry',db.prepare('select temporary_expires_at from chats where id=?').get(temp.id),'found in search',JSON.stringify(await req('search?q=SUNFLOWERPROBE')).includes('SUNFLOWERPROBE'))
const bk=await req('operator/backup',{path:tmp+'/api'})
console.log('backup status',bk.backup);check(bk.backup.ok,'API backup completes')
execFileSync(process.execPath,['apps/server/dist/cli/backup.js','--path',tmp+'/cli'],{env:{...process.env,NOESIS_DATA_DIR:tmp+'/data',NOESIS_MASTER_KEY:tmp+'/key'}})
for(const mode of (bk.backup.ok?['api','cli']:['cli'])){
const copy=new Database(tmp+'/'+mode+'/noesis.db',{readonly:true})
const rows=copy.prepare("select count(*) n from messages where content like '%SUNFLOWERPROBE%'").get().n
console.log(mode,'temp rows',rows,'ordinary',copy.prepare("select count(*) n from messages where content like '%FIRSTMARK%'").get().n)
check(rows===0,mode+' excludes temp content')
copy.close()
}
stages.push(
{question:'q',intendedDecision:null,scope:[],explicitConstraints:[],userStatements:[],workingAssumptions:[],hypotheticals:[],requestedOutput:null,focusedQuestion:null},
{evidence:[],inaccessibleSources:[],coverageLimits:[]},
{alternatives:[],recommendation:'COMPAREMARK',rationale:'why'},
{answer:'SYNTHMARK',strongestSupport:'none',consequentialUncertainties:[],conditions:[],coverageSummary:'full',reviewStatus:'omitted',observedFacts:[],hypotheses:[],userSelections:[],recommendations:[]},
{edits:[{id:'E1',requires:[],targetPath:'new.ts',targetKind:'proposed',symbol:null,anchor:null,currentBehavior:'none',requiredChange:'EDITMARK',rationale:'test',affectedCallers:[],unchangedInvariants:[],expectedFailureHandling:'stop',evidence:[],blockedBy:[],tests:[]}]})
const test=(await req('chats',{title:'valid'})).chat
const wr=await req('chats/'+test.id+'/turns',{text:'Write valid notes',workScope:'write',connectionId:connection.id,modelId:'model-A',idempotencyKey:randomUUID()})
let result
for(let i=0;i<90;i++){await wait(100);result=(await req('runs/'+wr.runId)).run;if(!['queued','running'].includes(result.state))break}
const body=db.prepare('select content,status from messages where id=?').get(wr.messageId)
const docs=db.prepare('select * from document_versions').all()
console.log('valid',result.state,body,docs.length,db.prepare('select kind,status from steps where run_id=? order by order_index').all(wr.runId))
check(result.state==='completed'&&JSON.stringify([body,docs]).includes('EDITMARK'),'Valid edit reaches user')
check(docs.length>0,'Write creates document version')
console.log(db.prepare('select state,outcome_unknown from attempts').all())

if(failures.length)process.exitCode=1
}finally{worker.stop();await browser?.close();await app.close();db.close();mock.close();mock.closeAllConnections();rmSync(tmp,{recursive:true,force:true})}
