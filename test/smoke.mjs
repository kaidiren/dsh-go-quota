// dsh-go-quota 冒烟测试：不需要真实网关，mock 掉 fetch 与宿主上下文，
// 端到端跑一遍 host 半边的路由处理器、额度表解析与缓存。
//
//   node test/smoke.mjs
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// 全程把 DSH_HOME 指到临时目录，绝不读写用户真实的缓存文件。
const SANDBOX_HOME = mkdtempSync(join(tmpdir(), 'goq-home-'))
const PREVIOUS_DSH_HOME = process.env.DSH_HOME
process.env.DSH_HOME = SANDBOX_HOME

const MODULE = new URL('../lib/index.js', import.meta.url)
const SYNC = await import(new URL('../lib/limits-sync.js', import.meta.url))

/** mock 全量额度表：覆盖各节断言用到的模型（金额取 go 档）。 */
const MOCK_MODELS = [
  {
    id: 'deepseek-v4.1-flash',
    name: 'DeepSeek V4.1 Flash 1017',
    canonical_id: 'deepseek/deepseek-v4.1-flash-1017',
    go: { monthly_usage: { go: 100, 'go-plus': 200, 'go-teams': 105 } }
  },
  {
    id: 'deepseek-v4-pro',
    name: 'DeepSeek V4 Pro',
    canonical_id: 'deepseek/deepseek-v4-pro',
    go: { monthly_usage: { go: 15, 'go-plus': 60, 'go-teams': 20 } }
  },
  {
    id: 'glm-5.3',
    name: 'GLM-5.3',
    canonical_id: 'zhipuai/glm-5.3',
    go: { monthly_usage: { go: 200, 'go-plus': 400, 'go-teams': 205 } }
  },
  {
    id: 'muse-ember-1.1-free',
    name: 'Muse Ember 1.1 Free',
    canonical_id: 'meta/muse-ember-1.1',
    go: { monthly_usage: null }
  }
]

/** 等启动时的那次同步落地（mock fetch 立即返回，30ms 足够）。 */
const settle = () => new Promise((resolve) => setTimeout(resolve, 30))

/** 上游返回一份固定的额度响应（含可同步成功的 models 全量表）。 */
function mockUsageFetch() {
  globalThis.fetch = async (url) => {
    if (String(url).includes('inference/go/v1/models')) {
      return { ok: true, status: 200, json: async () => ({ data: MOCK_MODELS }) }
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({
        usage: {
          rolling: { status: 'ok', percent: 8, resetsAt: '2026-09-29T20:00:00Z' },
          weekly: { status: 'ok', percent: 4, resetsAt: '2026-10-05T00:00:00Z' },
          monthly: { status: 'ok', percent: 34, resetsAt: '2026-10-11T01:05:18Z' }
        }
      })
    }
  }
}

/**
 * 造一个宿主上下文。
 * 默认走**新版** DSH 的 configEditor 路径（真实环境就是这条）；
 * legacy=true 时改用旧版 settings.get()；neither=true 时两条都读不到，
 * 用于验证 profile patch 文件兜底。
 */
function fakeContext(model = 'deepseek-v4.1-flash', { legacy = false, neither = false } = {}) {
  const routes = new Map()
  const selection = { provider: 'opencode-go', model, reasoningEffort: 'max' }
  return {
    routes,
    ctx: {
      effect: (fn) => fn(),
      get(name) {
        if (name === 'credentials') return { resolve: async () => ({ value: 'sk-fake' }) }
        if (neither) return undefined
        if (name === 'settings') {
          if (!legacy) return undefined
          return { get: (ns) => (ns === 'agent-default-model' ? selection : undefined) }
        }
        if (name === 'configEditor') {
          if (legacy) return undefined
          return {
            entries: () => [{ options: { id: 'agent-default-model' }, fiber: { config: selection } }]
          }
        }
        return undefined
      },
      webServer: {
        register: (options) => {
          routes.set(options.path, options.handler)
        }
      }
    }
  }
}

/** 调一次路由，收集状态码与响应体。 */
async function call(handler, url = '/dsh-go-quota/usage', method = 'GET') {
  let body = ''
  let status = 200
  const res = {
    setHeader() {},
    set statusCode(value) {
      status = value
    },
    get statusCode() {
      return status
    },
    end(value) {
      body = value
    }
  }
  await handler({ method, url }, res)
  return { status, json: body.length > 0 ? JSON.parse(body) : null }
}

const mod = await import(MODULE)
assert.equal(mod.name, 'dsh-go-quota')
assert.deepEqual(mod.inject, ['webServer', 'credentials'])

// ── 1. 新版 DSH：从 configEditor 读到模型并按额度表精确命中 ──
mockUsageFetch()
{
  const { routes, ctx } = fakeContext('deepseek-v4.1-flash')
  mod.apply(ctx)
  await settle()
  const handler = routes.get('/dsh-go-quota/usage')
  assert.equal(typeof handler, 'function', '路由应已注册')

  const out = await call(handler)
  assert.equal(out.status, 200)
  assert.equal(out.json.model, 'deepseek-v4.1-flash', '必须能从新版 configEditor 读到模型')
  assert.equal(out.json.limitSource, 'model', '命中额度表')
  assert.equal(out.json.unlimited, false)
  // deepseek-v4.1-flash 官方月上限 $100 → 5h $20 / 周 $50 / 月 $100
  assert.deepEqual(out.json.limits, { rolling: 20, weekly: 50, monthly: 100 })
  assert.equal(out.json.usage.monthly.percent, 34)
  // 34% × $100 = $34
  assert.equal((out.json.limits.monthly * out.json.usage.monthly.percent) / 100, 34)
  // 沙箱里没有预置缓存，启动同步须落地为 synced 全量表
  assert.equal(out.json.tableSource, 'synced')
}

// ── 2. 旧版 DSH（settings.get 路径）也必须读到模型 ──
{
  const { routes, ctx } = fakeContext('deepseek-v4-pro', { legacy: true })
  mod.apply(ctx)
  await settle()
  const out = await call(routes.get('/dsh-go-quota/usage'))
  assert.equal(out.json.model, 'deepseek-v4-pro')
  assert.equal(out.json.limitSource, 'model')
  assert.deepEqual(out.json.limits, { rolling: 3, weekly: 7.5, monthly: 15 })
}

// ── 3. 不在表里的 DeepSeek 变体不能被前缀蒙中 ──
mockUsageFetch()
{
  const { routes, ctx } = fakeContext('deepseek-v4-flash')
  mod.apply(ctx)
  await settle()
  const out = await call(routes.get('/dsh-go-quota/usage'))
  assert.equal(out.json.limitSource, 'default', '表里没有 deepseek-v4-flash，必须标成 default')
  assert.deepEqual(out.json.limits, { rolling: 12, weekly: 30, monthly: 60 }, '兜底仍给 $60')
}

// ── 3b. 官方把模型改名为 deepseek-flash：别名仍须命中额度表里的 V4.1 Flash 档 ──
mockUsageFetch()
{
  const { routes, ctx } = fakeContext('deepseek-flash')
  mod.apply(ctx)
  await settle()
  const out = await call(routes.get('/dsh-go-quota/usage'))
  assert.equal(out.json.model, 'deepseek-flash', '回报的仍是官方现用名')
  assert.equal(out.json.limitSource, 'model', 'deepseek-flash 就是 V4.1 Flash，必须命中而不是兜底')
  assert.deepEqual(out.json.limits, { rolling: 20, weekly: 50, monthly: 100 }, '同一档 $100')
}

// ── 3c. canonical 全名与带 provider 前缀的模型名（走同步表）──
mockUsageFetch()
{
  const { routes, ctx } = fakeContext('deepseek/deepseek-v4.1-flash-1017')
  mod.apply(ctx)
  await settle()
  const out = await call(routes.get('/dsh-go-quota/usage'))
  assert.equal(out.json.limitSource, 'model', 'canonical 全名应命中（后缀别名）')
  assert.deepEqual(out.json.limits, { rolling: 20, weekly: 50, monthly: 100 })
}
{
  const { routes, ctx } = fakeContext('opencode-go/glm-5.3')
  mod.apply(ctx)
  await settle()
  const out = await call(routes.get('/dsh-go-quota/usage'))
  assert.equal(out.json.limitSource, 'model', '带 provider 前缀应按后缀命中')
  assert.deepEqual(out.json.limits, { rolling: 40, weekly: 100, monthly: 200 }, '非 DeepSeek 模型同样命中（全部模型口径）')
}

// ── 4. 未收录模型：标成 default，界面据此不显示括号 ──
{
  const { routes, ctx } = fakeContext('some-unknown-model')
  mod.apply(ctx)
  await settle()
  const out = await call(routes.get('/dsh-go-quota/usage'))
  assert.equal(out.json.limitSource, 'default')
  assert.deepEqual(out.json.limits, { rolling: 12, weekly: 30, monthly: 60 }, '兜底仍给 $60')
}

// ── 5. 两条配置接口都读不到时，回退解析 profile 的 cordis.patch.yml ──
{
  const home = mkdtempSync(join(tmpdir(), 'goq-'))
  mkdirSync(join(home, 'profiles', 'web'), { recursive: true })
  writeFileSync(
    join(home, 'profiles', 'web', 'cordis.patch.yml'),
    [
      '# 测试用 patch',
      '- id: agent-default-model',
      '  name: "@deepseek-ai/dsh-agent-default-model"',
      '  config:',
      '    provider: opencode-go',
      '    model: deepseek-v4-pro',
      '    reasoningEffort: max',
      '- id: web-search-deepseek',
      '  config:',
      '    model: deepseek-v4.1-flash',
      ''
    ].join('\n')
  )
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    const { routes, ctx } = fakeContext('ignored', { neither: true })
    mod.apply(ctx)
    await settle()
    const out = await call(routes.get('/dsh-go-quota/usage'))
    assert.equal(out.json.model, 'deepseek-v4-pro', '应从 profile patch 文本解析出模型')
    assert.equal(out.json.limitSource, 'model')
    assert.deepEqual(out.json.limits, { rolling: 3, weekly: 7.5, monthly: 15 }, 'deepseek-v4-pro 是 $15 档')
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    rmSync(home, { recursive: true, force: true })
  }
}

// ── 6. 限时免费模型（monthly_usage === null）：显示为无限、不给金额 ──
mockUsageFetch()
{
  const { routes, ctx } = fakeContext('muse-ember-1.1-free')
  mod.apply(ctx)
  await settle()
  const out = await call(routes.get('/dsh-go-quota/usage'))
  assert.equal(out.json.unlimited, true, '免费模型应标为不限量')
  assert.equal(out.json.limitSource, 'model')
  assert.equal(out.json.limits, null, '不限量模型没有金额表')
}

// ── 7. 上游 403：路由返回 502 与可读原因 ──
{
  globalThis.fetch = async () => ({ ok: false, status: 403, json: async () => ({}) })
  const { routes, ctx } = fakeContext()
  mod.apply(ctx)
  const out = await call(routes.get('/dsh-go-quota/usage'))
  assert.equal(out.status, 502)
  assert.match(out.json.error, /HTTP 403/)
}

// ── 8. 方法限制 ──
{
  mockUsageFetch()
  const { routes, ctx } = fakeContext()
  mod.apply(ctx)
  const out = await call(routes.get('/dsh-go-quota/usage'), '/dsh-go-quota/usage', 'POST')
  assert.equal(out.status, 405)
}

// ── 9. models 接口解析：固定取 go 档、全部模型收录、null 为不限量、canonical 别名 ──
{
  const payload = {
    object: 'list',
    data: [
      {
        id: 'deepseek-v4.1-flash',
        name: 'DeepSeek V4.1 Flash 1017',
        canonical_id: 'deepseek/deepseek-v4.1-flash-1017',
        go: { monthly_usage: { go: 100, 'go-plus': 200, 'go-teams': 105 } }
      },
      {
        id: 'glm-5.3',
        name: 'GLM-5.3',
        canonical_id: 'zhipuai/glm-5.3',
        go: { monthly_usage: { go: 200, 'go-plus': 400, 'go-teams': 205 } }
      },
      {
        id: 'deepseek-v4-pro',
        name: 'DeepSeek V4 Pro',
        canonical_id: 'deepseek/deepseek-v4-pro',
        go: { monthly_usage: { go: 15, 'go-plus': 60, 'go-teams': 20 } }
      },
      // canonical 后缀与上一条 chat 模型相同、金额不同的变体：主键优先，不许别名覆盖
      {
        id: 'gpt-6-luna-decision',
        name: 'GPT-6 Luna Decision',
        canonical_id: 'openai/gpt-6-luna',
        go: { monthly_usage: { go: 10, 'go-plus': 40, 'go-teams': 15 } }
      },
      {
        id: 'gpt-6-luna',
        name: 'GPT-6 Luna',
        canonical_id: 'openai/gpt-6-luna',
        go: { monthly_usage: { go: 15, 'go-plus': 60, 'go-teams': 20 } }
      },
      {
        id: 'muse-ember-1.1-free',
        name: 'Muse Ember 1.1 Free',
        canonical_id: 'meta/muse-ember-1.1',
        go: { monthly_usage: null }
      },
      // 没有 go.monthly_usage 的记录整条跳过；只有 go-plus 没有 go 档的也跳过（不拿别档冒充）
      { id: 'no-go-model', name: 'No Go' },
      { id: 'plus-only', name: 'Plus Only', go: { monthly_usage: { 'go-plus': 60 } } }
    ]
  }
  const parsed = SYNC.parseLimits(payload)
  assert.notEqual(parsed, null)
  assert.equal(parsed.limits['deepseek-v4.1-flash'], 100, '固定取 go 档，不是 go-plus 的 200')
  assert.equal(parsed.limits['deepseek-v4-pro'], 15)
  assert.equal(parsed.limits['glm-5.3'], 200, '非 DeepSeek 模型同样收录（全部模型口径）')
  assert.equal(parsed.limits['deepseek/deepseek-v4.1-flash-1017'], 100, 'canonical 全名登记为别名键')
  assert.equal(parsed.limits['deepseek-v4.1-flash-1017'], 100, 'canonical 后缀登记为别名键')
  assert.equal(parsed.limits['gpt-6-luna'], 15, 'id 主键不被同后缀的 decision 变体别名覆盖')
  assert.equal(parsed.limits['gpt-6-luna-decision'], 10)
  assert.equal('muse-ember-1.1-free' in parsed.limits, false, '不限量模型不进金额表')
  assert.ok(parsed.unlimited.includes('muse-ember-1.1-free'), 'monthly_usage 为 null 进不限量集合')
  assert.ok(parsed.unlimited.includes('meta/muse-ember-1.1'), '不限量模型的 canonical 别名同样登记')
  assert.equal('no-go-model' in parsed.limits, false, '没有 go.monthly_usage 的记录跳过')
  assert.equal('plus-only' in parsed.limits, false, '没有 go 档时跳过，不拿其他档位冒充')
  // 结构不对一律返回 null（调用方保留旧表）
  assert.equal(SYNC.parseLimits({}), null)
  assert.equal(SYNC.parseLimits({ data: [] }), null)
  assert.equal(SYNC.parseLimits('not json'), null)
  assert.equal(SYNC.parseLimits(null), null)
}

// ── 10. 归一化函数抽查 ──
{
  assert.equal(SYNC.normalizeModelId('DeepSeek V4.1 Flash (Off-Peak)'), 'deepseek-v4.1-flash')
  assert.equal(SYNC.normalizeModelId('Kimi K2.7 Code'), 'kimi-k2.7-code')
  assert.equal(SYNC.normalizeModelId('Grok 4.7 (> 200K tokens)'), 'grok-4.7')
  assert.equal(SYNC.normalizeModelId(''), null)
}

// ── 11. 缓存读写 + 启动时用缓存覆盖空表（同步失败时缓存保持生效）──
{
  const path = SYNC.cachePath()
  assert.equal(path, join(SANDBOX_HOME, 'storages', 'dsh-go-quota', 'limits.json'))
  assert.equal(
    SYNC.writeCache({
      syncedAt: 1_790_670_000_000,
      source: SYNC.SOURCE_URL,
      limits: { 'deepseek-v4-pro': 99 },
      unlimited: []
    }),
    true
  )
  const cached = SYNC.readCache()
  assert.equal(cached.limits['deepseek-v4-pro'], 99)
  assert.equal(cached.syncedAt, 1_790_670_000_000)

  // 本节要求启动同步失败、缓存表保持生效
  globalThis.fetch = async (url) => {
    if (String(url).includes('inference/go/v1/models')) return { ok: false, status: 500, json: async () => ({}) }
    return {
      ok: true,
      status: 200,
      json: async () => ({
        usage: {
          rolling: { status: 'ok', percent: 8, resetsAt: '2026-09-29T20:00:00Z' },
          weekly: { status: 'ok', percent: 4, resetsAt: '2026-10-05T00:00:00Z' },
          monthly: { status: 'ok', percent: 34, resetsAt: '2026-10-11T01:05:18Z' }
        }
      })
    }
  }
  const { routes, ctx } = fakeContext('deepseek-v4-pro')
  mod.apply(ctx)
  const out = await call(routes.get('/dsh-go-quota/usage'))
  assert.equal(out.json.tableSource, 'cache', '启动时应先采用本地缓存')
  assert.equal(out.json.tableSyncedAt, 1_790_670_000_000)
  assert.deepEqual(out.json.limits, { rolling: 19.8, weekly: 49.5, monthly: 99 }, '缓存值 99 生效')
  rmSync(path, { force: true })
}

// ── 11b. 旧文档页缓存迁移：缓存先垫底，启动同步成功后整体替换为全量表 ──
{
  const path = SYNC.cachePath()
  assert.equal(
    SYNC.writeCache({
      syncedAt: 1_790_670_000_000,
      source: 'https://opencode.ai/v2/docs/console/go/',
      limits: { 'deepseek-v4-pro': 88 },
      unlimited: []
    }),
    true
  )
  mockUsageFetch()
  const { routes, ctx } = fakeContext('glm-5.3')
  mod.apply(ctx)
  await settle()
  const out = await call(routes.get('/dsh-go-quota/usage'))
  assert.equal(out.json.tableSource, 'synced', '启动同步成功后全量表整体替换残缺缓存')
  assert.deepEqual(out.json.limits, { rolling: 40, weekly: 100, monthly: 200 }, 'glm-5.3 按同步表 $200 命中')
  const second = fakeContext('deepseek-v4-pro')
  mod.apply(second.ctx)
  await settle()
  const out2 = await call(second.routes.get('/dsh-go-quota/usage'))
  assert.equal(out2.json.limits.monthly, 15, '同步表整体替换后 deepseek-v4-pro 为 $15（不再是缓存里的 88）')
  rmSync(path, { force: true })
}

// ── 12. 界面用的美元格式化（与 lib/client.js 中的 usd() 同一实现）──
{
  const usd = (value) => '$' + (Math.round(value * 100) / 100).toFixed(2).replace(/\.?0+$/, '')
  assert.equal(usd(20.4), '$20.4')
  assert.equal(usd(60), '$60')
  assert.equal(usd(12), '$12')
  assert.equal(usd(0.96), '$0.96')
  assert.equal(usd(1.2), '$1.2')
  assert.equal(usd(7.5), '$7.5')
  assert.equal(usd(0), '$0')
  assert.equal(usd(100), '$100')
}

// ── 13. DeepSeek 官方余额：与 Go 额度并行查，币种与金额按官方结构透出 ──
{
  const usageBody = {
    usage: {
      rolling: { status: 'ok', percent: 8, resetsAt: '2026-10-31T20:00:00Z' },
      weekly: { status: 'ok', percent: 4, resetsAt: '2026-11-02T00:00:00Z' },
      monthly: { status: 'ok', percent: 34, resetsAt: '2026-11-11T01:05:18Z' }
    }
  }
  globalThis.fetch = async (url) => {
    if (String(url).includes('inference/go/v1/models')) {
      return { ok: true, status: 200, json: async () => ({ data: MOCK_MODELS }) }
    }
    if (String(url).includes('api.deepseek.com')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          is_available: true,
          balance_infos: [
            {
              currency: 'CNY',
              total_balance: '110.00',
              granted_balance: '10.00',
              topped_up_balance: '100.00'
            }
          ]
        })
      }
    }
    return { ok: true, status: 200, json: async () => usageBody }
  }
  const { routes, ctx } = fakeContext('deepseek-v4.1-flash')
  mod.apply(ctx)
  await settle()
  const out = await call(routes.get('/dsh-go-quota/usage'))
  assert.equal(out.status, 200)
  assert.deepEqual(
    out.json.deepseek,
    { currency: 'CNY', total: 110, granted: 10, toppedUp: 100, available: true },
    '余额要按官方 balance_infos 结构透出'
  )
  assert.equal(out.json.limitSource, 'model', '余额不应干扰 Go 额度命中')
}

// ── 14. 余额查询失败：只丢余额，路由本身照常成功 ──
{
  const usageBody = {
    usage: {
      rolling: { status: 'ok', percent: 8, resetsAt: '2026-10-31T20:00:00Z' },
      weekly: { status: 'ok', percent: 4, resetsAt: '2026-11-02T00:00:00Z' },
      monthly: { status: 'ok', percent: 34, resetsAt: '2026-11-11T01:05:18Z' }
    }
  }
  globalThis.fetch = async (url) => {
    if (String(url).includes('inference/go/v1/models')) {
      return { ok: true, status: 200, json: async () => ({ data: MOCK_MODELS }) }
    }
    if (String(url).includes('api.deepseek.com')) throw new Error('boom')
    return { ok: true, status: 200, json: async () => usageBody }
  }
  const { routes, ctx } = fakeContext('deepseek-v4.1-flash')
  mod.apply(ctx)
  await settle()
  const out = await call(routes.get('/dsh-go-quota/usage'))
  assert.equal(out.status, 200, '余额失败不能让整个路由失败')
  assert.equal(out.json.deepseek, null, '拿不到余额时为 null')
  assert.equal(out.json.limitSource, 'model')
}

// ── 15. 余额接口返回非 2xx 或结构异常：同样降级为 null ──
{
  const usageBody = {
    usage: {
      rolling: { status: 'ok', percent: 8, resetsAt: '2026-10-31T20:00:00Z' },
      weekly: { status: 'ok', percent: 4, resetsAt: '2026-11-02T00:00:00Z' },
      monthly: { status: 'ok', percent: 34, resetsAt: '2026-11-11T01:05:18Z' }
    }
  }
  globalThis.fetch = async (url) => {
    if (String(url).includes('api.deepseek.com')) {
      return { ok: false, status: 401, json: async () => ({ error: 'Invalid token' }) }
    }
    return { ok: true, status: 200, json: async () => usageBody }
  }
  const { routes, ctx } = fakeContext('deepseek-v4.1-flash')
  mod.apply(ctx)
  const out = await call(routes.get('/dsh-go-quota/usage'))
  assert.equal(out.status, 200)
  assert.equal(out.json.deepseek, null, '401 时不给余额')
}

// ── 16. 同步路径：从 models 接口拉到全量表后，非 DeepSeek 与 canonical 名都命中、来源标 synced ──
{
  const usageBody = {
    usage: {
      rolling: { status: 'ok', percent: 8, resetsAt: '2026-10-31T20:00:00Z' },
      weekly: { status: 'ok', percent: 4, resetsAt: '2026-11-02T00:00:00Z' },
      monthly: { status: 'ok', percent: 34, resetsAt: '2026-11-11T01:05:18Z' }
    }
  }
  globalThis.fetch = async (url) => {
    const text = String(url)
    if (text.includes('inference/go/v1/models')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          data: [
            {
              id: 'glm-5.3',
              canonical_id: 'zhipuai/glm-5.3',
              go: { monthly_usage: { go: 200, 'go-plus': 400, 'go-teams': 205 } }
            },
            {
              id: 'muse-ember-1.1-free',
              canonical_id: 'meta/muse-ember-1.1',
              go: { monthly_usage: null }
            }
          ]
        })
      }
    }
    return { ok: true, status: 200, json: async () => usageBody }
  }

  const first = fakeContext('glm-5.3')
  mod.apply(first.ctx)
  await settle() // 等启动时的那次同步落地
  const out = await call(first.routes.get('/dsh-go-quota/usage'))
  assert.equal(out.json.tableSource, 'synced', '同步成功后额度表来源应为 synced')
  assert.equal(out.json.limitSource, 'model', '同步表里应命中 glm-5.3')
  assert.deepEqual(out.json.limits, { rolling: 40, weekly: 100, monthly: 200 }, '固定取 go 档 200')

  const second = fakeContext('meta/muse-ember-1.1')
  mod.apply(second.ctx)
  await settle()
  const out2 = await call(second.routes.get('/dsh-go-quota/usage'))
  assert.equal(out2.json.unlimited, true, 'canonical 名应命中同步表里的不限量模型')
assert.equal(out2.json.limitSource, 'model')

  rmSync(SYNC.cachePath(), { force: true })
}

// ── 17. 并发请求共用在途请求；refresh=10 不强制；失败结果在 TTL 内复用、refresh=1 可强制重试 ──
{
  const usageBody = {
    usage: {
      rolling: { status: 'ok', percent: 8, resetsAt: '2026-10-31T20:00:00Z' },
      weekly: { status: 'ok', percent: 4, resetsAt: '2026-11-02T00:00:00Z' },
      monthly: { status: 'ok', percent: 34, resetsAt: '2026-11-11T01:05:18Z' }
    }
  }
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  let usageCalls = 0
  let mode = 'slow-ok'
  globalThis.fetch = async (url) => {
    const text = String(url)
    if (text.includes('inference/go/v1/models')) return { ok: false, status: 500, json: async () => ({}) }
    if (text.includes('api.deepseek.com')) return { ok: false, status: 401, json: async () => ({}) }
    usageCalls++
    if (mode === 'slow-ok') await sleep(30)
    if (mode === 'fail') return { ok: false, status: 403, json: async () => ({}) }
    return { ok: true, status: 200, json: async () => usageBody }
  }
  const { routes, ctx } = fakeContext('deepseek-v4.1-flash')
  mod.apply(ctx)
  const handler = routes.get('/dsh-go-quota/usage')
  const [r1, r2, r3] = await Promise.all([
    call(handler, '/dsh-go-quota/usage?refresh=1'),
    call(handler, '/dsh-go-quota/usage?refresh=1'),
    call(handler)
  ])
  assert.equal(usageCalls, 1, '并发的强制与普通请求必须共用同一个在途上游请求')
  assert.deepEqual([r1.status, r2.status, r3.status], [200, 200, 200])
  await call(handler)
  assert.equal(usageCalls, 1, 'TTL 内普通请求命中缓存，不重复打上游')
  await call(handler, '/dsh-go-quota/usage?refresh=10')
  assert.equal(usageCalls, 1, 'refresh=10 不是强制刷新，不得绕过缓存')
  mode = 'ok'
  await call(handler, '/dsh-go-quota/usage?refresh=1')
  assert.equal(usageCalls, 2, 'refresh=1 必须强制重新查询')
  mode = 'fail'
  const f1 = await call(handler, '/dsh-go-quota/usage?refresh=1')
  assert.equal(f1.status, 502)
  assert.equal(usageCalls, 3)
  const f2 = await call(handler)
  assert.equal(f2.status, 502)
  assert.equal(usageCalls, 3, '失败结果在 TTL 内应复用，上游故障时不得按标签数放大请求')
  const f3 = await call(handler, '/dsh-go-quota/usage?refresh=1')
  assert.equal(f3.status, 502)
  assert.equal(usageCalls, 4, '手动强制刷新必须能绕过失败缓存立即重试')
}

// ── 18. resetsAt 不是合法日期时归一化为空串（前端不得渲染 Invalid Date）──
{
  globalThis.fetch = async (url) => {
    const text = String(url)
    if (text.includes('inference/go/v1/models')) return { ok: false, status: 500, json: async () => ({}) }
    if (text.includes('api.deepseek.com')) return { ok: false, status: 401, json: async () => ({}) }
    return {
      ok: true,
      status: 200,
      json: async () => ({
        usage: {
          rolling: { status: 'ok', percent: 8, resetsAt: '2026-10-31T20:00:00Z' },
          weekly: { status: 'ok', percent: 4, resetsAt: 'not-a-date' },
          monthly: { status: 'ok', percent: 34, resetsAt: 'also-bad' }
        }
      })
    }
  }
  const { routes, ctx } = fakeContext('deepseek-v4.1-flash')
  mod.apply(ctx)
  const out = await call(routes.get('/dsh-go-quota/usage'))
  assert.equal(out.status, 200)
  assert.equal(out.json.usage.weekly.resetsAt, '', '非法 resetsAt 必须归一化为空串')
  assert.equal(out.json.usage.monthly.resetsAt, '')
  assert.equal(out.json.usage.rolling.resetsAt, '2026-10-31T20:00:00Z', '合法 resetsAt 原样保留')
}

// ── 19. DeepSeek 凭据发现只认 deepseek.com 本域，形似域名（notdeepseek.com）不得借用其 apiKeyEnv ──
{
  const usageBody = {
    usage: {
      rolling: { status: 'ok', percent: 8, resetsAt: '2026-10-31T20:00:00Z' },
      weekly: { status: 'ok', percent: 4, resetsAt: '2026-11-02T00:00:00Z' },
      monthly: { status: 'ok', percent: 34, resetsAt: '2026-11-11T01:05:18Z' }
    }
  }
  let deepseekCalls = 0
  globalThis.fetch = async (url) => {
    const text = String(url)
    if (text.includes('inference/go/v1/models')) return { ok: false, status: 500, json: async () => ({}) }
    if (text.includes('api.deepseek.com')) {
      deepseekCalls++
      return {
        ok: true,
        status: 200,
        json: async () => ({
          is_available: true,
          balance_infos: [{ currency: 'CNY', total_balance: '110.00', granted_balance: '10.00', topped_up_balance: '100.00' }]
        })
      }
    }
    return { ok: true, status: 200, json: async () => usageBody }
  }
  const balanceContext = (providers) => {
    const routes = new Map()
    return {
      routes,
      ctx: {
        effect: (fn) => fn(),
        get(name) {
          if (name === 'credentials') return { resolve: async () => undefined }
          if (name === 'configEditor') {
            return {
              entries: () => [
                { options: { id: 'llm-pi-ai' }, fiber: { config: { providers } } },
                {
                  options: { id: 'agent-default-model' },
                  fiber: { config: { provider: 'opencode-go', model: 'deepseek-v4.1-flash' } }
                }
              ]
            }
          }
          return undefined
        },
        webServer: { register: (options) => routes.set(options.path, options.handler) }
      }
    }
  }
  const prevDeepSeekKey = process.env.DEEPSEEK_API_KEY
  const prevTestKey = process.env.GOQ_TEST_BALANCE_KEY
  delete process.env.DEEPSEEK_API_KEY
  process.env.GOQ_TEST_BALANCE_KEY = 'test-balance-key'
  try {
    const evil = balanceContext({ p: { baseURL: 'https://notdeepseek.com/v1', apiKeyEnv: 'GOQ_TEST_BALANCE_KEY' } })
    mod.apply(evil.ctx)
    const outEvil = await call(evil.routes.get('/dsh-go-quota/usage'))
    assert.equal(deepseekCalls, 0, 'notdeepseek.com 的 apiKeyEnv 不得被用来查询 DeepSeek 余额')
    assert.equal(outEvil.json.deepseek, null)
    const real = balanceContext({ p: { baseURL: 'https://api.deepseek.com', apiKeyEnv: 'GOQ_TEST_BALANCE_KEY' } })
    mod.apply(real.ctx)
    const outReal = await call(real.routes.get('/dsh-go-quota/usage'))
    assert.equal(deepseekCalls, 1, 'api.deepseek.com 本域 provider 的 apiKeyEnv 应被发现')
    assert.equal(outReal.json.deepseek.total, 110)
  } finally {
    if (prevDeepSeekKey === undefined) delete process.env.DEEPSEEK_API_KEY
    else process.env.DEEPSEEK_API_KEY = prevDeepSeekKey
    if (prevTestKey === undefined) delete process.env.GOQ_TEST_BALANCE_KEY
    else process.env.GOQ_TEST_BALANCE_KEY = prevTestKey
  }
}

// ── 20. 付费版与免费版共存：短名 muse-ember-1.1 必须归付费条目，不许被 -free 别名抢成不限量 ──
{
  globalThis.fetch = async (url) => {
    if (String(url).includes('inference/go/v1/models')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          data: [
            { id: 'muse-ember-1.1-free', name: 'Muse Ember 1.1 Free', canonical_id: 'meta/muse-ember-1.1', go: { monthly_usage: null } },
            { id: 'muse-ember-1.1', name: 'Muse Ember 1.1', canonical_id: 'meta/muse-ember-1.1', go: { monthly_usage: { go: 60 } } }
          ]
        })
      }
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({
        usage: {
          rolling: { status: 'ok', percent: 8, resetsAt: '2026-10-31T20:00:00Z' },
          weekly: { status: 'ok', percent: 4, resetsAt: '2026-11-02T00:00:00Z' },
          monthly: { status: 'ok', percent: 34, resetsAt: '2026-11-11T01:05:18Z' }
        }
      })
    }
  }
  const { routes, ctx } = fakeContext('muse-ember-1.1')
  mod.apply(ctx)
  await settle()
  const out = await call(routes.get('/dsh-go-quota/usage'))
  assert.equal(out.json.unlimited, false, '付费版与免费版共存时短名必须归付费版，不能标不限量')
  assert.equal(out.json.limitSource, 'model')
  assert.equal(out.json.limits.monthly, 60, '按付费条目 go 档 $60 命中')
}

// ── 21. 当前表匹配不到模型时强制重拉一次官方表：启动同步失败后首次查询应自救命中 ──
{
  let modelsCalls = 0
  globalThis.fetch = async (url) => {
    const text = String(url)
    if (text.includes('inference/go/v1/models')) {
      modelsCalls++
      if (modelsCalls === 1) return { ok: false, status: 500, json: async () => ({}) }
      return { ok: true, status: 200, json: async () => ({ data: MOCK_MODELS }) }
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({
        usage: {
          rolling: { status: 'ok', percent: 8, resetsAt: '2026-10-31T20:00:00Z' },
          weekly: { status: 'ok', percent: 4, resetsAt: '2026-11-02T00:00:00Z' },
          monthly: { status: 'ok', percent: 34, resetsAt: '2026-11-11T01:05:18Z' }
        }
      })
    }
  }
  const { routes, ctx } = fakeContext('deepseek-v4.1-flash')
  mod.apply(ctx)
  await settle() // 启动同步（第一次）失败落地，额度表仍为空
  const out = await call(routes.get('/dsh-go-quota/usage'))
  assert.equal(modelsCalls, 2, '匹配不到时应强制重拉一次官方表')
  assert.equal(out.json.limitSource, 'model', '强拉成功后应命中额度表')
  assert.equal(out.json.limits.monthly, 100)
}

// ── 22. 峰谷门控：只有 DeepSeek 系列模型在高峰时段才算忙时，其他模型与模型未知恒为闲时 ──
{
  const clientSource = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  const start = clientSource.indexOf('// >>> peak-schedule')
  const end = clientSource.indexOf('// <<< peak-schedule')
  assert.ok(start >= 0 && end > start, 'client.js 应保留 peak-schedule 提取标记')
  const section = clientSource.slice(clientSource.indexOf('\n', start) + 1, end)
  const peakApi = new Function(section + '\nreturn { isPeakNow, isDeepSeekModel, isPeakForModel }')()

  // 北京周三 10:00（2026-12-23T02:00:00Z）：工作日高峰段内
  const peakMoment = new Date('2026-12-23T02:00:00Z')
  assert.equal(peakApi.isPeakNow(peakMoment), true, '该时刻本身应为高峰时段')
  assert.equal(peakApi.isPeakForModel('deepseek-v4-pro', peakMoment), true, 'DeepSeek 模型在高峰时段为忙时')
  assert.equal(peakApi.isPeakForModel('deepseek/deepseek-v4-pro', peakMoment), true, 'canonical 形式同样命中')
  assert.equal(peakApi.isPeakForModel('DeepSeek V4.1 Flash', peakMoment), true, '大小写不敏感')
  assert.equal(peakApi.isPeakForModel('glm-5.3', peakMoment), false, '非 DeepSeek 模型恒为闲时')
  assert.equal(peakApi.isPeakForModel('muse-ember-1.1', peakMoment), false, '非 DeepSeek 模型恒为闲时')
  assert.equal(peakApi.isPeakForModel(null, peakMoment), false, '模型未知时按闲时')
  assert.equal(peakApi.isPeakForModel('', peakMoment), false, '空模型名按闲时')
  assert.equal(peakApi.isDeepSeekModel(undefined), false, '非字符串模型名不算 DeepSeek 系列')

  // 北京周三 20:00（2026-12-23T12:00:00Z）：同日低谷段，DeepSeek 模型也为闲时
  const offPeakMoment = new Date('2026-12-23T12:00:00Z')
  assert.equal(peakApi.isPeakNow(offPeakMoment), false, '该时刻应为低谷时段')
  assert.equal(peakApi.isPeakForModel('deepseek-v4-pro', offPeakMoment), false, '低谷时段 DeepSeek 模型仍为闲时')

  // 北京周六 10:00（2026-12-26T02:00:00Z）：周末全天低谷
  assert.equal(peakApi.isPeakForModel('deepseek-v4-pro', new Date('2026-12-26T02:00:00Z')), false, '周末 DeepSeek 模型为闲时')
}

// 收尾：还原环境并清掉沙箱
if (PREVIOUS_DSH_HOME === undefined) delete process.env.DSH_HOME
else process.env.DSH_HOME = PREVIOUS_DSH_HOME
rmSync(SANDBOX_HOME, { recursive: true, force: true })

console.log('✅ 全部通过：两代配置读取、profile patch 兜底、models 接口全量解析（go 档/不限量/canonical 别名）、同步与缓存降级（含旧缓存迁移）、DeepSeek 余额透出与降级、峰谷门控（仅 DeepSeek 系列模型算忙时）、错误分支')
