/** Run each mode against an empty disposable database created by optimization_qa_server.py. */
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE_PATH ? pathToFileURL(process.env.PLAYWRIGHT_MODULE_PATH).href : 'playwright')
const base = process.env.VAULT_QA_URL || 'http://127.0.0.1:3633'
assert.equal(new URL(base).hostname, '127.0.0.1')
const browser = await chromium.launch({ headless:true, executablePath:process.env.BROWSER_PATH })
const context = await browser.newContext({ viewport:{width:1440,height:920} })
const page = await context.newPage(), errors = [], writes = []
page.setDefaultTimeout(16000)
page.on('pageerror', error => errors.push(error.message))
page.on('request', request => { if (request.url().includes('/api/vault/') && !request.url().endsWith('/account/unlock') && request.postData()) writes.push({ url:request.url(), body:request.postData() }) })
const serviceCalls = []
page.on('request', request => { if (request.url().includes('/api/vault/')) serviceCalls.push(request.url()) })
await context.addInitScript(() => {
  let content = ''
  Object.defineProperty(navigator, 'clipboard', { configurable:true, value:{
    writeText:async text => { content = text }, readText:async () => content,
  } })
})
await context.route('**/*', route => {
  const url = new URL(route.request().url())
  return ['data:','blob:'].includes(url.protocol) || url.origin === base ? route.continue() : route.abort()
})
const btn = name => page.getByRole('button',{name,exact:true})
const text = value => page.getByText(value,{exact:true})
const open = name => page.getByTitle('查看 ' + name, {exact:true}).click()
const closeSettings = () => btn('关闭设置').click()
const results = [], done = label => { results.push(label); console.log('PASS ' + label) }
const source = await fs.readFile(new URL('../../backend/app/vault/default_setup.py', import.meta.url), 'utf8')
const master = source.match(/^DEFAULT_VAULT_MASTER_PASSWORD = '([^']+)'$/m)[1]
const wrongMaster = 'isolated-wrong-vault-password'
const password = 'QA-demo-account!603!', csvSecret = 'QA-CSV-local-only!023'
let project, keepFile
async function request(method, url, data, separateHeaders) {
  const r = await context.request.fetch(base + url, {method, data, headers:separateHeaders})
  assert.ok(r.ok(), method + ' ' + url + ' ' + r.status())
  return (await r.json()).data
}
async function unlock(pw = master) {
  await page.getByPlaceholder('输入主密码…').fill(pw)
  await btn('解锁密码库').click(); await btn('锁定').waitFor()
}
async function returnList() { await btn('返回账号列表').or(page.getByText('← 返回账号列表',{exact:true})).first().click() }
async function pick(locator, filename, content) {
  await locator.setInputFiles({name:filename, mimeType:filename.endsWith('.json') ? 'application/json' : 'text/plain', buffer:Buffer.from(content)})
}
async function download(click) {
  const waiting = page.waitForEvent('download')
  await click()
  return fs.readFile(await (await waiting).path())
}
async function backupDialog() { await btn('导入').click(); await page.getByLabel('选择加密备份').waitFor({state:'attached'}) }
async function visitsSection(name) { await page.getByRole('button', {name:new RegExp('^' + name)}).first().click() }

async function restoreIntoEmpty() {
  await page.goto(base+'/vault')
  await text('创建密码库').first().waitFor()
  const fixture = await page.evaluate(async master => {
    const {createVaultMaterial, unlockVault, encryptBlob} = await import('/src/vault/components/crypto.js')
    const {account} = await createVaultMaterial(master)
    const key = await unlockVault(account,master)
    const rows = []
    for (let id = 1; id <= 7; id++) rows.push({id,blob:await encryptBlob(key,{
      service:'恢复样本 '+id,username:'qa'+id,password:{value:'QA test pass '+id},tags:[],identities:[],urls:[],
    })})
    return { backup: {format:'doublog-vault-backup',version:2,account,items:rows,attachments:[],
      category_catalog:await encryptBlob(key,[{key:'qa-category',label:'隔离目录'}])} }
  },master)
  await pick(page.getByLabel('选择加密备份'),'fresh.json',JSON.stringify(fixture.backup))
  await page.getByLabel('备份验证口令').fill(master); await btn('验证并恢复').click()
  await unlock(); await page.getByTitle('查看 恢复样本 1').waitFor()
  await btn('筛选').click()
  await page.getByLabel('账号分类').click(); await page.getByRole('option',{name:'隔离目录'}).waitFor()
  await page.keyboard.press('Escape'); await page.getByLabel('绑定账号或身份').click()
  await page.getByRole('option',{name:'qa3',exact:true}).click(); await text('1 个账号').waitFor()
  await page.keyboard.press('Control+k'); await text('7 个账号').waitFor()
  done('verified restore from initial setup, encrypted category directory, identity filter, global search reset')

  const maxFile = Buffer.alloc(5 * 1024 * 1024)
  for (let i = 0; i < maxFile.length; i++) maxFile[i] = (i * 31) % 251
  await open('恢复样本 1')
  await pick(page.locator('.vault-record input[type=file]'),'limit.bin',maxFile)
  await text('limit.bin').waitFor()
  await backupDialog()
  const full = await download(()=>btn('导出加密备份 (.json)').click())
  const attachment = JSON.parse(full).attachments[0]
  assert.equal(attachment.size,maxFile.length); assert.ok(attachment.blob.ct.length > 8 * 1024 * 1024)
  await pick(page.getByLabel('选择加密备份'),'full.json',full)
  await page.getByLabel('备份验证口令').fill(master); await btn('验证并替换当前库').click()
  await unlock(); await open('恢复样本 1'); await text('limit.bin').waitFor()
  assert.ok((await download(()=>btn('下载').click())).equals(maxFile))
  await returnList()
  done('exactly 5 MiB uploaded, exported, restored and downloaded byte-for-byte')

  // Hold a local substitute for the range query and confirm locking terminates the batch.
  let calls = 0, release
  const held = new Promise(resolve=>{release=resolve})
  await page.route('https://api.pwnedpasswords.com/range/*',async route=>{
    calls++
    await held
    await route.fulfill({body:'00000000000000000000000000000000000:0',status:200}).catch(()=>{})
  })
  await visitsSection('安全检查'); await btn('检查泄露').click()
  await page.waitForFunction(()=>document.body.textContent.includes('检查中'),null,{timeout:2000}).catch(()=>{})
  assert.equal(calls,3)
  await btn('锁定').click(); release()
  await page.getByRole('heading',{name:'密码库已锁定'}).waitFor()
  await page.waitForTimeout(200); assert.equal(calls,3)
  assert.equal(await page.getByTitle('查看 恢复样本 1').count(),0)

  // A file chosen before lock/unmount may resolve late. It must never create a new write.
  await unlock(); await open('恢复样本 1'); await page.locator('.vault-record input[type=file]').waitFor({state:'attached'})
  await page.evaluate(()=>{
    const original=File.prototype.arrayBuffer
    File.prototype.arrayBuffer=function(){ const file=this; return new Promise(resolve=>{
      window.releaseVaultFile=()=>{File.prototype.arrayBuffer=original; resolve(original.call(file))}
    }) }
  })
  await pick(page.locator('.vault-record input[type=file]'),'late.txt','QA delayed file')
  await page.waitForFunction(()=>typeof window.releaseVaultFile === 'function')
  const count = writes.filter(w=>w.url.endsWith('/attachments')).length
  await btn('锁定').click(); await page.evaluate(()=>window.releaseVaultFile()); await page.waitForTimeout(200)
  assert.equal(writes.filter(w=>w.url.endsWith('/attachments')).length,count)

  await unlock(); await backupDialog()
  await page.evaluate(()=>{
    const original=File.prototype.text
    File.prototype.text=function(){ const file=this; return new Promise(resolve=>{
      window.releaseVaultCsv=()=>{File.prototype.text=original; resolve(original.call(file))}
    }) }
  })
  await pick(page.getByLabel('选择 CSV 文件'),'late.csv','name,username,password\n延迟文件,qa,only')
  await page.waitForFunction(()=>typeof window.releaseVaultCsv === 'function')
  await closeSettings(); await btn('锁定').click(); await page.evaluate(()=>window.releaseVaultCsv()); await page.waitForTimeout(200)
  assert.equal(writes.filter(w=>w.url.endsWith('/items/append')).length,0)
  assert.equal(await page.locator('.vault-preview').count(),0)
  assert.deepEqual(errors,[])
  done('locking cancels in-flight disclosure checks, delayed file encryption/upload and late CSV preview')
}

async function fixedPassword(output) {
  await page.goto(base + '/vault')
  await btn('创建密码库').click()
  const input = page.getByLabel('主密码', { exact: true })
  await input.waitFor()
  assert.equal(await input.inputValue(), '')
  assert.equal(await btn('忘记主密码？使用恢复密钥').count(), 0)
  for (const theme of ['light', 'dark']) {
    await page.evaluate(dark => document.documentElement.classList.toggle('dark', dark), theme === 'dark')
    await page.screenshot({path:path.join(output,'fixed-lock-' + theme + '.png'),animations:'disabled'})
  }
  await input.fill(wrongMaster)
  await btn('解锁密码库').click()
  await page.getByRole('alert').filter({hasText:'主密码不正确'}).waitFor()
  await unlock()
  assert.deepEqual(errors,[])
  done('fixed password unlock rejects alternate passwords')
}
async function accountGroups(output) {
  await page.goto(base + '/vault')
  await btn('创建密码库').click()
  const account = await request('GET','/api/vault/account')
  const legacy = await page.evaluate(async ({account,master}) => {
    const {unlockVault,encryptBlob} = await import('/src/vault/components/crypto.js')
    return encryptBlob(await unlockVault(account,master),{service:'旧版账号',username:'legacy',password:{value:'fixture'}})
  },{account,master})
  await request('POST','/api/vault/items',{blob:legacy})
  await unlock()
  const rail = page.getByRole('complementary',{name:'账号分组'})
  const group = name => rail.getByTitle(name,{exact:true})
  const dialog = page.getByRole('dialog')
  async function newGroup(name) {
    await btn('新建分组').click()
    await dialog.getByLabel('分组名称').fill(name)
    await dialog.getByRole('button',{name:'保存分组'}).click()
    await dialog.waitFor({state:'hidden'})
  }
  const save = () => btn('保存').click()
  await group('未分组').click(); await page.getByTitle('查看 旧版账号').waitFor()
  await newGroup('工作协作')
  const other = await context.newPage()
  await other.goto(base + '/vault')
  await other.getByPlaceholder('输入主密码…').fill(master)
  await other.getByRole('button',{name:'解锁密码库',exact:true}).click()
  await other.getByRole('button',{name:'新建分组',exact:true}).click()
  const otherDialog = other.getByRole('dialog')
  await otherDialog.getByLabel('分组名称').fill('个人生活')
  await newGroup('个人生活')
  await otherDialog.getByRole('button',{name:'保存分组'}).click()
  await otherDialog.getByRole('alert').filter({hasText:'其他窗口'}).waitFor()
  assert.equal(await otherDialog.getByLabel('分组名称').inputValue(),'个人生活')
  await otherDialog.getByRole('button',{name:'保存分组'}).click()
  await otherDialog.getByRole('alert').filter({hasText:'已有同名分组'}).waitFor()
  await other.close()
  await btn('锁定').click(); await unlock()
  await group('工作协作').click()
  await btn('新增账号').click()
  assert.match(await page.locator('.vault-group-picker').innerText(),/工作协作/)
  await page.getByLabel('名称',{exact:true}).fill('项目笔记')
  await page.getByLabel('登录账号',{exact:true}).fill('writer@example.test')
  await page.getByLabel('密码',{exact:true}).fill(password)
  await save()
  await page.getByTitle('所属分组 · 工作协作').waitFor()
  await page.getByTitle('收藏',{exact:true}).click()
  await page.getByTitle('取消收藏').waitFor()
  await returnList(); await btn('收藏').click()
  await page.getByTitle('查看 项目笔记').waitFor()
  await group('个人生活').click()
  await text('没有匹配的账号').waitFor()
  await page.keyboard.press('Control+k')
  await page.getByLabel('搜索账号').fill('工作协作 writer')
  await page.getByTitle('查看 项目笔记').waitFor()
  await page.getByLabel('搜索账号').fill('')
  await group('工作协作').click()
  await open('项目笔记'); await page.getByTitle('编辑',{exact:true}).click()
  const picker = page.getByRole('combobox',{name:'所属分组'})
  await picker.click()
  await page.getByRole('option',{name:'个人生活',exact:true}).waitFor()
  await page.screenshot({path:path.join(output,'group-picker-light.png'),animations:'disabled'})
  await picker.press('Escape')
  await btn('切换主题').click()
  await picker.click()
  await page.getByRole('option',{name:'个人生活',exact:true}).waitFor()
  await page.screenshot({path:path.join(output,'group-picker-dark.png'),animations:'disabled'})
  await picker.press('ArrowDown'); await picker.press('Enter')
  assert.match(await page.locator('.vault-group-picker').innerText(),/个人生活/)
  await save()
  await rail.waitFor()
  assert.equal(await page.getByTitle('查看 项目笔记').count(),0)
  await group('个人生活').click(); await page.getByTitle('查看 项目笔记').waitFor()
  await btn('新增账号').click()
  await page.getByLabel('名称',{exact:true}).fill('素材账本')
  await newGroup('设计素材')
  assert.equal(await page.getByLabel('名称',{exact:true}).inputValue(),'素材账本')
  await save(); await group('设计素材').click()
  await page.getByTitle('查看 素材账本').waitFor()
  done('legacy ungrouped items, empty groups persist, group defaults, search/favorites, keyboard selection, move and in-editor creation')

  await group('个人生活').click(); await btn('管理分组').click()
  await dialog.getByLabel('分组名称').fill('设计素材')
  await dialog.getByRole('button',{name:'保存分组'}).click()
  await dialog.getByRole('alert').filter({hasText:'已有同名分组'}).waitFor()
  await dialog.getByLabel('分组名称').fill('家庭')
  await dialog.getByRole('button',{name:'保存分组'}).click()
  await group('家庭').waitFor()
  await page.getByTitle('查看 项目笔记').waitFor()
  await group('全部分组').click()
  await page.screenshot({path:path.join(output,'groups-dark.png'),animations:'disabled'})
  await btn('切换主题').click()
  await page.screenshot({path:path.join(output,'groups-light.png'),animations:'disabled'})
  const backup = await request('GET','/api/vault/export')
  assert.ok(backup.account.group_catalog.ct)
  await group('家庭').click(); await btn('管理分组').click()
  await dialog.getByRole('button',{name:'删除分组'}).click()
  await dialog.getByRole('button',{name:'确认删除分组'}).click()
  await dialog.waitFor({state:'hidden'})
  await group('未分组').click()
  await page.getByTitle('查看 项目笔记').waitFor()
  await page.getByTitle('查看 旧版账号').waitFor()
  await backupDialog()
  await pick(page.getByLabel('选择加密备份'),'groups.json',JSON.stringify(backup))
  await page.getByLabel('备份验证口令').fill(master)
  await btn('验证并替换当前库').click()
  await unlock()
  await group('家庭').click(); await open('项目笔记')
  await page.getByTitle('所属分组 · 家庭').waitFor()
  for (const name of ['工作协作','个人生活','家庭','设计素材','项目笔记']) {
    assert.equal(writes.some(write => write.body.includes(name)), false)
    assert.equal(JSON.stringify(backup).includes(name),false)
  }
  assert.deepEqual(errors,[])
  done('rename, duplicate rejection, delete retains accounts, encrypted backup restores group IDs, no plaintext group names in API writes')
}

async function accountWebsites(output) {
  const custom = '松林工坊', picker = page.getByRole('combobox',{name:'所属网站',exact:true})
  const record = name => page.getByTitle('查看 ' + name,{exact:true}).locator('..')
  await page.goto(base + '/')
  const legacy = await page.evaluate(async pass => {
    const {createVaultMaterial,unlockVault,encryptBlob} = await import('/src/vault/components/crypto.js')
    const {account} = await createVaultMaterial(pass), key = await unlockVault(account,pass,false)
    return {account,blob:await encryptBlob(key,{service:'个人邮箱',username:'owner@example.test',password:{value:'qa-only'},
      urls:[{value:'https://accounts.google.com/login'}]})}
  },master)
  await request('POST','/api/vault/import',{format:'doublog-vault-backup',version:2,account:legacy.account,items:[],attachments:[]})
  await request('POST','/api/vault/items',{blob:legacy.blob})
  await page.goto(base+'/vault'); await unlock()
  assert.equal(await record('个人邮箱').locator('.vault-row-site').innerText(),'谷歌')
  await btn('新增账号').click()
  await page.getByLabel('名称',{exact:true}).fill('工作邮箱')
  await picker.click()
  await page.getByRole('option',{name:'谷歌（Google）'}).waitFor()
  await page.screenshot({path:path.join(output,'site-picker-light.png'),animations:'disabled'})
  await picker.press('Escape'); await btn('切换主题').click(); await picker.click()
  await page.getByRole('option',{name:'微软（Microsoft）'}).waitFor()
  await page.screenshot({path:path.join(output,'site-picker-dark.png'),animations:'disabled'})
  await picker.fill('micro')
  await page.getByRole('option',{name:'谷歌（Google）'}).waitFor({state:'hidden'})
  await picker.press('ArrowDown'); await picker.press('Enter')
  assert.equal(await picker.inputValue(),'微软')
  await page.getByLabel('登录账号',{exact:true}).fill('owner@example.test')
  await page.getByLabel('密码',{exact:true}).fill(password)
  await btn('保存').click()
  await page.locator('.vault-record').getByText('微软',{exact:true}).waitFor()
  await returnList(); await btn('新增账号').click()
  await page.getByLabel('名称',{exact:true}).fill('团队文档')
  await page.getByLabel('登录账号',{exact:true}).fill('editor@example.test')
  await page.getByLabel('密码',{exact:true}).fill(csvSecret)
  await page.getByLabel('登录网址',{exact:true}).fill('https://login.microsoftonline.com/team')
  await picker.fill(custom); await picker.press('Tab'); await btn('保存').click()
  await page.locator('.vault-record').getByText(custom,{exact:true}).waitFor()
  await page.getByTitle('编辑',{exact:true}).click()
  await picker.fill(''); await picker.press('Tab'); await btn('保存').click()
  await page.locator('.vault-record').getByText('微软',{exact:true}).waitFor()
  await page.getByTitle('编辑',{exact:true}).click()
  await picker.fill(custom); await picker.press('Tab'); await btn('保存').click()
  await page.locator('.vault-record').getByText(custom,{exact:true}).waitFor()
  await returnList()
  done('legacy URLs show their site; preset, typed override and clearing a site work in the editor and detail')

  await btn('筛选').click()
  const filter = page.getByRole('combobox',{name:'筛选所属网站'})
  await filter.click(); await page.getByRole('option',{name:'微软（Microsoft）'}).click()
  await text('1 个账号').waitFor(); await page.getByTitle('查看 工作邮箱').waitFor()
  await btn('新增账号').click(); assert.equal(await picker.inputValue(),'微软'); await btn('取消').click()
  await page.keyboard.press('Control+k'); await page.getByLabel('搜索账号').fill(custom)
  await text('1 个账号').waitFor(); await page.getByTitle('查看 团队文档').waitFor()
  await page.getByLabel('搜索账号').fill(''); await text('3 个账号').waitFor()
  if (await filter.isVisible()) await page.getByRole('button',{name:/^筛选/}).click()
  await btn('切换主题').click()
  await page.setViewportSize({width:1680,height:900}); await page.mouse.move(1,1)
  const head=await page.locator('.vault-site-head').boundingBox(), value=await page.locator('.vault-row-site').first().boundingBox()
  assert.ok(head && value && Math.abs(head.x-value.x)<=1)
  await page.screenshot({path:path.join(output,'account-sites-light.png'),animations:'disabled'})
  await page.setViewportSize({width:1100,height:740}); await btn('切换主题').click()
  await record('团队文档').getByText(custom,{exact:true}).waitFor()
  assert.equal(await page.locator('.vault-site-head').isVisible(),false)
  await page.screenshot({path:path.join(output,'account-sites-dark.png'),animations:'disabled'})
  done('website filtering, global search, prefilled new accounts and aligned desktop layouts')

  await backupDialog()
  await btn('我已了解风险，继续').click()
  await page.getByPlaceholder('主密码',{exact:true}).fill(master)
  const csv = (await download(()=>btn('导出明文 CSV').click())).toString('utf8').replace(/^\uFEFF/,'')
  const {csvParse}=await import('../src/shared/text.js')
  const [columns,...rows]=csvParse(csv,',')
  assert.equal(columns.at(-1),'site_name')
  assert.equal(rows.find(r=>r[0]==='团队文档').at(-1),custom)
  await pick(page.getByLabel('选择 CSV 文件'),'sites.csv','name,url,username,password,notes,site_name\n资料目录,,archive,qa-only,,松林工坊')
  await btn('追加 1 个账号').click(); await text('已追加 1 个账号').waitFor()
  const backup=await download(()=>btn('导出加密备份 (.json)').click())
  assert.equal(backup.includes(Buffer.from(custom)),false)
  await pick(page.getByLabel('选择加密备份'),'sites.json',backup)
  await page.getByLabel('备份验证口令').fill(master); await btn('验证并替换当前库').click()
  await unlock()
  assert.equal(await record('资料目录').locator('.vault-row-site').innerText(),custom)
  assert.equal(await record('工作邮箱').locator('.vault-row-site').innerText(),'微软')
  assert.equal(writes.some(write=>[custom,'site_name','微软'].some(s=>write.body.includes(s))),false)
  assert.deepEqual(errors,[])
  done('CSV import/export and encrypted backup restore retain explicit websites; vault requests contain ciphertext only')
}

async function run() {
  const login = await context.request.post(base + '/api/auth/login', {data:{username:'mindmap-qa',password:'qa-only-isolated-db'}})
  assert.ok(login.ok())
  const status = await request('GET','/api/admin/database')
  assert.equal(status.backend, 'sqlite')
  assert.match(status.data_dir, /[\\/]\.ui-qa[\\/]vault-book-[\w-]+[\\/]browser[\w-]*$/i)
  const output = path.dirname(status.data_dir)
  assert.equal((await context.request.get(base+'/api/vault/account')).status(), 404, 'Provide an empty disposable QA database for this run')
  if (process.argv.includes('--from-backup')) return restoreIntoEmpty()
  if (process.argv.includes('--fixed-password')) return fixedPassword(output)
  if (process.argv.includes('--groups')) return accountGroups(output)
  if (process.argv.includes('--sites')) return accountWebsites(output)
  await page.goto(base+'/')
  await page.locator('a[href="/pwsvc"]').first().click()
  await btn('新建项目').click(); await page.getByPlaceholder('如：商城测试环境').fill('隔离轮换项目')
  await btn('创建项目').click(); await text('API Key（仅显示一次）').waitFor()
  const apiKey = await page.locator('div.select-all').textContent()
  await page.getByRole('checkbox').check(); await btn('完成').click()
  await page.getByRole('button',{name:/隔离轮换项目/}).click()
  project = (await request('GET','/api/pwsvc/projects')).find(p => p.name === '隔离轮换项目')
  const types = await request('GET','/api/pwsvc/projects/'+project.id+'/types')
  const type = types[0] || await request('POST','/api/pwsvc/projects/'+project.id+'/types',{ name:'QA policy', rotation_seconds:300 })
  const user = await request('POST','/api/pwsvc/projects/'+project.id+'/users',{username:'qa-reader',type_id:type.id})
  async function validate() {
    const { password } = await request('GET','/api/pwsvc/users/'+user.id+'/current')
    const result = await request('POST','/api/pwsvc/validate',{ username:'qa-reader', password },{'X-Api-Key':apiKey})
    assert.equal(result.valid, true)
  }
  await validate()
  assert.equal(serviceCalls.length,0,'independent page must not read vault materials')
  done('portal entry, standalone service before vault setup, existing project credential validates')

  await page.goto(base+'/vault')
  await btn('创建密码库').click()
  await unlock()
  await btn('新增账号').click()
  await page.getByLabel('名称',{exact:true}).fill('协作平台')
  await page.getByLabel('登录账号',{exact:true}).fill('qa.work@example.test')
  await page.getByLabel('密码',{exact:true}).fill(password)
  await page.getByLabel('登录网址',{exact:true}).fill('https://office.example.test/login')
  await page.getByLabel('备注（选填）').fill('工作资料')
  await text('更多信息').click(); await page.getByLabel('用途',{exact:true}).fill('工作')
  await btn('保存').click()
  await page.getByRole('heading',{name:'协作平台'}).waitFor()
  await page.getByTitle('收藏',{exact:true}).click(); await page.getByTitle('取消收藏',{exact:true}).waitFor()
  await pick(page.locator('.vault-record input[type=file]'), 'note.txt','QA attachment bytes\n第二行')
  await text('note.txt').waitFor()
  await returnList()
  await btn('最近使用').click(); await text('没有匹配的账号').waitFor()
  await btn('收藏').click()
  await btn('复制账号').click(); assert.equal(await page.evaluate(()=>navigator.clipboard.readText()),'qa.work@example.test')
  await btn('复制密码').click(); assert.equal(await page.evaluate(()=>navigator.clipboard.readText()),password)
  const link = page.getByRole('link',{name:'打开 ↗'})
  assert.equal(await link.getAttribute('href'),'https://office.example.test/login')
  await btn('最近使用').click(); await page.getByTitle('查看 协作平台').waitFor()
  await btn('全部').click()
  done('quick add, work identity, attachment, favorite, copies, login URL, recent-use ordering')

  // A pre-notebook item with an email and no username must still copy/search correctly.
  const material = await request('GET','/api/vault/account')
  const blob = await page.evaluate(async ({material,master})=>{
    const {unlockVault, encryptBlob} = await import('/src/vault/components/crypto.js')
    const key = await unlockVault(material, master, false)
    return encryptBlob(key,{service:'个人旧账号',email:'qa.legacy@example.test',password:{value:'qa-legacy-test'},urls:[],identities:[],tags:['家庭']})
  },{material,master})
  await request('POST','/api/vault/items',{blob})
  await page.reload(); await unlock()
  await page.keyboard.press('Control+k'); await page.getByLabel('搜索账号').fill('家庭 qa.legacy')
  await page.getByTitle('查看 个人旧账号').waitFor()
  await btn('复制账号').click()
  assert.equal(await page.evaluate(()=>navigator.clipboard.readText()),'qa.legacy@example.test')
  await page.getByLabel('搜索账号').fill('')
  done('old encrypted email-only item, multi-token search, keyboard shortcut and quick copy')

  await backupDialog()
  const csv = 'name,url,username,password,notes\n协作平台,https://office.example.test,qa.work@example.test,'+password+',\n重复冲突,https://office.example.test,qa.work@example.test,different,\n个人云盘,https://cloud.example.test,qa.home,'+csvSecret+',"两行\n备注"\n文件内重复,https://cloud.example.test,qa.home,'+csvSecret+',\n无效,https://lost.example.test,qa,,\n'
  const csvFile = page.getByLabel('选择 CSV 文件')
  await pick(csvFile,'accounts.csv',csv); await text('accounts.csv · 可追加 1 项 · 跳过 4 项').waitFor()
  assert.ok(!(await page.locator('.vault-preview').innerText()).includes(csvSecret))
  await btn('追加 1 个账号').click(); await text('已追加 1 个账号').waitFor()
  const sent = JSON.parse(writes.find(row=>row.url.endsWith('/items/append')).body)
  assert.deepEqual(Object.keys(sent.items[0]).sort(),['ct','n'])
  await pick(csvFile,'accounts.csv',csv); await text('accounts.csv · 可追加 0 项 · 跳过 5 项').waitFor()
  await closeSettings()
  await open('个人云盘'); await page.getByTitle('移入最近删除').click(); await btn('撤销').click()
  await open('个人云盘'); await page.getByTitle('移入最近删除').click()
  await visitsSection('最近删除'); await btn('恢复').click(); await text('最近删除为空').waitFor()
  await visitsSection('我的账号'); await open('个人云盘'); await page.getByTitle('移入最近删除').click()
  await visitsSection('最近删除'); await btn('彻底删除').click(); await btn('取消').click()
  assert.ok(await text('个人云盘').count())
  await btn('彻底删除').click(); await btn('确认永久删除').click(); await text('最近删除为空').waitFor()
  done('browser CSV preview, encrypted append, deduplication after retry, undo, restore and confirmed purge')

  await visitsSection('我的账号')
  await page.locator('button[aria-current=page]').filter({hasText:'我的账号'}).waitFor()
  await page.screenshot({animations:'disabled',path:path.join(output,'account-book-light.png')})
  await page.evaluate(()=>document.documentElement.classList.add('dark'))
  await page.screenshot({animations:'disabled',path:path.join(output,'account-book-dark.png')})
  await page.evaluate(()=>document.documentElement.classList.remove('dark'))
  await visitsSection('安全检查')
  const toolbar = await page.locator('.vault-toolbar').boundingBox()
  const healthCard = await page.getByRole('button',{name:/库健康度/}).boundingBox()
  assert.ok(Math.abs(healthCard.x - toolbar.x) <= 1 && Math.abs(healthCard.width - toolbar.width) <= 1,
    'security cards should share the toolbar edges')
  await btn('锁定').click()
  await page.getByPlaceholder('输入主密码…').fill(wrongMaster)
  await btn('解锁密码库').click()
  await page.getByRole('alert').filter({hasText:'主密码不正确'}).waitFor()
  await unlock()
  await open('协作平台')
  assert.equal((await download(()=>btn('下载').click())).toString(),'QA attachment bytes\n第二行')
  await returnList()
  done('locks, rejects alternate passwords and preserves byte-for-byte attachment access')

  await backupDialog()
  keepFile = await download(()=>btn('导出加密备份 (.json)').click())
  const backup = JSON.parse(keepFile)
  assert.equal(backup.version,2); assert.equal(backup.items.length,2); assert.equal(backup.attachments.length,1)
  assert.ok(backup.account.category_catalog?.ct)
  assert.equal(keepFile.includes(Buffer.from('协作平台')),false)
  await pick(page.getByLabel('选择加密备份'),'backup.json',keepFile)
  await page.getByLabel('备份验证口令').fill(wrongMaster); await btn('验证并替换当前库').click()
  await page.getByText(/备份必须使用当前固定主密码|operation-specific|decrypt/i).first().waitFor()
  assert.equal(writes.filter(row=>row.url.endsWith('/vault/import')).length,0)
  await page.getByLabel('备份验证口令').fill(master); await btn('验证并替换当前库').click()
  await unlock(); await open('协作平台'); await text('note.txt').waitFor()
  assert.equal((await download(()=>btn('下载').click())).toString(),'QA attachment bytes\n第二行')
  await returnList()
  const legacy = {...backup,version:1,custom_categories:[]}; delete legacy.attachments; delete legacy.category_catalog
  await backupDialog(); await pick(page.getByLabel('选择加密备份'),'legacy.json',JSON.stringify(legacy))
  await page.getByText(/旧版备份不含附件/).waitFor()
  await page.getByLabel('备份验证口令').fill(master); await btn('验证并替换当前库').click()
  await unlock(); await page.getByTitle('查看 协作平台').waitFor()
  const restored = await request('GET','/api/vault/export')
  assert.equal(restored.items.length,2); assert.equal(restored.attachments.length,0)
  await validate()
  for (const secret of [master,wrongMaster,password,csvSecret,'qa.work@example.test','QA attachment bytes']) {
    assert.equal(writes.some(write=>write.body.includes(secret)),false,'vault network payload contained a fixture secret')
  }
  assert.equal(errors.length,0,'unexpected browser exceptions')
  done('verified encrypted v2 backup, wrong secret rejection, v1 recovery, preserved independent service and ciphertext-only requests')
}

try { await run(); console.log(results.length+' browser scenarios passed') } finally { await browser.close() }
