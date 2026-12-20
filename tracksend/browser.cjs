const {chromium}=require("playwright")
const assert=require('node:assert/strict')
const fs=require('node:fs')
;(async()=>{
 const w=(await import('./worker.generated.mjs')).default
 const b=await chromium.launch({executablePath:process.env.CHROMIUM_PATH})
 try{
 const page=await b.newPage({viewport:{width:360,height:760},isMobile:true,hasTouch:true})
 const errors=[]
 page.on("pageerror",e=>errors.push(e.message))
 await page.route('**/*', async route=>{
 const res=await w.fetch(new Request(route.request().url()))
 await route.fulfill({status:res.status,body:await res.text(),headers:Object.fromEntries(res.headers)})
 })
 await page.goto('https://test.invalid')
 await page.waitForSelector('button[aria-pressed=true]')
 for(const width of [320,390,1024]){
 await page.setViewportSize({width,height:800})
 assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth))
 }
 await page.click('#play')
 await page.waitForFunction(()=>Number(document.querySelector('#seek').value)>0)
 await page.click('#play')
 await page.getByText('528',{exact:true}).click()
 const download=async()=>{const dl=page.waitForEvent('download');await page.click('#save');return (await dl).path()}
 const path=await download()
 assert.equal(fs.statSync(path).size,44+24*44100*4)
 await page.locator('#a').setInputFiles({name:'test.wav',mimeType:'audio/wav',buffer:fs.readFileSync(path)})
 await page.waitForSelector('text=Track ready.',{timeout:5000})
 await page.locator('#blend').press('Home')
 await page.getByText('Off',{exact:true}).first().click()
 const other=await download()
 assert.notDeepEqual(fs.readFileSync(path).subarray(0,120),fs.readFileSync(other).subarray(0,120))
 assert.deepEqual(errors,[])
 console.log('Widths, playback, tone selection, import, blend and WAV export passed')
 }finally{await b.close()}
})()
