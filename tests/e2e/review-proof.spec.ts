import { selectSettingsSection } from "./helpers";
import {test,expect} from '@playwright/test'
import {bootstrapIfNeeded} from './helpers.js'
import {spawn} from 'node:child_process'
import http from 'node:http'
// Desktop-layout probes (§4/§5): the geometry and rail assertions below are
// meaningless at 360px — the stock suites use the same project skip.
const mobile = () => test.info().project.name === "mobile";
test('review: send selected chip through browser and observe provider', async({page})=>{
 test.skip(mobile(), "desktop flow");
 await bootstrapIfNeeded(page)
 const req=page.request
 const peer=spawn(process.execPath,['tests/integration/fixtures/mcp-http-server.mjs'])
 const socket=await new Promise<number>((r,j)=>{peer.stdout.once('data',b=>r(JSON.parse(b.toString()).port));peer.once('error',j)})
 const wire:any[]=[]
 const server=http.createServer((request,response)=>{
 let body='';request.on('data',b=>body+=b);request.on('end',()=>{
 if(request.url?.endsWith('/models')){response.writeHead(200,{'content-type':'application/json'});response.end(JSON.stringify({data:[{id:'fixture'}]}));return}
 wire.push(JSON.parse(body)); response.writeHead(200,{'content-type':'text/event-stream'})
 for(const choice of [{index:0,delta:{role:'assistant',content:'AUDIT_SENTINEL'}},{index:0,delta:{},finish_reason:'stop'}])response.write('data: '+JSON.stringify({id:'test',choices:[choice]})+'\n\n')
 response.end('data: [DONE]\n\n')
 })})
 await new Promise<void>(r=>server.listen(0,'127.0.0.1',r))
 try {
 const api=async(path:string,data:any,method='POST')=>{
 const res=await req.fetch('/api/v1/'+path,{method,data});expect(res.ok(),path+' '+res.status()).toBeTruthy();return res.json()}
 const c=await api('connections',{kind:'chat_completions',name:'Audit',baseUrl:'http://127.0.0.1:'+(server.address() as any).port+'/v1',apiKey:'dummy',modelIds:['fixture'],defaultModelId:'fixture'})
 await api('connections/'+c.connection.id+'/models',{modelIds:['fixture'],defaultModelId:'fixture'})
 const ids:string[]=[]
 for(const name of ['Alpha','Beta']){
 const {server:{id}}=await api('mcp/servers',{name,transport:'streamable_http',endpoint:'http://127.0.0.1:'+socket+'/mcp',approvedToolNames:[]});ids.push(id)
 await api('mcp/servers/'+id+'/discover',{});await api('mcp/servers/'+id,{approvedToolNames:['echo']},'PATCH')
 await api('grants',{subjectKind:'mcp_server',subjectId:id,scope:'global',scopeId:'global'})
 }
 await page.reload()
 const picker=page.locator('select.model-picker')
 const opt=picker.locator('option',{hasText:'fixture'}).first()
 await picker.selectOption({label:(await opt.textContent())!.trim()})
 const box=page.locator("textarea[aria-label='Message input']")
 const chips=page.getByTestId('mcp-chips')
 await box.fill('review @bet')
 await page.locator('.mention-option.active').filter({hasText:'@beta'}).waitFor()
 await page.waitForTimeout(250)
 await box.press('Enter')
 console.log('keyboard @beta chose:',await chips.allTextContents())
 expect.soft(await chips.allTextContents()).toEqual([expect.stringContaining('Beta')])
 if(await chips.count())await chips.getByRole('button',{name:/Remove mention/}).click()
 await box.fill('review @alpha')
 await page.locator('.mention-name').filter({hasText:'@alpha'}).click()
 await expect(chips).toContainText('Alpha')
 const pending=page.waitForRequest(r=>r.method()==='POST'&&r.url().endsWith('/turns'))
 await page.getByRole('button',{name:'Send message'}).click()
 const turn=(await pending).postDataJSON()
 await expect.poll(()=>wire.length).toBeGreaterThan(0)
 const aliases=wire[0].tools?.map((v:any)=>v.function.name)
 console.log('selection:',turn.mcpSelection,'server IDs:',ids,'provider tools:',aliases)
 expect.soft(turn.mcpSelection).toEqual({mode:'selected',servers:[{serverId:ids[0]}]})
 expect.soft(aliases).toHaveLength(1)
 await page.locator('article.message').filter({hasText:'AUDIT_SENTINEL'}).first().waitFor()
 await box.fill('next @alpha')
 await page.locator('.mention-name').filter({hasText:'@alpha'}).click()
 await expect(chips).toContainText('Alpha')
 await page.waitForTimeout(450)
 await chips.getByRole('button',{name:/Remove mention/}).click()
 await page.waitForTimeout(450)
 const drafts=(await (await req.get('/api/v1/drafts')).json()).drafts
 const sel=drafts.find((d:any)=>d.text.includes('next'))?.mcpSelection
 console.log('draft selection after removal:',JSON.stringify(sel))
 expect.soft(sel?.mode).not.toBe('selected')
 await page.reload();await box.waitFor();await page.waitForTimeout(600);console.log('reloaded chips:',await chips.allTextContents())
 await expect.soft(chips).toHaveCount(0,{timeout:800})
 } finally {server.closeAllConnections();server.close();peer.kill()}
})
test('review: Escape during document drag and width limits',async({page})=>{
 test.skip(mobile(), "desktop flow");
 await bootstrapIfNeeded(page)
 await page.getByRole('button',{name:'Toggle documents panel'}).click()
 const pane=page.locator('aside.side-panel')
 const divider=page.locator('.ws-divider').last()
 const bounds=(await divider.boundingBox())!
 const width=async()=>Math.round((await pane.boundingBox())!.width)
 const start=await width()
 await page.mouse.move(bounds.x+bounds.width/2,bounds.y+130);await page.mouse.down()
 await page.mouse.move(bounds.x+bounds.width/2+72,bounds.y+130,{steps:5});await page.waitForTimeout(120)
 const during=await width();await page.keyboard.press('Escape');await page.mouse.up();await page.waitForTimeout(150)
 const after=await pane.count()?await width():null
 console.log('drag',{start,during,after})
 expect.soft(during).toBeGreaterThan(start);expect.soft(after).toBe(start)
 if(!after)await page.getByRole('button',{name:'Toggle documents panel'}).click()
 for(const w of [1280,1100,1099,900,800,761,760,360]){
 await page.setViewportSize({width:w,height:800});await page.waitForTimeout(130)
 if(await divider.isVisible())await divider.press('End')
 await page.waitForTimeout(130)
 if(w>=900)expect.soft((await page.locator('.chat-column').boundingBox())!.width).toBeGreaterThanOrEqual(520)
 console.log('geometry',w,await page.evaluate(()=>['.sidebar','aside.side-panel','.chat-column','.composer-inner','button[aria-label="Send message"]'].map(q=>{const b=document.querySelector(q)?.getBoundingClientRect();return b?[Math.round(b.x),Math.round(b.width)]:null})))
 }
})

test('review: picker Add MCP and code contexts',async({page})=>{
 test.skip(mobile(), "desktop flow");
 await bootstrapIfNeeded(page)
 const input=page.getByRole('textbox',{name:'Message input'})
 await input.fill('```sh\n  @alpha')
 await page.waitForTimeout(300)
 console.log('code fence picker',await page.locator('.mention-picker').count())
 expect.soft(await page.locator('.mention-picker').count()).toBe(0)
 await input.fill('test @zznomatch')
 await page.locator('.mention-add').click()
 console.log('add mcp dialog',await page.getByTestId('add-mcp-dialog').count())
 await expect.soft(page.getByTestId('add-mcp-dialog')).toBeVisible({timeout:1200})
})
test('review: connect uses newly registered id, reports discovery failure',async({page})=>{
 test.skip(mobile(), "desktop flow");
 await bootstrapIfNeeded(page)
 const url='http://127.0.0.1:9/mcp'
 const a=await page.request.post('/api/v1/mcp/servers',{data:{name:'Old',transport:'streamable_http',endpoint:url,mentionAlias:'old'}})
 expect(a.status()).toBe(201)
 const old=(await a.json()).server.id
 await page.getByRole('button',{name:'Settings',exact:true}).click()
 await selectSettingsSection(page, "Tools & connectors");
 await page.getByRole('button',{name:/Add MCP/}).click()
 await page.locator('#mcp-d-endpoint').fill(url)
 await page.locator('#mcp-d-name').fill('New')
 await page.locator('#mcp-d-alias').fill('new')
 const created=page.waitForResponse(r=>r.request().method()==='POST'&&r.url().endsWith('/mcp/servers'))
 const discovery=page.waitForResponse(r=>r.url().endsWith('/discover'),{timeout:12000})
 await page.getByRole('button',{name:'Connect',exact:true}).click()
 const id=(await (await created).json()).server.id
 const res=await discovery
 const target=res.url().split('/').at(-2)
 await page.waitForTimeout(400)
 const error=await page.getByRole('alert').allTextContents()
 console.log('new server',id,'old server',old,'discovery target',target,'status',res.status(),'visible alerts',error)
 expect.soft(target).toBe(id)
 if(!res.ok())expect.soft(error.length).toBeGreaterThan(0)
})
test('review: nav separator geometry and rail',async({page})=>{
 test.skip(mobile(), "desktop flow");
 await bootstrapIfNeeded(page)
 const nav=page.locator('.sidebar')
 const divider=page.getByRole('separator',{name:'Navigation width'})
 const n=(await nav.boundingBox())!, d=(await divider.boundingBox())!
 console.log('nav edge',n.x+n.width,'divider center',d.x+d.width/2)
 expect.soft(Math.abs(n.x+n.width-d.x-d.width/2)).toBeLessThanOrEqual(2)
 await page.getByRole('button',{name:'Toggle documents panel'}).click()
 await page.setViewportSize({width:1000,height:800});await page.waitForTimeout(350)
 const result=await nav.evaluate(el=>({width:el.clientWidth,scroll:el.scrollWidth,role:el.getAttribute('aria-label'),controls:[...el.querySelectorAll('.sidebar-header button')].map(x=>[x.getAttribute('aria-label'),x.getBoundingClientRect().x])}))
 console.log('rail',JSON.stringify(result))
 expect.soft(result.scroll).toBeLessThanOrEqual(result.width+1)
})

