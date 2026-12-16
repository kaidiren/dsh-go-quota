/**
 * dsh-go-quota — 官方额度表同步（数据源：Go models 接口）。
 *
 * `/zen/go/v1/usage` 只给三档百分比，没有金额。金额在 models 接口里：
 *   GET https://opencode.ai/inference/go/v1/models
 * 每项带 `go.monthly_usage = { go, go-plus, go-teams }`（美元/月），
 * `monthly_usage === null` 表示限时免费 / 不限量模型。本插件固定取 `go` 档
 * （与旧内置表口径一致，如 deepseek-v4.1-flash 的 $100），全部模型都收录，
 * 不再像旧版那样抓文档页 HTML 只解析 DeepSeek。
 * 本模块负责：抓取 → 解析 → 本地缓存，让数值能随官方调整自动更新，
 * 同时保证抓取失败时永远有可用的旧值（本地缓存；无缓存时先留空表，
 * 等下一次同步或匹配失败时的强制重拉补齐）。
 *
 * 匹配键：`id` 是主键；`canonical_id` 全名、其 `/` 后缀、显示名归一化形式
 * 一并登记为别名键，这样 DSH 配置里写 canonical 形式（如 `meta/muse-ember-1.1`）
 * 或带 provider 前缀时也能命中。别名不覆盖已有主键，避免 canonical 后缀
 * 碰撞时串档（如 gpt-6-luna 与其 decision 变体共用同一 canonical 后缀）。
 */
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

/** 额度表来源接口。公开可读，不需要 API Key。 */
export const SOURCE_URL = 'https://opencode.ai/inference/go/v1/models'

/** 同步间隔：5 分钟。models 接口无 ETag/Last-Modified 可做条件请求，
 *  只能靠缩短周期让官方调整尽快生效（响应约 52KB、无需 Key，成本很低）。 */
export const SYNC_INTERVAL_MS = 300_000

/** 单次抓取超时。 */
const FETCH_TIMEOUT_MS = 20_000

/** 与额度查询保持一致的浏览器 UA（Cloudflare 前置会拦非浏览器 UA）。 */
const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36'

/** 固定取用的订阅档位键（monthly_usage 之下三档：go / go-plus / go-teams）。 */
const TIER = 'go'

/**
 * 显示名 → 模型 id 形态（去掉括号后缀再转小写连字符），用作别名键登记。
 *   'DeepSeek V4.1 Flash (Off-Peak)'→ 'deepseek-v4.1-flash'
 */
export function normalizeModelId(name) {
  const base = String(name)
    .replace(/\([^)]*\)/g, ' ')
    .trim()
    .toLowerCase()
  if (base.length === 0) return null
  const id = base.replace(/[^a-z0-9.]+/g, '-').replace(/^-+|-+$/g, '')
  return id.length > 0 ? id : null
}

/** 一条 models 记录的别名键（小写）：canonical 全名 / 后缀、显示名归一化、去掉 -contributor/-free 后缀的 id。 */
function aliasKeys(entry, id) {
  const keys = []
  const push = (value) => {
    if (typeof value === 'string' && value.trim().length > 0) keys.push(value.trim().toLowerCase())
  }
  push(entry?.canonical_id)
  if (typeof entry?.canonical_id === 'string') push(entry.canonical_id.split('/').pop())
  push(normalizeModelId(entry?.name ?? ''))
  push(id.replace(/-(contributor|free)$/, ''))
  return keys
}

/**
 * 解析 models 接口响应，得到 `model id → 月上限（美元，go 档）` 表。
 * 只认带 `go.monthly_usage` 的记录：值为对象取其 `go` 档数字，
 * 为 null 表示不限量（进 unlimited），缺失该字段的记录整条跳过。
 * @param {unknown} payload 已解析的 JSON（也接受 JSON 字符串）
 * @returns {{ limits: Record<string, number>, unlimited: string[] } | null}
 */
export function parseLimits(payload) {
  let doc = payload
  if (typeof doc === 'string') {
    try {
      doc = JSON.parse(doc)
    } catch {
      return null
    }
  }
  const data = Array.isArray(doc) ? doc : doc?.data
  if (!Array.isArray(data)) return null

  /** @type {Array<{ entry: any, id: string, monthly: number | null }>} */
  const entries = []
  for (const entry of data) {
    if (entry === null || typeof entry !== 'object') continue
    const id = typeof entry.id === 'string' ? entry.id.trim().toLowerCase() : ''
    if (id.length === 0) continue
    const go = entry.go
    if (go === null || typeof go !== 'object' || !('monthly_usage' in go)) continue
    const monthlyUsage = go.monthly_usage
    if (monthlyUsage === null) {
      entries.push({ entry, id, monthly: null })
      continue
    }
    const amount =
      typeof monthlyUsage === 'number'
        ? monthlyUsage
        : monthlyUsage !== null && typeof monthlyUsage === 'object'
          ? Number(monthlyUsage[TIER])
          : NaN
    if (!Number.isFinite(amount) || amount < 0) continue
    entries.push({ entry, id, monthly: amount })
  }
  if (entries.length === 0) return null

  /** @type {Record<string, number>} */
  const limits = {}
  /** @type {Set<string>} */
  const unlimitedSet = new Set()
  const hasKey = (key) => Object.prototype.hasOwnProperty.call(limits, key) || unlimitedSet.has(key)

  // 第一遍：id 主键先登记，保证别名永不覆盖主键（防 canonical 后缀碰撞串档）。
  for (const { id, monthly } of entries) {
    if (monthly === null) unlimitedSet.add(id)
    else limits[id] = monthly
  }
  // 第二遍：别名键只补空位。
  for (const { entry, id, monthly } of entries) {
    for (const key of aliasKeys(entry, id)) {
      if (hasKey(key)) continue
      if (monthly === null) unlimitedSet.add(key)
      else limits[key] = monthly
    }
  }
  return { limits, unlimited: [...unlimitedSet] }
}

/** 抓取并解析 models 接口；任何失败都返回 null（调用方保持旧值）。 */
export async function fetchLimits() {
  try {
    const response = await fetch(SOURCE_URL, {
      headers: { 'user-agent': BROWSER_UA, accept: 'application/json' },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
    })
    if (!response.ok) return null
    const parsed = parseLimits(await response.json())
    if (parsed === null) return null
    return { ...parsed, syncedAt: Date.now(), source: SOURCE_URL }
  } catch {
    return null
  }
}

/** 缓存文件路径：$DSH_HOME/storages/dsh-go-quota/limits.json。 */
export function cachePath() {
  const home = process.env.DSH_HOME || (process.env.HOME ? join(process.env.HOME, '.dsh') : null)
  return home === null ? null : join(home, 'storages', 'dsh-go-quota', 'limits.json')
}

/** 读缓存；文件不存在或损坏都返回 null。数值统一清洗成数字键表。 */
export function readCache() {
  const path = cachePath()
  if (path === null) return null
  try {
    const data = JSON.parse(readFileSync(path, 'utf8'))
    if (data === null || typeof data !== 'object') return null
    if (data.limits === null || typeof data.limits !== 'object') return null
    /** @type {Record<string, number>} */
    const limits = {}
    for (const [key, value] of Object.entries(data.limits)) {
      const amount = Number(value)
      if (key.length > 0 && Number.isFinite(amount)) limits[key.toLowerCase()] = amount
    }
    return {
      syncedAt: Number.isFinite(data.syncedAt) ? data.syncedAt : 0,
      source: typeof data.source === 'string' ? data.source : SOURCE_URL,
      limits,
      unlimited: Array.isArray(data.unlimited)
        ? data.unlimited.filter((x) => typeof x === 'string').map((x) => x.toLowerCase())
        : []
    }
  } catch {
    return null
  }
}

/** 原子写缓存（临时文件 + rename）；失败静默。 */
export function writeCache(payload) {
  const path = cachePath()
  if (path === null) return false
  const tmp = `${path}.tmp`
  try {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
    renameSync(tmp, path)
    return true
  } catch {
    try {
      unlinkSync(tmp)
    } catch {
      // 清理失败无所谓
    }
    return false
  }
}
