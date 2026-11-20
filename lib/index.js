// dsh-search-fallback — 搜索兜底 provider
//
// 向 ctx.web 注册一个 `search-fallback` 搜索 provider，语义：
//   1) 先跑 modsearch 的引擎链（tavily → firecrawl → exa …，含冷却与多 key 轮换）；
//   2) 主链**全部失败**（CLI 非零退出 / 无 JSON / status=unavailable / 零结果）时，
//      自动退回免费无 key 的 Bing HTML 搜索；
//   3) 两条都挂才抛错，错误里同时带主链的失败原因和 Bing 的失败原因。
//
// 为什么需要这层：DSH 的 web seam 只认一个 searchProvider（见
// packages/web/web/src/index.ts 的 resolveProvider——配了 id 就只取那一个，
// 配了但不可用直接 WEB_PROVIDER_CONFIGURED_UNAVAILABLE），**没有** provider 之间的
// 自动 failover。所以「全部挂掉退 Bing」只能由 provider 内部自己做。
//
// 失败不被掩盖：退到 Bing 时，主链的失败原因写进 result.content（tool-web 会把
// content 放在模型可见的正文最前面），模型能看见「这次是 Bing 兜底、主引擎为什么挂」。

import { spawn } from 'node:child_process'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** Cordis 插件名（loader 诊断用）。 */
export const name = 'search-fallback'

/** 注册进哪个 seam。 */
export const inject = ['web']

/** provider id，profile patch 里的 web.searchProvider 要钉成这个值。 */
export const PROVIDER_ID = 'search-fallback'

const DEFAULTS = {
  // 主链预算。tool-web 的 searchTimeoutMs 是 60000（packages/bundle/base/cordis.patch.yml），
  // 两层加起来必须留在它以内，否则工具侧先超时、兜底根本来不及跑。
  primaryTimeoutMs: 35_000,
  bingTimeoutMs: 15_000,
  maxResults: 8,
  bingLocale: 'zh-CN,zh;q=0.9,en;q=0.8',
  userAgent:
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 ' +
    '(KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
}

// ── modsearch CLI 定位 ──────────────────────────────────────────────────────
// 本地插件本身不带这个依赖（它是 link 进 profile 的，没有自己的 node_modules），
// 所以按候选路径探测；MODSEARCH_DSH_CLI 环境变量优先级最高。
function resolveCliPath() {
  const fromEnv = process.env.MODSEARCH_DSH_CLI
  if (fromEnv && existsSync(fromEnv)) return fromEnv

  const dshHome = process.env.DSH_HOME || join(homedir(), '.dsh')
  const profiles = join(dshHome, 'profiles')
  const rel = join('node_modules', '@liustack', 'modsearch', 'dist', 'main.js')

  try {
    for (const entry of readdirSync(profiles, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const candidate = join(profiles, entry.name, rel)
      if (existsSync(candidate)) return candidate
    }
  } catch {
    // profiles 目录不在（headless / 精简布局）就继续走下面的候选
  }

  const local = join(dshHome, 'profiles', 'desktop', rel)
  return existsSync(local) ? local : undefined
}

// ── 子进程：跑一次 modsearch CLI ────────────────────────────────────────────
function runCli(cliPath, args, timeoutMs, signal) {
  return new Promise((resolve) => {
    let settled = false
    const finish = (value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (signal) signal.removeEventListener('abort', onAbort)
      resolve(value)
    }

    const child = spawn(process.execPath, [cliPath, ...args], {
      windowsHide: true,
      env: process.versions.electron
        ? { ...process.env, ELECTRON_RUN_AS_NODE: '1' }
        : process.env,
    })

    let stdout = ''
    let stderr = ''
    child.stdout?.on('data', (chunk) => { stdout += chunk })
    child.stderr?.on('data', (chunk) => { stderr += chunk })

    const timer = setTimeout(() => {
      try { child.kill('SIGKILL') } catch { /* 已退出 */ }
      finish({ ok: false, reason: `modsearch 主链超时（${timeoutMs}ms）` })
    }, timeoutMs)

    const onAbort = () => {
      try { child.kill('SIGKILL') } catch { /* 已退出 */ }
      finish({ ok: false, aborted: true, reason: '调用方取消' })
    }
    if (signal) {
      if (signal.aborted) onAbort()
      else signal.addEventListener('abort', onAbort, { once: true })
    }

    child.on('error', (error) => {
      finish({ ok: false, reason: `无法启动 modsearch：${error?.message ?? error}` })
    })

    child.on('close', (code) => {
      if (code !== 0) {
        // CLI 的失败原因全在 stderr；取第一行（后面的提示是「怎么开启引擎」的长文案）
        const first = stderr.trim().split('\n').find((line) => line.trim() !== '') ?? ''
        finish({
          ok: false,
          reason: `modsearch 退出码 ${code}${first ? `：${first.slice(0, 300)}` : ''}`,
        })
        return
      }
      let parsed
      try {
        parsed = JSON.parse(stdout)
      } catch {
        finish({ ok: false, reason: `modsearch 输出不是 JSON：${stdout.trim().slice(0, 200)}` })
        return
      }
      const entry = Array.isArray(parsed?.results) ? parsed.results[0] : undefined
      if (!entry || typeof entry.summary !== 'string') {
        finish({ ok: false, reason: 'modsearch 返回的信封里没有可用的 source entry' })
        return
      }
      if (entry.status === 'unavailable') {
        const attempts = (Array.isArray(entry.attempts) ? entry.attempts : [])
          .map((attempt) => `${attempt.engine}: ${attempt.error ?? 'skipped'}`)
          .join('; ')
        finish({ ok: false, reason: `modsearch 所有引擎均不可用${attempts ? `（${attempts}）` : ''}` })
        return
      }
      finish({ ok: true, entry })
    })
  })
}

/** CLI 的结果条目 → seam 的 sources。 */
function toSources(items) {
  if (!Array.isArray(items)) return []
  return items
    .filter((item) => item && typeof item.url === 'string' && item.url !== '')
    .map((item) => ({
      url: item.url,
      ...(typeof item.title === 'string' && item.title !== '' ? { title: item.title } : {}),
      ...(typeof item.snippet === 'string' && item.snippet !== ''
        ? { snippet: item.snippet }
        : {}),
      ...(typeof item.published_at === 'string' && item.published_at !== ''
        ? { publishedAt: item.published_at }
        : {}),
    }))
}

// ── Bing：免费、无 key 的终极兜底 ───────────────────────────────────────────
const NAMED_ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'", apos: "'", nbsp: ' ',
}

function unescapeHtml(text) {
  return String(text ?? '').replace(/&(#x?[0-9a-f]+|amp|lt|gt|quot|#39|apos|nbsp);/gi, (match, token) => {
    if (token[0] === '#') {
      try {
        return String.fromCodePoint(
          token[1] === 'x' || token[1] === 'X'
            ? parseInt(token.slice(2), 16)
            : parseInt(token.slice(1), 10),
        )
      } catch {
        return match
      }
    }
    return NAMED_ENTITIES[token.toLowerCase()] ?? match
  })
}

/** Bing 的结果链接常包在 /url?...&u=<base64 真实地址> 里。 */
function decodeResultUrl(href) {
  const raw = unescapeHtml(href)
  const match = raw.match(/[?&]u=([A-Za-z0-9+/=\-_]+?)(?=&[a-z]|$)/)
  if (!match) return raw
  const value = match[1]
  for (let start = 0; start <= 3; start += 1) {
    const candidate = value.slice(start)
    const padded = candidate + '='.repeat((4 - (candidate.length % 4)) % 4)
    let decoded
    try {
      decoded = Buffer.from(padded, 'base64').toString('utf8')
    } catch {
      continue
    }
    if (decoded.startsWith('http://') || decoded.startsWith('https://')) return decoded
  }
  return raw
}

function stripTags(text) {
  return text.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim()
}

export function parseBingHtml(html, count) {
  const blocks = html.match(/<li class="b_algo".*?<\/li>/gs) || []
  const sources = []
  for (const block of blocks) {
    const heading = block.match(/<h2[^>]*>(.*?)<\/h2>/s)
    if (!heading) continue
    const anchor = heading[1].match(/href="([^"]+)"/)
    if (!anchor) continue
    const url = decodeResultUrl(anchor[1])
    // 先剥真实标签、再反转义，避免 &lt; 这类转义内容被当成标签删掉
    const title = unescapeHtml(stripTags(heading[1].replace(/<a[^>]*>/g, '')))
    if (!title || !/^https?:\/\//.test(url)) continue
    const paragraph = block.match(/<p[^>]*>(.*?)<\/p>/s)
    const snippet = paragraph ? unescapeHtml(stripTags(paragraph[1])) : ''
    sources.push({ url, title, ...(snippet ? { snippet } : {}) })
  }
  return sources.slice(0, count)
}

async function searchBing(query, count, config, signal) {
  const controller = new AbortController()
  const onAbort = () => controller.abort()
  const timer = setTimeout(() => controller.abort(), config.bingTimeoutMs)
  if (signal) {
    if (signal.aborted) onAbort()
    else signal.addEventListener('abort', onAbort, { once: true })
  }
  try {
    const url =
      `https://www.bing.com/search?q=${encodeURIComponent(query)}&count=${count}`
    const response = await fetch(url, {
      headers: {
        'user-agent': config.userAgent,
        'accept-language': config.bingLocale,
      },
      redirect: 'follow',
      signal: controller.signal,
    })
    if (!response.ok) {
      return { ok: false, reason: `Bing 返回 HTTP ${response.status}` }
    }
    const html = await response.text()
    const sources = parseBingHtml(html, count)
    if (sources.length === 0) {
      return { ok: false, reason: 'Bing 返回了页面但解析不出结果（可能命中了验证页）' }
    }
    return { ok: true, sources, finalUrl: response.url }
  } catch (error) {
    const aborted = error?.name === 'AbortError'
    return {
      ok: false,
      aborted,
      reason: aborted ? `Bing 超时（${config.bingTimeoutMs}ms）` : `Bing 请求失败：${error?.message ?? error}`,
    }
  } finally {
    clearTimeout(timer)
    if (signal) signal.removeEventListener('abort', onAbort)
  }
}

// ── provider ────────────────────────────────────────────────────────────────
function resolveConfig(config = {}) {
  const merged = { ...DEFAULTS, ...(config || {}) }
  const env = typeof process !== 'undefined' ? process.env : undefined
  if (env) {
    const num = (value) => {
      const parsed = Number(value)
      return Number.isFinite(parsed) ? parsed : undefined
    }
    const primary = num(env.SEARCH_FALLBACK_PRIMARY_TIMEOUT_MS)
    if (primary && primary > 0) merged.primaryTimeoutMs = primary
    const bing = num(env.SEARCH_FALLBACK_BING_TIMEOUT_MS)
    if (bing && bing > 0) merged.bingTimeoutMs = bing
  }
  return merged
}

function makeProvider(config, log) {
  return {
    id: PROVIDER_ID,
    // 便宜的本地检查：Bing 这条兜底不需要任何凭据，所以恒可用。
    // 真正的「能不能搜」交给执行期分晓，失败信息比一个静默的 false 更有用。
    available() {
      return true
    },
    async search(request, signal) {
      const count = Math.max(
        1,
        Math.min(10, Number(request.maxResults) || config.maxResults),
      )
      const query = String(request.query ?? '')

      // ① 主链：modsearch 的引擎链
      const cliPath = resolveCliPath()
      if (!cliPath) {
        log('[search-fallback] 找不到 modsearch CLI，直接走 Bing 兜底')
      } else {
        const primary = await runCli(
          cliPath,
          [
            '-q', query,
            '--source', 'web',
            '--timeout', String(Math.max(5_000, config.primaryTimeoutMs - 5_000)),
            '--max-results', String(count),
          ],
          config.primaryTimeoutMs,
          signal,
        )

        if (primary.aborted) {
          const error = new Error('搜索已取消')
          error.code = 'WEB_ABORTED'
          throw error
        }

        if (primary.ok) {
          const sources = toSources(primary.entry.items)
          if (sources.length > 0) {
            return {
              sources,
              truncated: false,
              ...(typeof primary.entry.summary === 'string' && primary.entry.summary !== ''
                ? { content: primary.entry.summary }
                : {}),
            }
          }
          log('[search-fallback] 主链返回零结果，转 Bing 兜底')
        } else {
          log(`[search-fallback] 主链失败，转 Bing 兜底：${primary.reason}`)
        }

        const bing = await searchBing(query, count, config, signal)

        if (bing.aborted) {
          const error = new Error('搜索已取消')
          error.code = 'WEB_ABORTED'
          throw error
        }

        if (bing.ok) {
          return {
            sources: bing.sources,
            truncated: false,
            // 主链为什么挂要写进模型可见的正文：否则 Bing 一返回 200，
            // 「主引擎全线故障」就变成一个看不见的静默降级。
            content:
              `[fallback] 主搜索链不可用，以下结果来自必应免费网页搜索（无 AI 综述、无引用摘要）。\n` +
              `主链失败原因：${primary.reason}`,
          }
        }

        throw new Error(
          `所有搜索通道均失败。主链：${primary.reason}；Bing 兜底：${bing.reason}`,
        )
      }

      // ② 没有 CLI：跳过主链，只剩 Bing
      const bing = await searchBing(query, count, config, signal)
      if (bing.aborted) {
        const error = new Error('搜索已取消')
        error.code = 'WEB_ABORTED'
        throw error
      }
      if (bing.ok) {
        return {
          sources: bing.sources,
          truncated: false,
          content:
            '[fallback] modsearch CLI 未找到，以下结果来自必应免费网页搜索（无 AI 综述、无引用摘要）。',
        }
      }
      throw new Error(`所有搜索通道均失败。modsearch CLI 未找到；Bing 兜底：${bing.reason}`)
    },
  }
}

/** 注册 provider；同时把 seam 的选择钉到它，除非用户显式选过别的。 */
export function apply(ctx, config) {
  const web = ctx.get('web')
  if (!web) {
    console.log('[search-fallback] web seam 不在，跳过注册')
    return
  }
  if (typeof web.registerSearchProvider !== 'function') {
    console.error('[search-fallback] web seam 没有 registerSearchProvider，跳过注册')
    return
  }

  const cfg = resolveConfig(config)
  const log = (message) => console.log(message)
  const dispose = web.registerSearchProvider(makeProvider(cfg, log))
  log(`[search-fallback] 已注册 provider ${PROVIDER_ID}（主链 ${cfg.primaryTimeoutMs}ms + Bing ${cfg.bingTimeoutMs}ms）`)
  return () => dispose()
}

export default { name, inject, apply }
