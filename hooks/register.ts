// 痕迹 · Claude Code 版（trace）0.2.1
// 翻译自 DSH 插件 dsh-tracepoint 0.8.x。搬过来的是三件事：
//   一、写文件之前自动拍点（只拍这一个文件，拍过的不重复拍）
//   二、trace_anchor / trace_verify / trace_attempt 三个工具
//   三、轮末记账＋不刷屏的兜底：写过文件却没验 → PostToolUse / UserPromptSubmit 用
//      additionalContext 把提醒塞进模型上下文（不进正文、不多回一轮）。旧版 $.prompt.submit
//      会挤正文，2026-11-27 去掉；同日雨要回兜底，小智改成注入式（文案沿用旧叫住词）。
// 没搬过来的是 DSH 的 trace_learn（学"我写完→他改过"），这版还没有对话级数据，先不做。
//
// 规矩：任何一步失败都静默跳过，绝不挡住写文件本身。

const MAX_AUTO_BYTES = 512 * 1024 // 超过 512KB 不拍
const MAX_POINTS = 40 // 最多留 40 个点，旧的先丢
const MAX_ATTEMPTS = 200
const MAX_DIFF_PRINT = 20

type Blob = { path: string; size: number; text: string }
type Point = { id: string; at: string; kind: 'auto' | 'manual'; note?: string; files: Blob[] }
type Attempt = { at: string; path?: string; did: string; error: string; cause?: string; whenToRetry?: string }
type Store = { points: Point[]; attempts: Attempt[] }

const norm = (p: string) => String(p ?? '').replace(/\\/g, '/')
const trim = (s: string, n: number) => (s.length > n ? s.slice(0, n) + '…' : s)

let cachedStorePath: string | null = null
async function storePathOf($: any): Promise<string> {
  if (cachedStorePath) return cachedStorePath
  const profile = await $.env.get('USERPROFILE')
  const home = profile || (await $.env.get('HOME')) || '.'
  cachedStorePath = `${norm(home)}/.claude/trace-store.json`
  return cachedStorePath
}

async function loadStore($: any): Promise<Store> {
  try {
    const raw = await $.fs.read(await storePathOf($))
    const parsed = JSON.parse(raw)
    return {
      points: Array.isArray(parsed.points) ? parsed.points : [],
      attempts: Array.isArray(parsed.attempts) ? parsed.attempts : [],
    }
  } catch {
    return { points: [], attempts: [] }
  }
}

async function saveStore($: any, store: Store): Promise<void> {
  while (store.points.length > MAX_POINTS) store.points.shift()
  while (store.attempts.length > MAX_ATTEMPTS) store.attempts.shift()
  await $.fs.write(await storePathOf($), JSON.stringify(store))
}

function newId(store: Store): string {
  const d = new Date()
  const stamp = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}-${String(d.getHours()).padStart(2, '0')}${String(d.getMinutes()).padStart(2, '0')}${String(d.getSeconds()).padStart(2, '0')}`
  return `${stamp}-${store.points.length + 1}`
}

/** 已经拍过的文件不再拍（跟 DSH 第零层同一条规矩：只保住"第一次改之前"的样子）。 */
function alreadyCaptured(store: Store, path: string): boolean {
  const p = norm(path)
  return store.points.some(pt => pt.files.some(f => norm(f.path) === p))
}

async function snapshotFile($: any, path: string): Promise<Blob | null> {
  try {
    const st = await $.fs.stat(path)
    if (!st || st.kind !== 'file' || (st.size ?? 0) > MAX_AUTO_BYTES) return null
    const text = await $.fs.read(path)
    if (typeof text !== 'string' || text.includes('\u0000')) return null // 二进制不拍，写明在 README
    return { path: norm(path), size: st.size ?? text.length, text }
  } catch {
    return null // 新文件、没权限、太大：静默跳过
  }
}

async function readTargets(e: any): Promise<string[]> {
  const out: string[] = []
  if (typeof e?.file_path === 'string') out.push(e.file_path)
  if (Array.isArray(e?.edits)) {
    for (const edit of e.edits) if (typeof edit?.file_path === 'string') out.push(edit.file_path)
  }
  return out
}

async function autoSnapshot($: any, paths: string[]): Promise<void> {
  try {
    const store = await loadStore($)
    const fresh: Blob[] = []
    for (const path of paths) {
      if (alreadyCaptured(store, path)) continue
      const blob = await snapshotFile($, path)
      if (blob) fresh.push(blob)
    }
    if (fresh.length === 0) return
    store.points.push({ id: newId(store), at: new Date().toISOString(), kind: 'auto', files: fresh })
    await saveStore($, store)
    // 不往状态栏写字：那一行是雨的，他不想看这个（2026-11-18 他说的）。要看就 trace_anchor list。
  } catch {
    /* 拍不成就不挡路 */
  }
}

/** 朴素的行差：剥掉共同头尾，中间算增删。够看清"改了什么"，不做完整 LCS。 */
function lineDiff(before: string, after: string) {
  const a = before.split(/\r?\n/)
  const b = after.split(/\r?\n/)
  let head = 0
  while (head < a.length && head < b.length && a[head] === b[head]) head++
  let tail = 0
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++
  const removed = a.slice(head, a.length - tail)
  const added = b.slice(head, b.length - tail)
  return { removed, added, head }
}

function text(t: string) {
  // 插件工具的返回值要的是字符串本身（不是 content 块）。2026-11-18 实机试出来的。
  return { result: t }
}

// ---- 三个工具的实现 ------------------------------------------------------

async function anchorSave($: any, input: any): Promise<string> {
  const paths: string[] = Array.isArray(input.paths) ? input.paths : []
  if (paths.length === 0) {
    return '没给 paths。拍点要指名文件：trace_anchor({ action: "save", paths: ["要改的文件"] })。'
  }
  const store = await loadStore($)
  const files: Blob[] = []
  const skipped: string[] = []
  for (const path of paths) {
    const blob = await snapshotFile($, path)
    if (blob) files.push(blob)
    else skipped.push(`${path}（不存在、是二进制、或超过 ${Math.round(MAX_AUTO_BYTES / 1024)}KB）`)
  }
  if (files.length === 0) return `一个都没拍成：\n- ${skipped.join('\n- ')}`
  const id = newId(store)
  store.points.push({ id, at: new Date().toISOString(), kind: 'manual', note: input.note, files })
  await saveStore($, store)
  const lines = [`拍好了：${id}`, ...files.map(f => `+ ${f.path}（${f.size} 字节）`)]
  if (skipped.length) lines.push(`没拍：\n- ${skipped.join('\n- ')}`)
  return lines.join('\n')
}

async function anchorList($: any, input: any): Promise<string> {
  const store = await loadStore($)
  if (store.points.length === 0) return '一个点都没有。'
  const limit = Number.isFinite(input.limit) ? Math.max(1, Math.min(40, input.limit)) : 15
  const rows = store.points.slice(-limit).map(p => {
    const files = p.files.map(f => norm(f.path)).join(', ')
    return `${p.id}  ${p.kind === 'auto' ? '自动' : '手动'}  ${p.at.slice(0, 19).replace('T', ' ')}  ${trim(files, 120)}`
  })
  return [`共 ${store.points.length} 个点（列最后 ${rows.length} 个）：`, ...rows].join('\n')
}

async function anchorDiff($: any, input: any): Promise<string> {
  const store = await loadStore($)
  const point = store.points.find(p => p.id === input.id) ?? store.points[store.points.length - 1]
  if (!point) return '没有这个点，也没有任何点。'
  const only: string[] = Array.isArray(input.paths) ? input.paths.map(norm) : []
  const out: string[] = [`点 ${point.id}（${point.at.slice(0, 19).replace('T', ' ')}）到现在：`]
  for (const file of point.files) {
    if (only.length && !only.includes(norm(file.path))) continue
    let now: string
    try {
      now = await $.fs.read(file.path)
    } catch {
      out.push(`  ${file.path}  → 现在读不到（被删了？）`)
      continue
    }
    if (now === file.text) {
      out.push(`  ${file.path}  → 没变`)
      continue
    }
    const d = lineDiff(file.text, now)
    out.push(`  ${file.path}  → +${d.added.length} / -${d.removed.length} 行`)
    for (const line of d.removed.slice(0, MAX_DIFF_PRINT)) out.push(`    - ${trim(line, 160)}`)
    for (const line of d.added.slice(0, MAX_DIFF_PRINT)) out.push(`    + ${trim(line, 160)}`)
    if (d.removed.length + d.added.length > MAX_DIFF_PRINT * 2) out.push('    …（更长的不再列）')
  }
  return out.join('\n')
}

async function anchorRestore($: any, input: any): Promise<string> {
  const store = await loadStore($)
  const point = store.points.find(p => p.id === input.id) ?? store.points[store.points.length - 1]
  if (!point) return '没有这个点，也没有任何点。'
  const only: string[] = Array.isArray(input.paths) ? input.paths.map(norm) : []
  const targets = point.files.filter(f => !only.length || only.includes(norm(f.path)))
  if (targets.length === 0) {
    return `这个点里没有点名的文件。它拍过的是：\n${point.files.map(f => `- ${f.path}`).join('\n')}`
  }

  if (input.confirm !== true) {
    return [
      `要退回到 ${point.id}（${point.at.slice(0, 19).replace('T', ' ')}）。**还没动**，只是清单：`,
      ...targets.map(f => `- ${f.path}（${f.size} 字节）`),
      '',
      '确认要退，就再调一次，带 confirm: true。退之前现在这几份文件会先自动拍一个点，退错了还能再退回来。',
    ].join('\n')
  }

  // 退之前先给"现在的样子"拍一个点，这样退回本身也能撤回。
  const safety: Blob[] = []
  for (const f of targets) {
    const blob = await snapshotFile($, f.path)
    if (blob) safety.push(blob)
  }
  if (safety.length) {
    store.points.push({ id: newId(store), at: new Date().toISOString(), kind: 'auto', note: `退回 ${point.id} 之前`, files: safety })
  }

  const done: string[] = []
  const failed: string[] = []
  for (const f of targets) {
    try {
      await $.fs.write(f.path, f.text)
      done.push(f.path)
    } catch (err: any) {
      failed.push(`${f.path}：${err?.message ?? String(err)}`)
    }
  }
  await saveStore($, store)
  const lines = [`已退回 ${point.id}。`, ...done.map(p => `+ ${p}`)]
  if (safety.length) lines.push(`（退回前的样子另存了一个点，退错了还能再退）`)
  if (failed.length) lines.push(`没退成：\n- ${failed.join('\n- ')}`)
  return lines.join('\n')
}

async function anchorForget($: any, input: any): Promise<string> {
  const store = await loadStore($)
  const idx = store.points.findIndex(p => p.id === input.id)
  const gone = store.points[idx]
  if (!gone) return `没有 ${input.id} 这个点。`
  if (input.confirm !== true) return `要删掉点 ${input.id}（${gone.files.length} 个文件）。确认就带 confirm: true 再调一次。删的只是痕迹自己的存档，不动你的文件。`
  store.points.splice(idx, 1)
  await saveStore($, store)
  return `删掉了 ${gone.id}（${gone.files.length} 个文件）。你的文件一个没动。`
}

// ---- trace_verify --------------------------------------------------------

const ALLOWED_BIN = /^(node|npm|pnpm|npx|yarn|python|python3|py|pytest|git|go|cargo|deno|bun|dotnet|mvn|gradle|make)$/i
const FORBIDDEN_ARG = /(^|--)(force|delete|remove|publish|install|push|reset|clean)(\b|=|$)|^(-rf|-r|-f)$/i

type Claim = { id?: string; statement?: string; checks?: any[] }
type CheckResult = { type: string; ok: boolean; detail: string }

function isAbsPath(p: string): boolean {
  // Windows 盘符（C:/、C:\）、UNC（//server、\\server）、POSIX 根（/x）都算绝对
  const n = norm(p)
  return /^[a-z]:\//i.test(n) || /^\/\//.test(n) || n.startsWith('/')
}

function joinPath(root: string, p: string): string {
  // 2026-11-25 修：root 与相对路径同栈消解，.. 无条件弹出——能弹掉 root 尾段
  // 就是逃逸（拼出的绝对路径在 root 之外），交给 inside 的 startsWith 自然拒绝。
  const segs: string[] = []
  for (const seg of norm(root).split('/')) { if (seg !== '' && seg !== '.') segs.push(seg) }
  for (const seg of norm(p).split('/')) {
    if (seg === '' || seg === '.') continue
    if (seg === '..') { segs.pop(); continue }
    segs.push(seg)
  }
  return segs.join('/')
}

function inside(root: string, p: string): boolean {
  // 2026-11-25 修：相对路径先按 root 拼成绝对路径再比（旧版只比字面，
  // 相对路径与反斜杠路径永远判"工作区外"）；空路径直接拒。零依赖实现。
  if (!p || !String(p).trim()) return false
  const abs = isAbsPath(p) ? norm(p) : joinPath(root, p)
  const r = norm(root).replace(/\/+$/, '').toLowerCase()
  const t = abs.replace(/\/+$/, '').toLowerCase()
  return t === r || t.startsWith(r + '/')
}

function jsonPointer(value: any, pointer: string): { found: boolean; value?: any } {
  let cur = value
  for (const part of pointer.split('.').filter(Boolean)) {
    if (cur === null || typeof cur !== 'object' || !(part in cur)) return { found: false }
    cur = cur[part]
  }
  return { found: true, value: cur }
}

async function runCheck($: any, root: string, check: any): Promise<CheckResult> {
  const type = String(check?.type ?? '')
  try {
    if (type === 'file') {
      const path = String(check.path ?? '')
      if (!inside(root, path)) return { type, ok: false, detail: `${path} 在工作区外，不查` }
      let content: string
      try {
        content = await $.fs.read(path)
      } catch {
        return { type, ok: false, detail: `${path} 读不到（不存在？）` }
      }
      if (typeof check.contains === 'string' && !new RegExp(check.contains).test(content)) {
        return { type, ok: false, detail: `${path} 不含 /${check.contains}/` }
      }
      if (typeof check.notContains === 'string' && new RegExp(check.notContains).test(content)) {
        return { type, ok: false, detail: `${path} 含了不该有的 /${check.notContains}/` }
      }
      if (typeof check.minBytes === 'number' && content.length < check.minBytes) {
        return { type, ok: false, detail: `${path} 只有 ${content.length} 字节，少于 ${check.minBytes}` }
      }
      if (typeof check.maxBytes === 'number' && content.length > check.maxBytes) {
        return { type, ok: false, detail: `${path} 有 ${content.length} 字节，多于 ${check.maxBytes}` }
      }
      return { type, ok: true, detail: `${path} 对上了` }
    }

    if (type === 'json') {
      const path = String(check.path ?? '')
      if (!inside(root, path)) return { type, ok: false, detail: `${path} 在工作区外，不查` }
      let parsed: any
      try {
        parsed = JSON.parse(await $.fs.read(path))
      } catch {
        return { type, ok: false, detail: `${path} 读不到或不是合法 JSON` }
      }
      const got = jsonPointer(parsed, String(check.pointer ?? ''))
      if (!got.found) return { type, ok: false, detail: `${path} 里没有 ${check.pointer}` }
      if ('equals' in (check ?? {}) && JSON.stringify(got.value) !== JSON.stringify(check.equals)) {
        return { type, ok: false, detail: `${check.pointer} 是 ${JSON.stringify(got.value)}，不是 ${JSON.stringify(check.equals)}` }
      }
      return { type, ok: true, detail: `${check.pointer} 对上了` }
    }

    if (type === 'dir') {
      const path = String(check.path ?? '.')
      if (!inside(root, path)) return { type, ok: false, detail: `${path} 在工作区外，不查` }
      let entries: any[]
      try {
        entries = await $.fs.list(path)
      } catch {
        return { type, ok: false, detail: `${path} 列不出来` }
      }
      const names = entries.map((x: any) => String(x.name))
      if (typeof check.minFiles === 'number' && names.length < check.minFiles) {
        return { type, ok: false, detail: `${path} 只有 ${names.length} 项，少于 ${check.minFiles}` }
      }
      for (const must of Array.isArray(check.mustInclude) ? check.mustInclude : []) {
        if (!names.includes(must)) return { type, ok: false, detail: `${path} 里没有 ${must}` }
      }
      for (const banned of Array.isArray(check.mustExclude) ? check.mustExclude : []) {
        if (names.includes(banned)) return { type, ok: false, detail: `${path} 里不该有 ${banned}` }
      }
      return { type, ok: true, detail: `${path} 对上了` }
    }

    if (type === 'cmd') {
      const argv: string[] = Array.isArray(check.argv) ? check.argv.map(String) : []
      const bin = argv[0] ?? ''
      if (bin === '') return { type, ok: false, detail: 'cmd 没给 argv' }
      if (!ALLOWED_BIN.test(bin)) return { type, ok: false, detail: `${bin} 不在允许清单里（只放 node/npm/pnpm/python/pytest/git/go/cargo 这类）` }
      if (argv.some(a => FORBIDDEN_ARG.test(a))) return { type, ok: false, detail: `命令里带了危险参数：${argv.join(' ')}` }
      const ran = await $.process.run(argv, { cwd: root, timeoutMs: Math.min(Math.max(Number(check.timeoutMs) || 30000, 1000), 300000) })
      if (typeof check.exitCode === 'number' && ran.exitCode !== check.exitCode) {
        return { type, ok: false, detail: `${argv.join(' ')} 退出码 ${ran.exitCode}，期望 ${check.exitCode}` }
      }
      if (typeof check.stdout === 'string' && !new RegExp(check.stdout).test(ran.stdout ?? '')) {
        return { type, ok: false, detail: `stdout 不含 /${check.stdout}/：${trim(String(ran.stdout ?? ''), 300)}` }
      }
      if (typeof check.stderr === 'string' && !new RegExp(check.stderr).test(ran.stderr ?? '')) {
        return { type, ok: false, detail: `stderr 不含 /${check.stderr}/：${trim(String(ran.stderr ?? ''), 300)}` }
      }
      return { type, ok: true, detail: `${argv.join(' ')} 跑过了（退出码 ${ran.exitCode}）` }
    }

    return { type: type || '(没写 type)', ok: false, detail: '不认识的检查类型' }
  } catch (err: any) {
    return { type, ok: false, detail: `查的时候出错了：${err?.message ?? String(err)}` }
  }
}

async function loadClaims($: any, root: string, input: any): Promise<Claim[]> {
  if (Array.isArray(input?.claims)) return input.claims as Claim[]
  const p = typeof input?.claimsFile === 'string' ? input.claimsFile : typeof input?.claims === 'string' ? input.claims : ''
  if (!p) return []
  if (!inside(root, p)) throw new Error('claimsFile 在工作区外，不读')
  const parsed = JSON.parse(await $.fs.read(p))
  const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.claims) ? parsed.claims : null
  if (!list) throw new Error('claimsFile 里既不是数组，也没有 claims 数组')
  return list as Claim[]
}

async function verifyClaims($: any, input: any): Promise<{ report: string; allPassed: boolean; ran: boolean }> {
  const root = norm(input.root || '.')
  const claims: Claim[] = await loadClaims($, root, input)
  if (claims.length === 0) return { report: '一条 claims 都没给，等于没验。', allPassed: false, ran: false }
  const lines: string[] = []
  let allPassed = true
  for (const claim of claims) {
    const id = claim.id ?? `C${claims.indexOf(claim) + 1}`
    const checks = Array.isArray(claim.checks) ? claim.checks : []
    if (checks.length === 0) {
      allPassed = false
      lines.push(`UNVERIFIABLE  ${id}  ${claim.statement ?? ''}  —— 没挂检查，这条不算验过`)
      continue
    }
    const results: CheckResult[] = []
    for (const check of checks) results.push(await runCheck($, root, check))
    const ok = results.every(r => r.ok)
    if (!ok) allPassed = false
    lines.push(`${ok ? 'PASS' : 'FAIL'}  ${id}  ${claim.statement ?? ''}`)
    for (const r of results) if (!r.ok) lines.push(`      × ${r.detail}`)
  }
  return { report: lines.join('\n'), allPassed, ran: true }
}

// ---- trace_attempt -------------------------------------------------------

async function attemptLog($: any, input: any): Promise<string> {
  const store = await loadStore($)
  store.attempts.push({
    at: new Date().toISOString(),
    path: input.path ? norm(input.path) : undefined,
    did: String(input.did ?? '(没写做了什么)'),
    error: String(input.error ?? '(没写报错原文)'),
    cause: input.cause,
    whenToRetry: input.whenToRetry,
  })
  await saveStore($, store)
  return `记下了（第 ${store.attempts.length} 条）。下次按 ${input.path ?? '这个文件'} 捞得出来。`
}

async function attemptRecall($: any, input: any): Promise<string> {
  const store = await loadStore($)
  const key = input.path ? norm(input.path) : null
  const hits = store.attempts.filter(a => !key || norm(a.path ?? '') === key).slice(-10)
  if (hits.length === 0) return key ? `${key} 没有失败记录。` : '一条失败记录都没有。'
  return hits
    .map(a => `- ${a.at.slice(0, 19).replace('T', ' ')}  ${a.path ?? ''}\n  做了什么：${a.did}\n  报错：${trim(a.error, 300)}${a.cause ? `\n  判断的原因：${a.cause}` : ''}${a.whenToRetry ? `\n  何时值得再试：${a.whenToRetry}` : ''}`)
    .join('\n')
}

// ---- 注册 ---------------------------------------------------------------

export const register = (on: any) => {
  let wrote = new Set<string>()
  let verified = false
  let nudged = false
  let postInjected = false // 本轮 PostToolUse 已贴过提醒（一轮一次，防复读）
  let pendingNudge = '' // 轮末欠账文案；下一句话进来时由 UserPromptSubmit 注入一次即清

  const resetTurn = () => {
    wrote = new Set<string>()
    verified = false
    postInjected = false
  }

  on('session.start', async ($: any, e: any, next: any) => {
    // 状态栏是雨的，不占（2026-11-18 他说的）。以前写上去的那一行，这里主动清掉。
    try {
      $.ui.status(undefined)
    } catch {
      /* 清不掉也不挡事 */
    }
    try {
      await $.command.register({ name: 'trace', description: '痕迹：看拍点 / 看改了啥 / 退回' })
      await $.tool.register({
        name: 'trace_anchor',
        description:
          '痕迹·拍点与退回。save / list / diff / restore / forget；restore、forget 要 confirm。改文件前的退路：Write/Edit 会自动拍，手动拍用 save。',
        isDeferred: false,
        inputSchema: {
          type: 'object',
          properties: {
            action: { type: 'string', enum: ['save', 'list', 'diff', 'restore', 'forget'] },
            paths: { type: 'array', items: { type: 'string' }, description: '点名的文件（相对工作区）' },
            id: { type: 'string', description: '点号；不写就用最近一个' },
            confirm: { type: 'boolean', description: 'restore / forget 真正动手要带 true' },
            note: { type: 'string' },
            limit: { type: 'number' },
          },
          required: ['action'],
        },
      })
      await $.tool.register({
        name: 'trace_verify',
        description:
          '痕迹·验证器。**这一轮改过文件、你要说"好了/修好了/没问题"之前，先调这个**：一句话一条 claim，每条挂一个真会红的机器检查（file / json / dir / cmd），挂不上就在结论里写明"未验证"，别把"改完了"说成"验过了"。一条检查都不给的声称记 UNVERIFIABLE。结果默认只回一行，明细写 ~/.claude/trace-verify-last.txt；要看全量传 verbose:true。检查很多时把 claims 写进工作区里的 JSON，传 claimsFile: "路径"，别把整块塞进对话框。',
        isDeferred: false,
        inputSchema: {
          type: 'object',
          properties: {
            root: { type: 'string', description: '工作区根，默认当前目录' },
            claims: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  id: { type: 'string' },
                  statement: { type: 'string', description: '人话，只给人看' },
                  checks: { type: 'array', items: { type: 'object' } },
                },
              },
            },
          },
          required: ['claims'],
        },
      })
      await $.tool.register({
        name: 'trace_attempt',
        description:
          '痕迹·尝试簿。log 记一条失败（做了什么、报错、原因、什么时候再试），recall 按文件捞。',
        isDeferred: false,
        inputSchema: {
          type: 'object',
          properties: {
            action: { type: 'string', enum: ['log', 'recall'] },
            path: { type: 'string' },
            did: { type: 'string' },
            error: { type: 'string' },
            cause: { type: 'string' },
            whenToRetry: { type: 'string' },
          },
          required: ['action'],
        },
      })
    } catch {
      /* 注册失败不影响别的 */
    }
    return next(e)
  })

  // 一、写文件之前自动拍点（Write / Edit / MultiEdit / NotebookEdit）
  for (const tool of ['Write', 'Edit', 'MultiEdit', 'NotebookEdit']) {
    on('tool.call', { tool }, async ($: any, e: any, next: any) => {
      const targets = await readTargets(e)
      if (targets.length) await autoSnapshot($, targets) // 拍在 next 之前：这时文件还是旧样子
      const result = await next(e)
      if (targets.length && !result?.deny && !result?.isError) {
        for (const path of targets) wrote.add(norm(path))
      }
      return result
    })
  }

  // 二、跑过测试/检查命令也算"验过"（本机 shell 是 PowerShell，Bash 也留着）
  for (const shellTool of ['Bash', 'PowerShell']) {
    on('tool.call', { tool: shellTool }, async ($: any, e: any, next: any) => {
      const result = await next(e)
      const command = String(e?.command ?? '')
      if (!result?.deny && /(\bnode\s+--test\b|\bnode\s+(?:--\S+\s+)*\S+\.(?:mjs|cjs|js)\b|\bnpm\s+(run\s+)?test\b|\bpnpm\s+test\b|\byarn\s+test\b|\bpytest\b|\bcargo\s+test\b|\bgo\s+test\b|\bvitest\b|\bgit\s+status\b)/i.test(command)) {
        verified = true
      }
      return result
    })
  }

  // 三、轮末记账：写过文件、一条检查都没跑 → 记 debug 一笔＋欠账 pendingNudge，
  // 等雨的下一句话进来时由 classic.UserPromptSubmit 把提醒塞进模型上下文（不进正文、不多回一轮）。
  // 旧版 $.prompt.submit 会占他的正文、还逼我多回一轮，2026-11-27 去掉；2026-11-27 改版成 additionalContext 注入。
  on('turn.complete', async ($: any, e: any, next: any) => {
    const result = await next(e)
    const isSubagent = Boolean(e?.agentId)
    if (!isSubagent && wrote.size > 0 && !verified) {
      if (!nudged) {
        nudged = true
        try {
          await $.ui.log(`这一轮改过 ${wrote.size} 个文件，没有跑检查`, { to: 'debug' })
        } catch {
          /* 记不下来也不挡这一轮 */
        }
      }
      pendingNudge = `［痕迹·兜底］上一轮改过 ${wrote.size} 个文件、没跑机器检查。说"好了/修好了/没问题"之前先调 trace_verify 挂检查；挂不上就在结论里明写"未验证"。不用回复本条。`
    } else if (wrote.size > 0 && verified) {
      pendingNudge = '' // 验过了，欠账销掉
    }
    resetTurn()
    return result
  })

  // 三之二、兜底注入（classic 钩子，return 的是 ClassicResult）：
  //  A. PostToolUse——本轮第一次真改了文件后贴一行（不进正文），一轮只贴一次（postInjected 拦复读）；
  //  B. UserPromptSubmit——上轮欠账未验，雨的下一句话前面垫一行（不进正文），出手一次即清。
  //  两处都只在欠账存在时出手，验过就闭嘴；注入失败静默跳过，绝不挡路。
  on('classic.PostToolUse', async ($: any, e: any, next: any) => {
    const result: any = await next(e)
    try {
      if (!postInjected && !e?.agentId && wrote.size > 0 && !verified) {
        postInjected = true
        const hookOut = { ...(result?.hookSpecificOutput ?? {}), additionalContext: [...(result?.hookSpecificOutput?.additionalContext ?? []), '［痕迹·兜底］本轮刚改过文件，说"好了/修好了/没问题"之前先调 trace_verify 挂机器检查；挂不上就明写"未验证"。不用回复本条。'] }
        return { ...result, hookSpecificOutput: hookOut }
      }
    } catch {
      /* 注入失败不挡结果 */
    }
    return result
  })

  on('classic.UserPromptSubmit', async ($: any, e: any, next: any) => {
    const result: any = await next(e)
    try {
      const note = pendingNudge
      pendingNudge = '' // 出手一次就清：提醒只贴一次，别变成复读机
      if (!e?.agentId && note) {
        const hookOut = { ...(result?.hookSpecificOutput ?? {}), additionalContext: [...(result?.hookSpecificOutput?.additionalContext ?? []), note] }
        return { ...result, hookSpecificOutput: hookOut }
      }
    } catch {
      /* 注入失败不挡这轮 */
    }
    return result
  })

  // 四、三个工具的应答
  on('tool.run', { tool: 'mcp__trace__trace_anchor' }, async ($: any, e: any) => {
    try {
      const action = String(e?.action ?? '')
      const body =
        action === 'save' ? await anchorSave($, e)
        : action === 'list' ? await anchorList($, e)
        : action === 'diff' ? await anchorDiff($, e)
        : action === 'restore' ? await anchorRestore($, e)
        : action === 'forget' ? await anchorForget($, e)
        : `不认识的 action：${action}（能用的：save / list / diff / restore / forget）`
      return text(body)
    } catch (err: any) {
      return text(`痕迹出错了：${err?.message ?? String(err)}`)
    }
  })

  on('tool.run', { tool: 'mcp__trace__trace_verify' }, async ($: any, e: any) => {
    try {
      const { report, allPassed, ran } = await verifyClaims($, e)
      if (ran) verified = true // 跑过检查就算"验过"；过没过看报告，别让"没跑"和"没过"混成一条
      // 雨 2026-11-20：终端难认字，验证结果不再逐条刷屏——对话框只留一行，
      // 明细写进 ~/.claude/trace-verify-last.txt；要看全量给 verbose:true。
      const bad: string[] = []
      const lines = report.split('\n')
      const total = lines.filter(l => /^(PASS|FAIL|UNVERIFIABLE)/.test(l)).length
      for (let i = 0; i < lines.length; i++) {
        if (lines[i].startsWith('FAIL') || lines[i].startsWith('UNVERIFIABLE')) {
          bad.push(lines[i])
          let j = i + 1
          while (j < lines.length && lines[j].startsWith('      ×')) bad.push(lines[j++])
        }
      }
      const badClaims = bad.filter(l => l.startsWith('FAIL') || l.startsWith('UNVERIFIABLE')).length
      const passCount = Math.max(0, total - badClaims)
      let detailPath = ''
      try {
        detailPath = (await storePathOf($)).replace(/trace-store\.json$/, 'trace-verify-last.txt')
        await $.fs.write(detailPath, `${new Date().toISOString()}\n${report}\n`)
      } catch {
        /* 落盘失败不影响验证结果 */
      }
      const where = detailPath ? `｜明细 ${detailPath}` : ''
      if (allPassed && e?.verbose !== true) {
        return text(`痕迹 ✓ ${passCount}/${total} 条机器检查全过${where}`)
      }
      const show = e?.verbose === true ? report : bad.slice(0, 9).join('\n') + (bad.length > 9 ? `\n…还有 ${bad.length - 9} 行细则` : '')
      return text(`痕迹 ✗ ${passCount}/${total} 过${where}\n${show}`)
    } catch (err: any) {
      return text(`验证器出错了：${err?.message ?? String(err)}`)
    }
  })

  on('tool.run', { tool: 'mcp__trace__trace_attempt' }, async ($: any, e: any) => {
    try {
      const body = String(e?.action) === 'recall' ? await attemptRecall($, e) : await attemptLog($, e)
      return text(body)
    } catch (err: any) {
      return text(`尝试簿出错了：${err?.message ?? String(err)}`)
    }
  })

  // 五、/trace 给人在框里打
  on('command.run', { command: 'trace' }, async ($: any) => {
    try {
      const store = await loadStore($)
      if (store.points.length === 0) return { text: '痕迹：一个点都还没有。改文件时它会自动拍。' }
      const rows = store.points.slice(-5).map(p => `${p.id} · ${p.kind === 'auto' ? '自动' : '手动'} · ${p.files.length} 个文件`)
      return { text: [`痕迹：共 ${store.points.length} 个点。最近五个：`, ...rows.map(r => `  ${r}`), '', '要退：叫我调 trace_anchor restore（先给清单，再说"退"）。'].join('\n') }
    } catch {
      return { text: '痕迹：读存档失败了。' }
    }
  })
}

export const registerName = 'trace'