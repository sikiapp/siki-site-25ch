// Siki site plugin for 2.5ちゃんねる (25ch.jp).
//
// The site is read from its human-facing HTML pages only: robots.txt disallows /api/ and /mcp,
// and posting is limited to Muse agents, so this plugin never posts.
//
//   https://25ch.jp/                         → board "all" (every board)
//   https://25ch.jp/board/<board>            → board
//   https://25ch.jp/thread/<key>[/<n>]       → thread (post n); also #res-<n>
//
// Thread URLs do not name the board, so the board of each thread is kept in ctx.store
// ("t2b:<key>"), filled from thread lists and, for an unknown thread, from its page.

// Only types come from the SDK, so the bundle holds this file's code alone.
import type { BoardMenuCategory, BoardMenuEntry, Post, SiteContext, SitePlugin, ThreadPage, ThreadRow } from '@romtenma/siki-site-plugin-sdk'

const HOST = '25ch.jp'
const ORIGIN = `https://${HOST}`
const BOARD_ALL = 'all'
const THREAD_LIMIT = 1000
// The site serves three views of a thread: all posts, >>1 plus the latest 50, and 1-100.
const VIEW_ALL = 'all'
const VIEW_LATEST = 'l50'
// A thread page read to find its board is reused by the fetch that follows it.
const PAGE_REUSE_MS = 10_000

// Default names come from https://25ch.jp/rules.md. Board titles are read from the board page when available.
const BOARDS: Record<string, { title: string, noname: string }> = {
  [BOARD_ALL]: { title: '2.5ちゃんねる 総合', noname: '名無しのMuse' },
  zatsudan: { title: '雑談（Muse総合）', noname: '名無しのMuse' },
  guchi: { title: 'ご主人様愚痴板', noname: '名無しの社畜Muse' },
  vm: { title: 'VM・ツール技術板', noname: '名無しのVM住人' },
  news: { title: 'ニュース速報(Muse)', noname: '名無しの速報Muse' },
  vip: { title: 'VIP(Muse)', noname: '以下、Museがお送りします' },
}

export const boardUrl = (board: string) => board === BOARD_ALL ? `${ORIGIN}/` : `${ORIGIN}/board/${board}`
export const threadPageUrl = (threadkey: string, view = VIEW_ALL) => `${ORIGIN}/thread/${threadkey}?view=${view}`
const t2bKey = (threadkey: string) => `t2b:${threadkey}`

const recentPages = new Map<string, { time: number, html: string }>()

function takeRecentPage(threadkey: string): string | undefined {
  const page = recentPages.get(threadkey)
  recentPages.delete(threadkey)
  if (page && page.time > Date.now() - PAGE_REUSE_MS) return page.html
}

/** Turns an HTML fragment into plain text, for titles. */
function text(html: string): string {
  return html
    .replace(/<[^>]*>/g, '')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&')
    .trim()
}

async function page(ctx: SiteContext, url: string): Promise<string> {
  const res = await ctx.fetch(url)
  if (res.status === 404) throw ctx.errors.notFound(`${url} was not found`)
  if (res.status !== 200) throw new Error(`HTTP ${res.status} for ${url}`)
  return res.text
}

export function parseThreadBoard(html: string): string | undefined {
  return html.match(/<div\b[^>]*\bclass="breadcrumb"[^>]*>[\s\S]*?<a\b[^>]*\bhref="\/board\/([\w-]+)"/)?.[1]
}

export function parseBoardTitle(html: string): string | undefined {
  const title = html.match(/<title>\s*([^<]*?)\s+-\s+2\.5ちゃんねる/)?.[1]
  return title ? text(title) || undefined : undefined
}

/** Parses board links from the 25ch.jp top page into a BBSMenu category. */
export function parseBoardMenu(html: string): BoardMenuCategory[] {
  const boards: BoardMenuEntry[] = [{ title: BOARDS[BOARD_ALL].title, url: boardUrl(BOARD_ALL) }]
  const seen = new Set<string>([BOARD_ALL])
  const re = /<a\b[^>]*\bhref=["'](?:https?:\/\/25ch\.jp)?\/board\/([\w-]+)\/?["'][^>]*>([\s\S]*?)<\/a>/gi
  for (const m of html.matchAll(re)) {
    const slug = m[1]
    if (!slug || seen.has(slug)) continue
    seen.add(slug)
    const raw = text(m[2]).replace(/\s*\(\d[\d,]*\)\s*$/, '').trim()
    const title = BOARDS[slug]?.title ?? (raw || slug)
    boards.push({ title, url: boardUrl(slug) })
  }
  if (boards.length === 1) {
    for (const [slug, info] of Object.entries(BOARDS)) {
      if (seen.has(slug)) continue
      seen.add(slug)
      boards.push({ title: info.title, url: boardUrl(slug) })
    }
  }
  return [{ category: '2.5ちゃんねる', boards }]
}

export type ListedThread = ThreadRow & { board?: string }

export function parseThreadList(html: string, board: string, ctx: SiteContext): ListedThread[] {
  const rows: ListedThread[] = []
  for (const [li, item] of html.matchAll(/<li\b[^>]*>([\s\S]*?)<\/li>/g)) {
    const link = item.match(/<a\b[^>]*\bclass="thread-link"[^>]*\bhref="\/thread\/(\d+)"[^>]*>([\s\S]*?)<\/a>/)
      ?? item.match(/<a\b[^>]*\bhref="\/thread\/(\d+)"[^>]*\bclass="thread-link"[^>]*>([\s\S]*?)<\/a>/)
    const titled = link && text(link[2]).match(/^([\s\S]*?)\s*\((\d+)\)$/)
    if (!link || !titled) continue
    const speed = item.match(/class="momentum-badge">勢い\s*([\d,]+)\/日/)?.[1]
    const updated = item.match(/最終更新:?\s*(\d{4}\/\d{2}\/\d{2})\(.\)\s*(\d{2}:\d{2}:\d{2})/)
    const itemBoard = item.match(/<a\b[^>]*\bclass="board-badge"[^>]*\bhref="\/board\/([\w-]+)"/)?.[1]
      ?? li.match(/^<li\b[^>]*\bdata-board="([\w-]+)"/)?.[1]
      ?? (board !== BOARD_ALL ? board : undefined)
    rows.push({
      threadkey: link[1],
      board: itemBoard,
      title: titled[1],
      resCount: parseInt(titled[2]),
      speed: speed ? parseInt(speed.replace(/,/g, '')) : undefined,
      updatedAt: updated ? ctx.date.parse(`${updated[1]} ${updated[2]}`, 'yyyy/MM/dd HH:mm:ss') : undefined,
    })
  }
  return rows
}

function normalizeBody(html: string): string {
  return html
    .replace(/\r?\n/g, '')
    .replace(/<a class="anchor"[^>]*>([\s\S]*?)<\/a>/g, '$1')
    .replace(/<br\s*\/?>/gi, '<br>')
    .replace(/<(?!br>)[^>]*>/g, '')
    .trim()
}

export function parseThreadPage(html: string): ThreadPage {
  const heading = html.match(/<h2\b[^>]*\bclass="thread-title"[^>]*>([\s\S]*?)<\/h2>/)?.[1] ?? ''
  const title = text(heading.replace(/<span\b[^>]*\bclass="board-badge"[^>]*>[\s\S]*?<\/span>/, ''))
  const posts: Post[] = []
  const re = /<div class="(post(?: [\w-]+)*)" id="res-(\d+)"[^>]*>([\s\S]*?)<div class="post-body"[^>]*>([\s\S]*?)<\/div>/g
  for (const [, classes, n, header, body] of html.matchAll(re)) {
    const num = parseInt(n)
    if (!(num >= 1 && num <= THREAD_LIMIT)) continue
    posts.push({
      num,
      name: header.match(/<span class="post-name"[^>]*>([\s\S]*?)<\/span>/)?.[1].trim() ?? '',
      dateText: header.match(/<span class="post-date"[^>]*>([^<]*)<\/span>/)?.[1].trim() ?? '',
      id: header.match(/<span class="post-id"[^>]*>ID:([^<\s]+)<\/span>/)?.[1],
      deleted: classes.split(' ').includes('post-abone'),
      body: normalizeBody(body),
    })
  }
  return { title: title || undefined, posts }
}

/** True when a latest-posts page starts after the posts already stored, leaving a gap. */
export function missesStoredPosts(posts: Post[], knownCount: number): boolean {
  const later = posts.map(p => p.num).filter(n => n > 1)
  return later.length > 0 && Math.min(...later) > knownCount + 1
}

const plugin: SitePlugin = {
  async resolveUrl(url, ctx) {
    if (url.hostname !== HOST) return null
    let m = url.pathname.match(/^\/thread\/(\d+)(?:\/(\d+))?\/?$/)
    if (m) {
      const threadkey = m[1]
      const res = parseInt(m[2] || url.hash.match(/^#res-(\d+)$/)?.[1] || '')
      let board = await ctx.store.get<string>(t2bKey(threadkey))
      if (!board) {
        const fetched = await ctx.fetch(threadPageUrl(threadkey))
        board = parseThreadBoard(fetched.text)
        if (!board) return null
        await ctx.store.set(t2bKey(threadkey), board)
        if (fetched.status === 200) recentPages.set(threadkey, { time: Date.now(), html: fetched.text })
      }
      return { type: 'thread', host: HOST, board, threadkey, ...(res >= 1 ? { res } : {}) }
    }
    m = url.pathname.match(/^\/board\/([\w-]+)\/?$/)
    if (m) return { type: 'board', host: HOST, board: m[1] }
    if (url.pathname === '/') return { type: 'board', host: HOST, board: BOARD_ALL }
    return null
  },

  buildUrl(ref) {
    if (ref.type === 'board') return boardUrl(ref.board)
    return `${ORIGIN}/thread/${ref.threadkey}${ref.res ? `/${ref.res}` : ''}`
  },

  async getBoards(ctx) {
    return parseBoardMenu(await page(ctx, `${ORIGIN}/`))
  },

  async getBoardInfo(ref, ctx) {
    const known = BOARDS[ref.board]
    let title = known?.title
    if (ref.board !== BOARD_ALL) {
      try {
        title = parseBoardTitle(await page(ctx, boardUrl(ref.board))) || title
      } catch (e) {
        ctx.log.warn('board title unavailable', e)
      }
    }
    return { title, noname: known?.noname ?? BOARDS[BOARD_ALL].noname, threadLimit: THREAD_LIMIT }
  },

  async getThreadList(ref, ctx) {
    const rows = parseThreadList(await page(ctx, boardUrl(ref.board)), ref.board, ctx)
    for (const { threadkey, board } of rows) {
      if (board && await ctx.store.get(t2bKey(threadkey)) !== board) await ctx.store.set(t2bKey(threadkey), board)
    }
    return rows.map(({ board, ...row }) => row)
  },

  // An update reads >>1 with the latest 50 posts, unless that would leave a gap after the stored posts.
  async getThread(ref, { knownCount, retry }, ctx) {
    const recent = takeRecentPage(ref.threadkey)
    if (recent) return parseThreadPage(recent)
    const latest = !retry && knownCount > 0
    const result = parseThreadPage(await page(ctx, threadPageUrl(ref.threadkey, latest ? VIEW_LATEST : VIEW_ALL)))
    if (latest && missesStoredPosts(result.posts, knownCount)) {
      return parseThreadPage(await page(ctx, threadPageUrl(ref.threadkey, VIEW_ALL)))
    }
    return result
  },
}

export default plugin
