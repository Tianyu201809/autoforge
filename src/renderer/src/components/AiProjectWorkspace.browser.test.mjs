import assert from 'node:assert/strict'
import { test } from 'node:test'
import { chromium } from 'playwright'
import { createServer } from 'vite'
import vue from '@vitejs/plugin-vue'
import { existsSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'

test('workspace renders Markdown, sends and restores history', async () => {
  const server = await createServer({ configFile:false, root:process.cwd(), plugins:[vue(), {
    name:'ai-test-harness',
    configureServer(server) {
      server.middlewares.use('/ai-test', (_req,res) => { res.setHeader('Content-Type','text/html'); res.end('<div id="app"></div><script type="module" src="/@ai-harness"></script>') })
    },
    resolveId(id) { if (id === '/@ai-harness') return '\0ai-harness' },
    load(id) { if (id === '\0ai-harness') return `import {createApp} from 'vue'; import App from '/src/renderer/src/components/AiProjectWorkspace.vue'; createApp(App,{inspectorOpen:false,inspectorWidth:300,activeProjectId:'project-a'}).mount('#app')` }
  }], optimizeDeps:{noDiscovery:true,include:['vue','lucide-vue-next','markdown-it','dompurify']}, server:{host:'127.0.0.1',port:0} })
  await server.listen()
  const bundledRoot = resolve(realpathSync('node_modules'), '..', 'resources', 'browsers')
  const executable = join(bundledRoot,'chromium-1228','chrome-win64','chrome.exe')
  const browser = await chromium.launch({headless:true,...(existsSync(executable)?{executablePath:executable}:{})})
  try {
    const page = await browser.newPage({viewport:{width:1440,height:960}})
    await page.addInitScript(() => {
      Object.defineProperty(navigator,'clipboard',{configurable:true,value:{writeText:async text=>{window.copiedText=text}}})
      const project={id:'project-a',name:'Test workspace',rootPath:'C:/project',language:'javascript',agentCliId:'codex',status:'ready',pinned:false}
      let turns=[{id:'first',projectId:project.id,role:'assistant',content:'# Plan\n\n- First\n- Second\n\n```js\nconst value = 1\n```',status:'complete'}]
      turns=JSON.parse(sessionStorage.getItem('turns') || 'null') ?? turns
      let listener=()=>{}
      let answerNumber=0
      window.autoforge={system:{openPath:async path=>{window.folderPath=path;return true},openInExternalEditor:async path=>{window.editorPath=path;return {ok:true}}},ai:{
        listProjects:async()=>[project,{...project,id:'project-b',name:'Other project',rootPath:'C:/other-project'}],getProject:async()=>project,listProjectTurns:async()=>structuredClone(turns),
        discoverLocalAgentClis:async()=>[{id:'codex',name:'Codex',command:'codex',executablePath:'C:/tools/codex.exe',version:'codex',integration:'codex-app-server'}],
        onAgentEvent:cb=>{listener=cb;return()=>{}},
        startTurn:async(id,message,options)=>{
          window.sentOptions=options
          const answerId=`answer-${++answerNumber}`
          listener({type:'assistant_delta',projectId:id,turnId:answerId,text:'## Streaming'})
          await new Promise(resolve=>setTimeout(resolve,300))
          const answer={id:answerId,projectId:id,role:'assistant',status:'complete',content:'## Done '+answerNumber+'\n\n|a|b|\n|---|---|\n|1|2|'}
          turns=[...turns,{id:options?.userTurnId ?? `user-${answerNumber}`,projectId:id,role:'user',content:message,status:'complete'},answer]
          sessionStorage.setItem('turns',JSON.stringify(turns))
          return answer
        }
      }}
    })
    await page.goto(server.resolvedUrls.local[0]+'ai-test')
    await page.locator('.ai-markdown h1').waitFor()
    assert.equal(await page.locator('.ai-markdown li').count(),2)
    await page.locator('.ai-copy-message').first().click()
    assert.match(await page.evaluate(()=>window.copiedText),/const value = 1/)
    await page.getByRole('button',{name:'Other project',exact:false}).click({button:'right'})
    await page.getByRole('menuitem',{name:'使用编辑器打开',exact:true}).click({timeout:2000})
    assert.equal(await page.evaluate(()=>window.editorPath),'C:/other-project')
    assert.equal(await page.getByRole('menu').count(),0)
    assert.equal(await page.locator('.ai-project-title').textContent(),'Test workspace')
    await page.getByRole('button',{name:'Other project',exact:false}).click({button:'right'})
    await page.getByRole('menuitem',{name:'打开文件目录',exact:true}).click({timeout:2000})
    assert.equal(await page.evaluate(()=>window.folderPath),'C:/other-project')
    assert.equal(await page.getByRole('menu').count(),0)
    await page.locator('textarea').fill('Create a script')
    assert.equal(await page.getByRole('button',{name:'发送消息',exact:true}).isEnabled(),true)
    await page.getByRole('button',{name:'发送消息',exact:true}).click()
    assert.equal(await page.locator('textarea').inputValue(),'')
    await page.locator('.ai-turn--running .ai-markdown').waitFor()
    assert.match(await page.locator('.ai-turn--running .ai-markdown').textContent(),/Streaming/)
    assert.equal(await page.locator('.ai-turn--running').count(),1)
    await page.locator('.ai-markdown table').waitFor()
    assert.equal(await page.locator('.ai-turn--running').count(),0)
    assert.equal(await page.locator('.ai-turn').count(),3)
    assert.ok(await page.locator('.ai-conversation').evaluate(element=>element.scrollHeight-element.scrollTop-element.clientHeight<20))
    assert.ok(await page.evaluate(()=>window.sentOptions.userTurnId))
    assert.equal(await page.evaluate(()=>window.sentOptions.attachmentIds),undefined)
    await page.locator('textarea').fill('A second question')
    await page.getByRole('button',{name:'发送消息',exact:true}).click()
    await page.locator('.ai-markdown').last().getByText('Done 2').waitFor()
    assert.deepEqual(await page.locator('.ai-turn').evaluateAll(rows=>rows.map(row=>row.innerText.replace(/\s+/g,' ').trim()).filter(Boolean).map(text=>text.includes('A second question')?'user:second':text.includes('Done 2')?'assistant:second':text.includes('Create a script')?'user:first':text.includes('Done 1')?'assistant:first':'earlier')),[ 'earlier','user:first','assistant:first','user:second','assistant:second' ])
    await page.locator('.ai-turn--user .ai-copy-message').last().click()
    assert.equal(await page.evaluate(()=>window.copiedText),'A second question')
    await page.reload()
    await page.locator('.ai-markdown table').last().waitFor()
    assert.equal(await page.locator('.ai-turn').count(),5)
  } finally {await browser.close();await server.close()}
})

test('workspace reveals older turns in bounded batches', async () => {
  const server = await createServer({ configFile:false, root:process.cwd(), plugins:[vue(), {
    name:'ai-history-test-harness',
    configureServer(server) {
      server.middlewares.use('/ai-history-test', (_req,res) => { res.setHeader('Content-Type','text/html'); res.end('<div id="app"></div><script type="module" src="/@ai-history-harness"></script>') })
    },
    resolveId(id) { if (id === '/@ai-history-harness') return '\0ai-history-harness' },
    load(id) { if (id === '\0ai-history-harness') return `import {createApp} from 'vue'; import App from '/src/renderer/src/components/AiProjectWorkspace.vue'; createApp(App,{inspectorOpen:false,inspectorWidth:300,activeProjectId:'project-a'}).mount('#app')` }
  }], optimizeDeps:{noDiscovery:true,include:['vue','lucide-vue-next','markdown-it','dompurify']}, server:{host:'127.0.0.1',port:0} })
  await server.listen()
  const bundledRoot = resolve(realpathSync('node_modules'), '..', 'resources', 'browsers')
  const executable = join(bundledRoot,'chromium-1228','chrome-win64','chrome.exe')
  const browser = await chromium.launch({headless:true,...(existsSync(executable)?{executablePath:executable}:{})})
  try {
    const page = await browser.newPage({viewport:{width:1440,height:960}})
    await page.addInitScript(() => {
      const project={id:'project-a',name:'History workspace',rootPath:'C:/project',language:'javascript',agentCliId:'codex',status:'ready',pinned:false}
      const turns=Array.from({length:125},(_,index)=>({id:`turn-${index}`,projectId:project.id,role:index%2?'assistant':'user',content:`Message ${index}`,status:'complete'}))
      window.autoforge={system:{},ai:{listProjects:async()=>[project],getProject:async()=>project,listProjectTurns:async()=>turns,discoverLocalAgentClis:async()=>[],onAgentEvent:()=>()=>{}}}
    })
    await page.goto(server.resolvedUrls.local[0]+'ai-history-test')
    await page.locator('.ai-turn').first().waitFor()
    assert.equal(await page.locator('.ai-turn').count(),50)
    await page.locator('.ai-conversation').evaluate(element=>{element.scrollTop=0;element.dispatchEvent(new Event('scroll'))})
    await page.waitForFunction(()=>document.querySelectorAll('.ai-turn').length===100)
    await page.getByRole('button',{name:'查看更早的 25 条消息'}).click()
    assert.equal(await page.locator('.ai-turn').count(),125)
    assert.equal(await page.getByRole('button',{name:/查看更早/}).count(),0)
  } finally {await browser.close();await server.close()}
})
