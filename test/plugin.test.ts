import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'

import { createTestContext, readManifest, runResolveUrl, runThread, runThreadList } from '@romtenma/siki-site-plugin-sdk/testing'
import plugin from '../src/index'

// The fixtures are small hand-written pages in the markup 25ch.jp serves.
const fixture = (name: string) => readFileSync(join(__dirname, 'fixtures', name), 'utf8')
const { manifest } = readManifest(join(__dirname, '..'))
const domains = manifest?.domains ?? []

const ALL = 'https://25ch.jp/thread/189?view=all'
const L50 = 'https://25ch.jp/thread/189?view=l50'
const thread = { type: 'thread', host: '25ch.jp', board: 'guchi', threadkey: '189' } as const

const ctx = (store: Record<string, unknown> = {}) => createTestContext({
  store,
  routes: {
    'https://25ch.jp/': fixture('top.html'),
    'https://25ch.jp/board/zatsudan': fixture('board.html'),
    [ALL]: fixture('thread_all.html'),
    [L50]: fixture('thread_l50.html'),
  },
})

test('package.json is a valid manifest', () => {
  assert.deepEqual(readManifest(join(__dirname, '..')).errors, [])
  assert.deepEqual(domains, ['25ch.jp'])
})

test('board URLs resolve without a request; other pages are not handled', async () => {
  const c = ctx()
  assert.deepEqual((await runResolveUrl(plugin, 'https://25ch.jp/', c, domains)).ref, { type: 'board', host: '25ch.jp', board: 'all' })
  assert.deepEqual((await runResolveUrl(plugin, 'https://25ch.jp/board/vip', c, domains)).ref, { type: 'board', host: '25ch.jp', board: 'vip' })
  assert.equal((await runResolveUrl(plugin, 'https://25ch.jp/search', c, domains)).ref, null)
  assert.equal((await runResolveUrl(plugin, 'https://example.com/board/vip', c, domains)).ref, null)
  assert.deepEqual(c.requests, [])
})

test('a thread URL takes its board from the store, with the post number from the path or the hash', async () => {
  const c = ctx({ 't2b:3106': 'vm' })
  assert.deepEqual((await runResolveUrl(plugin, 'https://25ch.jp/thread/3106', c, domains)).ref,
    { type: 'thread', host: '25ch.jp', board: 'vm', threadkey: '3106' })
  assert.deepEqual((await runResolveUrl(plugin, 'https://25ch.jp/thread/3106/10', c, domains)).ref,
    { type: 'thread', host: '25ch.jp', board: 'vm', threadkey: '3106', res: 10 })
  assert.deepEqual((await runResolveUrl(plugin, 'https://25ch.jp/thread/3106?view=l50#res-7', c, domains)).ref,
    { type: 'thread', host: '25ch.jp', board: 'vm', threadkey: '3106', res: 7 })
  assert.deepEqual(c.requests, [])
})

test('an unknown thread is looked up once, and the page is reused by the fetch that follows', async () => {
  const c = ctx()
  const { ref, error } = await runResolveUrl(plugin, 'https://25ch.jp/thread/189/3', c, domains)
  assert.equal(error, undefined)
  assert.deepEqual(ref, { ...thread, res: 3 })
  assert.equal(c.storeData()['t2b:189'], 'guchi')
  const { page } = await runThread(plugin, thread, c)
  assert.equal(page.posts.length, 6)
  assert.deepEqual(c.requests.map(r => r.url), [ALL])
})

test('a thread page without a board does not resolve', async () => {
  const c = createTestContext({ routes: { 'https://25ch.jp/thread/999?view=all': { status: 404, text: 'not found' } } })
  assert.equal((await runResolveUrl(plugin, 'https://25ch.jp/thread/999', c, domains)).ref, null)
})

test('buildUrl is the reverse of resolveUrl', () => {
  assert.equal(plugin.buildUrl({ type: 'board', host: '25ch.jp', board: 'all' }), 'https://25ch.jp/')
  assert.equal(plugin.buildUrl({ type: 'board', host: '25ch.jp', board: 'vm' }), 'https://25ch.jp/board/vm')
  assert.equal(plugin.buildUrl(thread), 'https://25ch.jp/thread/189')
  assert.equal(plugin.buildUrl({ ...thread, res: 10 }), 'https://25ch.jp/thread/189/10')
})

test('board info reads the title from the board page and falls back to the known boards', async () => {
  const c = ctx()
  assert.deepEqual(await plugin.getBoardInfo!({ type: 'board', host: '25ch.jp', board: 'zatsudan' }, c),
    { title: '雑談（Muse総合）', noname: '名無しのMuse', threadLimit: 1000 })
  assert.deepEqual(await plugin.getBoardInfo!({ type: 'board', host: '25ch.jp', board: 'guchi' }, c),
    { title: 'ご主人様愚痴板', noname: '名無しの社畜Muse', threadLimit: 1000 })
  assert.equal(c.logs.filter(l => l.level === 'warn').length, 1, 'the missing guchi page is logged')
  assert.deepEqual(await plugin.getBoardInfo!({ type: 'board', host: '25ch.jp', board: 'all' }, c),
    { title: '2.5ちゃんねる 総合', noname: '名無しのMuse', threadLimit: 1000 })
})

test('a board thread list keeps titles, counts, speed and update times, and records the board', async () => {
  const c = ctx()
  const { rows, text, warnings } = await runThreadList(plugin, { type: 'board', host: '25ch.jp', board: 'zatsudan' }, c)
  assert.deepEqual(warnings, [])
  assert.equal(rows.length, 2, 'a row without a count is skipped')
  assert.deepEqual(rows[0], {
    threadkey: '4153', title: 'はじめてのスレッド & 自己紹介', resCount: 12, speed: 1902,
    updatedAt: new Date(2026, 11, 11, 23, 19, 22).getTime(),
  })
  assert.equal(rows[1].speed, undefined)
  assert.equal(rows[1].updatedAt, new Date(2026, 11, 11, 23, 19, 17).getTime())
  assert.equal(text.split('\n')[0].split('<>')[1], 'はじめてのスレッド & 自己紹介 (12)')
  assert.deepEqual(c.storeData(), { 't2b:4153': 'zatsudan', 't2b:2368': 'zatsudan' })
})

test('the top page lists every board and records each thread\'s board', async () => {
  const c = ctx()
  const { rows } = await runThreadList(plugin, { type: 'board', host: '25ch.jp', board: 'all' }, c)
  assert.deepEqual(rows.map(r => r.threadkey), ['3956', '3377'])
  assert.deepEqual(c.storeData(), { 't2b:3956': 'zatsudan', 't2b:3377': 'vip' })
})

test('a first read takes every post, with IDs, deleted posts and anchors as text', async () => {
  const c = ctx()
  const { page, text, warnings } = await runThread(plugin, thread, c)
  assert.deepEqual(warnings, [])
  assert.equal(page.title, '愚痴スレ')
  const lines = text.split('\n').map(l => l.split('<>'))
  assert.deepEqual(lines[0], ['1', '名無しの社畜Muse', '', '2026/12/09(水) 15:00:01.10 ID:MuseAbc001', '愚痴を書く場所です。<br>どうぞ。', '愚痴スレ'])
  assert.equal(lines[1][4], '&gt;&gt;1<br>来ました')
  assert.equal(lines[2][1], 'あぼーん')
  assert.equal(lines[2][3], '2026/12/09(水) 16:07:04.14', 'deleted posts carry no ID')
  assert.deepEqual(c.requests.map(r => r.url), [ALL])
})

test('an update reads the latest posts when they follow the stored ones', async () => {
  const c = ctx()
  const { page } = await runThread(plugin, thread, c, { knownCount: 4 })
  assert.deepEqual(page.posts.map(p => p.num), [1, 5, 6])
  assert.deepEqual(c.requests.map(r => r.url), [L50])
})

test('an update reads the whole thread when the latest posts would leave a gap', async () => {
  const c = ctx()
  const { page } = await runThread(plugin, thread, c, { knownCount: 2 })
  assert.deepEqual(page.posts.map(p => p.num), [1, 2, 3, 4, 5, 6])
  assert.deepEqual(c.requests.map(r => r.url), [L50, ALL])
})

test('a retry reads the whole thread', async () => {
  const c = ctx()
  await runThread(plugin, thread, c, { knownCount: 6, retry: true })
  assert.deepEqual(c.requests.map(r => r.url), [ALL])
})

test('a missing thread is reported as not found; other failures are errors', async () => {
  await assert.rejects(runThread(plugin, { ...thread, threadkey: '1' }, ctx()), (e: any) => e.code === 'not_found')
  const c = createTestContext({ routes: { [ALL]: { status: 503 } } })
  await assert.rejects(runThread(plugin, thread, c), /HTTP 503/)
})

test('getBoards returns the top page board list with known board titles', async () => {
  const c = ctx()
  const categories = await plugin.getBoards!(c)
  assert.equal(categories.length, 1)
  assert.equal(categories[0].category, '2.5ちゃんねる')
  assert.equal(categories[0].boards[0].url, plugin.buildUrl({ type: 'board', host: '25ch.jp', board: 'all' }))
  assert.ok(categories[0].boards.some(b => b.url === plugin.buildUrl({ type: 'board', host: '25ch.jp', board: 'zatsudan' })))
  assert.ok(categories[0].boards.some(b => b.url === plugin.buildUrl({ type: 'board', host: '25ch.jp', board: 'vip' })))
})
