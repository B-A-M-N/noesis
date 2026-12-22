import {test,expect} from '@playwright/test'
import {bootstrapIfNeeded} from './helpers.js'
test('review: session stays pending until the protected API answers',async({page,browser,baseURL})=>{
 await bootstrapIfNeeded(page)
 const ctx=await browser.newContext({baseURL,viewport:{width:360,height:740},hasTouch:true})
 try{
 const guest=await ctx.newPage()
 let release!:()=>void
 const gate=new Promise<void>(r=>{release=r})
 await guest.route('**/api/v1/**',async route=>{
  if(!route.request().url().endsWith('/health'))await gate
  await route.continue()
 })
 await guest.goto('/',{waitUntil:'domcontentloaded'})
 const input=guest.getByRole('textbox',{name:'Message input'})
 try{
 await guest.waitForTimeout(1300)
 const visible=await input.isVisible()
 console.log('unauthenticated workspace while pending',visible)
 expect.soft(visible).toBe(false)
 }finally{release()}
 await expect(guest.locator("h1:has-text('Sign in')")).toBeVisible({timeout:7000})
 console.log('sign-in shown after protected requests finish')
 }finally{await ctx.close()}
})

