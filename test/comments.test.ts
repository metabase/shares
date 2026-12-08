import { env } from 'cloudflare:workers'
import { describe, expect, it } from 'vitest'
import { COMMENT_LIMITS } from '../src/api-types'
import type { Comment, CommentThread, ServiceTokenCreated } from '../src/api-types'
import { D1R2Store, sha256Hex } from '../src/store/d1r2'
import { StoreError } from '../src/store'
import { ADMIN, api, publish, slug, userToken } from './helpers'

const store = new D1R2Store(env)
const ANN = 'ann@metabase.com'
const BOB = 'bob@metabase.com'

const send = (method: string, path: string, body: unknown, token?: string) =>
  api(method, path, { token, body: body === undefined ? undefined : JSON.stringify(body) })
const post = (path: string, body: unknown, token?: string) => send('POST', path, body, token)
const threads = async (path: string, token?: string) => (await api('GET', path, { token })).json<CommentThread[]>()

// a share of `owner` with two files
async function share(owner: string, name = 'c') {
  const top = slug(name)
  expect((await publish(top, { 'index.md': '# one\n\nsome text', 'notes.md': 'notes' }, await userToken(owner))).status).toBe(200)
  return top
}

const refused = async (p: Promise<unknown>) => {
  const e = await p.then(() => null, (e: unknown) => e)
  expect(e).toBeInstanceOf(StoreError)
  return (e as StoreError).status
}

describe('comment store', () => {
  it('adds threads on a share, a file and a text anchor, and lists them by path', async () => {
    const top = await share(ANN)
    const whole = await store.addComment(top, { body: 'on the share' }, BOB)
    const anchor = { exact: 'some text', prefix: 'one\n\n', suffix: '', start: 7, heading: 'one' }
    const onFile = await store.addComment(top, { body: 'on the text', path: 'index.md', anchor }, BOB)
    await store.addComment(top, { body: 'other file', path: 'notes.md' }, ANN)

    expect(whole).toMatchObject({ share: top, path: '', version: 1, parent: null, author: BOB, anchor: null, deleted: false })
    expect(onFile).toMatchObject({ path: 'index.md', anchor })
    expect((await store.comments(top)).map((t) => t.body)).toEqual(['on the share', 'on the text', 'other file'])
    expect((await store.comments(top, { path: 'index.md' })).map((t) => t.id)).toEqual([onFile.id])
    expect((await store.comments(top, { path: '' })).map((t) => t.id)).toEqual([whole.id])
    expect(await store.comment(top, onFile.id)).toEqual(onFile)
    expect(await store.comment(await share(ANN), onFile.id)).toBeNull()
  })

  it('pins a thread to the version it was written on', async () => {
    const top = await share(ANN)
    expect((await publish(top, { 'index.md': '# two' }, await userToken(ANN))).status).toBe(200)
    expect((await store.addComment(top, { body: 'live' }, BOB)).version).toBe(2)
    expect((await store.addComment(top, { body: 'old file', path: 'notes.md', version: 1 }, BOB)).version).toBe(1)
    expect(await refused(store.addComment(top, { body: 'gone', path: 'notes.md' }, BOB))).toBe(400)
    expect(await refused(store.addComment(top, { body: 'no version', version: 3 }, BOB))).toBe(400)
    expect(await refused(store.addComment(slug('none'), { body: 'no share' }, BOB))).toBe(404)
  })

  it('replies to a thread root only, with the path of the root', async () => {
    const top = await share(ANN)
    const root = await store.addComment(top, { body: 'root', path: 'index.md', anchor: { exact: 'one' } }, BOB)
    const reply = await store.addComment(top, { body: 'reply', parent: root.id }, ANN)
    expect(reply).toMatchObject({ parent: root.id, path: 'index.md', anchor: null, author: ANN })
    const [t] = await store.comments(top, { path: 'index.md' })
    expect(t.replies.map((r) => r.id)).toEqual([reply.id])

    expect(await refused(store.addComment(top, { body: 'nested', parent: reply.id }, BOB))).toBe(400)
    expect(await refused(store.addComment(top, { body: 'x', parent: root.id, path: 'index.md' }, BOB))).toBe(400)
    expect(await refused(store.addComment(top, { body: 'x', parent: 'c0' }, BOB))).toBe(404)
    expect(await refused(store.addComment(await share(ANN), { body: 'x', parent: root.id }, BOB))).toBe(404)
  })

  it('edits, resolves and reopens', async () => {
    const top = await share(ANN)
    const root = await store.addComment(top, { body: 'frist' }, BOB)
    const reply = await store.addComment(top, { body: 'reply', parent: root.id }, ANN)
    const edited = await store.editComment(top, root.id, 'first')
    expect(edited.body).toBe('first')
    expect(edited.editedAt).not.toBeNull()

    const resolved = await store.resolveComment(top, root.id, ANN)
    expect(resolved).toMatchObject({ resolvedBy: ANN })
    expect(resolved.resolvedAt).not.toBeNull()
    expect(await store.resolveComment(top, root.id, BOB)).toMatchObject({ resolvedBy: ANN, resolvedAt: resolved.resolvedAt })
    expect(await store.comments(top, { open: true })).toEqual([])
    expect((await store.comments(top)).length).toBe(1)
    expect(await store.resolveComment(top, root.id, null)).toMatchObject({ resolvedAt: null, resolvedBy: null })
    expect((await store.comments(top, { open: true })).length).toBe(1)

    expect(await refused(store.resolveComment(top, reply.id, ANN))).toBe(400)
    expect(await refused(store.resolveComment(top, 'c0', ANN))).toBe(404)
    expect(await refused(store.editComment(top, 'c0', 'x'))).toBe(404)
  })

  it('deletes the text of a comment and keeps a root that has replies', async () => {
    const top = await share(ANN)
    const root = await store.addComment(top, { body: 'root', path: 'index.md', anchor: { exact: 'one' } }, BOB)
    const reply = await store.addComment(top, { body: 'reply', parent: root.id }, ANN)
    const alone = await store.addComment(top, { body: 'alone' }, BOB)

    await store.deleteComment(top, alone.id, BOB)
    await store.deleteComment(top, root.id, BOB)
    const [t, ...rest] = await store.comments(top)
    expect(rest).toEqual([])
    expect(t).toMatchObject({ id: root.id, deleted: true, body: '', anchor: null })
    expect(t.replies.map((r) => r.body)).toEqual(['reply'])
    expect(await refused(store.deleteComment(top, root.id, BOB))).toBe(404)
    expect(await refused(store.editComment(top, root.id, 'again'))).toBe(404)
    expect(await refused(store.addComment(top, { body: 'late', parent: root.id }, ANN))).toBe(404)
    expect(await refused(store.resolveComment(top, alone.id, ANN))).toBe(404)
    expect(await store.resolveComment(top, root.id, ANN)).toMatchObject({ deleted: true, resolvedBy: ANN })
    expect(await store.resolveComment(top, root.id, null)).toMatchObject({ deleted: true, resolvedAt: null })

    await store.deleteComment(top, reply.id, ANN)
    expect(await store.comments(top)).toEqual([])
    expect(await refused(store.resolveComment(top, root.id, ANN))).toBe(404)
    expect(await refused(store.resolveComment(top, reply.id, ANN))).toBe(404)
  })

  it('counts the open threads of each slug', async () => {
    const [a, b, c] = [await share(ANN), await share(ANN), await share(ANN)]
    const a1 = await store.addComment(a, { body: 'open' }, BOB)
    await store.addComment(a, { body: 'reply', parent: a1.id }, ANN)
    const a2 = await store.addComment(a, { body: 'resolved' }, BOB)
    await store.resolveComment(a, a2.id, ANN)
    const a3 = await store.addComment(a, { body: 'deleted' }, BOB)
    await store.deleteComment(a, a3.id, BOB)
    await store.addComment(a, { body: 'open too', path: 'index.md' }, BOB)
    await store.addComment(b, { body: 'open' }, BOB)

    expect(await store.openThreads([a, b, c])).toEqual(new Map([[a, 2], [b, 1]]))
    expect(await store.openThreads([])).toEqual(new Map())
  })

  it('refuses values over the limits', async () => {
    const top = await share(ANN)
    const bad = (c: object) => refused(store.addComment(top, c as never, BOB))
    expect(await bad({ body: '' })).toBe(400)
    expect(await bad({ body: '  \n' })).toBe(400)
    expect(await bad({ body: 5 })).toBe(400)
    expect(await bad({ body: 'x'.repeat(COMMENT_LIMITS.body + 1) })).toBe(400)
    expect(await bad({ body: 'x', path: '../index.md' })).toBe(400)
    expect(await bad({ body: 'x', path: 'index.md', anchor: {} })).toBe(400)
    expect(await bad({ body: 'x', path: 'index.md', anchor: { exact: 'x'.repeat(COMMENT_LIMITS.exact + 1) } })).toBe(400)
    expect(await bad({ body: 'x', path: 'index.md', anchor: { exact: 'x', prefix: 'x'.repeat(COMMENT_LIMITS.context + 1) } })).toBe(400)
    expect(await bad({ body: 'x', path: 'index.md', anchor: { exact: 'x', start: -1 } })).toBe(400)
    expect(await bad({ body: 'x', anchor: { exact: 'x' } })).toBe(400)
    const ok = await store.addComment(top, { body: 'x', path: 'index.md', anchor: { exact: 'x', other: 1 } as never }, BOB)
    expect(ok.anchor).toEqual({ exact: 'x' })
    expect(await refused(store.editComment(top, ok.id, 'x'.repeat(COMMENT_LIMITS.body + 1)))).toBe(400)
  })

  it('refuses a comment when the share has the most it can hold', async () => {
    const top = await share(ANN)
    const root = await store.addComment(top, { body: 'first' }, BOB)
    await env.DB.prepare(`INSERT INTO comments (id, share, version, author, body, created_at)
      WITH RECURSIVE n(i) AS (SELECT 2 UNION ALL SELECT i + 1 FROM n WHERE i < ?2)
      SELECT 'fill-' || ?1 || '-' || i, ?1, 1, ?3, 'x', 1 FROM n`).bind(top, COMMENT_LIMITS.perShare, BOB).run()
    expect(await refused(store.addComment(top, { body: 'one more' }, BOB))).toBe(400)
    expect(await refused(store.addComment(top, { body: 'one more', parent: root.id }, BOB))).toBe(400)
  })

  it('moves the threads with a rename and removes them with the share', async () => {
    const top = await share(ANN)
    const root = await store.addComment(top, { body: 'root', path: 'index.md' }, BOB)
    await store.addComment(top, { body: 'reply', parent: root.id }, ANN)
    const to = `${top}-renamed`
    await store.rename(top, to, ANN)
    expect(await store.comments(top)).toEqual([])
    const [t] = await store.comments(to)
    expect(t).toMatchObject({ id: root.id, share: to, body: 'root' })
    expect(t.replies.map((r) => r.share)).toEqual([to])
    expect(await store.openThreads([top, to])).toEqual(new Map([[to, 1]]))

    await store.deleteShare(to, ANN)
    const left = await env.DB.prepare('SELECT count(*) AS n FROM comments WHERE share IN (?, ?)').bind(top, to).first<{ n: number }>()
    expect(left?.n).toBe(0)
  })
})

describe('comments API', () => {
  it('lets the owner and another reader post, reply, resolve and reopen', async () => {
    const top = await share(ANN)
    const [ann, bob] = [await userToken(ANN), await userToken(BOB)]
    const base = `/_api/shares/${top}/comments`

    const r = await post(base, { body: 'a question', path: 'index.md', anchor: { exact: 'some text' } }, bob)
    expect(r.status).toBe(200)
    const root = await r.json<Comment>()
    expect(root).toMatchObject({ author: BOB, path: 'index.md', version: 1 })
    const reply = await (await post(base, { body: 'an answer', parent: root.id }, ann)).json<Comment>()
    expect(reply).toMatchObject({ author: ANN, parent: root.id })

    const resolved = await (await post(`${base}/${root.id}`, { resolved: true }, ann)).json<Comment>()
    expect(resolved.resolvedBy).toBe(ANN)
    expect(await threads(`${base}?open=1`, bob)).toEqual([])
    expect((await (await post(`${base}/${root.id}`, { resolved: false }, bob)).json<Comment>()).resolvedAt).toBeNull()

    const list = await threads(`${base}?path=index.md&open=1`, ann)
    expect(list.map((t) => [t.id, t.replies.map((x) => x.id)])).toEqual([[root.id, [reply.id]]])
    expect(await threads(`${base}?path=`, ann)).toEqual([])
  })

  it('lets only the author edit, and the author, the share owner and admin delete', async () => {
    const top = await share(ANN)
    const [ann, bob, cat] = [await userToken(ANN), await userToken(BOB), await userToken('cat@metabase.com')]
    const base = `/_api/shares/${top}/comments`
    const make = async (token: string) => (await (await post(base, { body: 'text' }, token)).json<Comment>()).id
    const [byBob, byBob2, byBob3, byAnn] = [await make(bob), await make(bob), await make(bob), await make(ann)]

    expect((await post(`${base}/${byBob}`, { body: 'not mine' }, ann)).status).toBe(403)
    expect((await post(`${base}/${byBob}`, { body: 'not mine' })).status).toBe(403)
    const edited = await post(`${base}/${byBob}`, { body: 'mine', resolved: true }, bob)
    expect(await edited.json()).toMatchObject({ body: 'mine', resolvedBy: BOB })

    expect((await send('DELETE', `${base}/${byBob}`, undefined, cat)).status).toBe(403)
    expect((await send('DELETE', `${base}/${byAnn}`, undefined, bob)).status).toBe(403)
    expect(await (await send('DELETE', `${base}/${byBob}`, undefined, bob)).json()).toEqual({ deleted: byBob })
    expect((await send('DELETE', `${base}/${byBob2}`, undefined, ann)).status).toBe(200)
    expect((await send('DELETE', `${base}/${byBob3}`, undefined)).status).toBe(200)
    expect((await send('DELETE', `${base}/${byBob3}`, undefined)).status).toBe(404)
    expect((await threads(base, cat)).map((t) => t.id)).toEqual([byAnn])

    const { results } = await env.DB.prepare(`SELECT actor, detail FROM audit WHERE share = ? AND action = 'comment.delete' ORDER BY id`)
      .bind(top).all<{ actor: string; detail: string }>()
    expect(results.map((a) => [a.actor, JSON.parse(a.detail)])).toEqual([
      [BOB, { id: byBob, author: BOB }], [ANN, { id: byBob2, author: BOB }], [ADMIN, { id: byBob3, author: BOB }],
    ])
  })

  it('resolves and reopens a deleted thread that has a reply, and answers not found for its edit and delete', async () => {
    const top = await share(ANN)
    const [ann, bob] = [await userToken(ANN), await userToken(BOB)]
    const base = `/_api/shares/${top}/comments`
    const make = async (body: object, token: string) => (await (await post(base, body, token)).json<Comment>()).id
    const root = await make({ body: 'root' }, bob)
    const reply = await make({ body: 'reply', parent: root }, ann)
    const alone = await make({ body: 'alone' }, bob)
    expect((await send('DELETE', `${base}/${root}`, undefined, bob)).status).toBe(200)
    expect((await send('DELETE', `${base}/${alone}`, undefined, bob)).status).toBe(200)

    const resolved = await post(`${base}/${root}`, { resolved: true }, ann)
    expect(resolved.status).toBe(200)
    expect(await resolved.json()).toMatchObject({ id: root, deleted: true, body: '', resolvedBy: ANN })
    expect(await threads(`${base}?open=1`, ann)).toEqual([])
    const reopened = await post(`${base}/${root}`, { resolved: false }, bob)
    expect(await reopened.json()).toMatchObject({ id: root, deleted: true, resolvedAt: null, resolvedBy: null })
    expect((await threads(`${base}?open=1`, ann)).map((t) => t.id)).toEqual([root])

    expect((await post(`${base}/${root}`, { body: 'again' }, bob)).status).toBe(404)
    expect((await post(`${base}/${root}`, { body: 'again', resolved: true }, bob)).status).toBe(404)
    expect((await store.comment(top, root))?.resolvedAt).toBeNull()
    expect((await send('DELETE', `${base}/${root}`, undefined, bob)).status).toBe(404)
    expect((await post(`${base}/${alone}`, { resolved: true }, bob)).status).toBe(404)

    // the last live reply goes: the thread leaves the list
    expect((await send('DELETE', `${base}/${reply}`, undefined, ann)).status).toBe(200)
    expect((await post(`${base}/${reply}`, { resolved: true }, ann)).status).toBe(404)
    expect((await post(`${base}/${root}`, { resolved: true }, ann)).status).toBe(404)
  })

  it('answers not found for the comments of a private share of another owner, also to admin', async () => {
    const top = await share(ANN)
    const [ann, bob] = [await userToken(ANN), await userToken(BOB)]
    const base = `/_api/shares/${top}/comments`
    const id = (await (await post(base, { body: 'before' }, bob)).json<Comment>()).id
    expect((await post(`/_api/shares/${top}`, { visibility: 'private' }, ann)).status).toBe(200)

    for (const token of [bob, undefined]) {
      expect((await api('GET', base, { token })).status).toBe(404)
      expect((await post(base, { body: 'x' }, token)).status).toBe(404)
      expect((await post(`${base}/${id}`, { body: 'x' }, token)).status).toBe(404)
      expect((await send('DELETE', `${base}/${id}`, undefined, token)).status).toBe(404)
    }
    expect((await threads(base, ann)).map((t) => t.id)).toEqual([id])
    expect((await post(base, { body: 'mine' }, ann)).status).toBe(200)
  })

  it('answers with an error for a bad request', async () => {
    const top = await share(ANN)
    const bob = await userToken(BOB)
    const base = `/_api/shares/${top}/comments`
    const id = (await (await post(base, { body: 'x' }, bob)).json<Comment>()).id
    expect((await post(base, { body: '' }, bob)).status).toBe(400)
    expect((await api('POST', base, { token: bob, body: 'not json' })).status).toBe(400)
    expect((await post(base, { body: 'x', path: 'missing.md' }, bob)).status).toBe(400)
    expect((await post(`${base}/${id}`, {}, bob)).status).toBe(400)
    expect((await post(`${base}/${id}`, { resolved: 'yes' }, bob)).status).toBe(400)
    expect((await post(`${base}/c0`, { resolved: true }, bob)).status).toBe(404)
    expect((await api('GET', `${base}/${id}`, { token: bob })).status).toBe(405)
    expect((await send('PUT', base, { body: 'x' }, bob)).status).toBe(405)
    expect((await api('GET', `${base}/${id}/more`, { token: bob })).status).toBe(404)
    expect((await api('GET', `/_api/shares/${slug('none')}/comments`, { token: bob })).status).toBe(404)
  })
})

describe('comments API with a service token', () => {
  const sha = (s: string) => sha256Hex(new TextEncoder().encode(s).buffer as ArrayBuffer)
  const serviceToken = async (body: object) => (await (await post('/_api/tokens', body)).json<ServiceTokenCreated>()).token

  // a share in `collection`, published with `token`
  async function inCollection(collection: string, token: string) {
    const top = slug('svc')
    const h = await sha('# run')
    expect((await api('PUT', `/_blobs/${h}`, { token, body: '# run' })).status).toBe(200)
    expect((await post(`/_publish/${top}`, { files: [{ path: 'index.md', sha256: h }], collection }, token)).status).toBe(200)
    return top
  }

  it('reads with read scope, and writes as agent:<name> with write scope', async () => {
    const col = `cmt/${slug('col')}`
    const writer = await serviceToken({ name: 'cmt-writer', scopes: ['write:cmt/*'] })
    const reader = await serviceToken({ name: 'cmt-reader', scopes: ['read:cmt/*'] })
    const other = await serviceToken({ name: 'cmt-other', scopes: ['write:elsewhere/*'] })
    const bob = await userToken(BOB)
    const top = await inCollection(col, writer)
    const base = `/_api/shares/${top}/comments`

    const byBob = (await (await post(base, { body: 'from a person' }, bob)).json<Comment>()).id
    const r = await post(base, { body: 'from an agent', parent: byBob }, writer)
    expect(r.status).toBe(200)
    const mine = await r.json<Comment>()
    expect(mine.author).toBe('agent:cmt-writer')
    expect((await post(`${base}/${mine.id}`, { body: 'edited' }, writer)).status).toBe(200)
    expect(await (await post(`${base}/${byBob}`, { resolved: true }, writer)).json()).toMatchObject({ resolvedBy: 'agent:cmt-writer' })
    expect((await post(`${base}/${byBob}`, { body: 'not mine' }, writer)).status).toBe(403)

    expect((await threads(base, reader)).map((t) => [t.id, t.replies.map((x) => x.body)])).toEqual([[byBob, ['edited']]])
    expect((await post(base, { body: 'x' }, reader)).status).toBe(403)
    expect((await post(`${base}/${byBob}`, { resolved: false }, reader)).status).toBe(403)
    expect((await send('DELETE', `${base}/${byBob}`, undefined, reader)).status).toBe(403)
    expect((await api('GET', base, { token: other })).status).toBe(403)
    expect((await post(base, { body: 'x' }, other)).status).toBe(403)

    // the token owns this share: it deletes the comment of a person too
    expect((await send('DELETE', `${base}/${mine.id}`, undefined, writer)).status).toBe(200)
    expect((await send('DELETE', `${base}/${byBob}`, undefined, writer)).status).toBe(200)
    expect(await threads(base, reader)).toEqual([])
  })

  it('resolves and reopens a deleted thread that has a reply', async () => {
    const col = `cmt/${slug('col')}`
    const writer = await serviceToken({ name: 'cmt-closer', scopes: ['write:cmt/*'] })
    const reader = await serviceToken({ name: 'cmt-looker', scopes: ['read:cmt/*'] })
    const bob = await userToken(BOB)
    const top = await inCollection(col, writer)
    const base = `/_api/shares/${top}/comments`
    const root = (await (await post(base, { body: 'from an agent' }, writer)).json<Comment>()).id
    const alone = (await (await post(base, { body: 'alone' }, writer)).json<Comment>()).id
    expect((await post(base, { body: 'from a person', parent: root }, bob)).status).toBe(200)
    expect((await send('DELETE', `${base}/${root}`, undefined, writer)).status).toBe(200)
    expect((await send('DELETE', `${base}/${alone}`, undefined, writer)).status).toBe(200)

    expect(await (await post(`${base}/${root}`, { resolved: true }, writer)).json())
      .toMatchObject({ id: root, deleted: true, resolvedBy: 'agent:cmt-closer' })
    expect(await (await post(`${base}/${root}`, { resolved: false }, writer)).json()).toMatchObject({ deleted: true, resolvedAt: null })
    expect((await post(`${base}/${root}`, { resolved: true }, reader)).status).toBe(403)
    expect((await post(`${base}/${root}`, { body: 'again' }, writer)).status).toBe(404)
    expect((await send('DELETE', `${base}/${root}`, undefined, writer)).status).toBe(404)
    expect((await post(`${base}/${alone}`, { resolved: true }, writer)).status).toBe(404)
  })

  it('deletes only its own comments on a share of a person', async () => {
    const col = `cmt/${slug('col')}`
    const writer = await serviceToken({ name: 'cmt-guest', scopes: ['write:cmt/*'] })
    const [ann, bob] = [await userToken(ANN), await userToken(BOB)]
    const top = await share(ANN)
    expect((await post(`/_api/shares/${top}`, { collection: col }, ann)).status).toBe(200)
    const base = `/_api/shares/${top}/comments`
    const byBob = (await (await post(base, { body: 'person' }, bob)).json<Comment>()).id
    const mine = (await (await post(base, { body: 'agent' }, writer)).json<Comment>()).id
    expect((await send('DELETE', `${base}/${byBob}`, undefined, writer)).status).toBe(403)
    expect((await send('DELETE', `${base}/${mine}`, undefined, writer)).status).toBe(200)
  })

  it('reads the comments of an org share with read:org and cannot write them', async () => {
    const org = await serviceToken({ name: 'cmt-org', scopes: ['read:org'] })
    const top = await share(ANN)
    const base = `/_api/shares/${top}/comments`
    const id = (await (await post(base, { body: 'hello' }, await userToken(BOB))).json<Comment>()).id
    expect((await threads(base, org)).map((t) => t.id)).toEqual([id])
    expect((await post(base, { body: 'x' }, org)).status).toBe(403)
    expect((await post(`/_api/shares/${top}`, { visibility: 'private' }, await userToken(ANN))).status).toBe(200)
    expect((await api('GET', base, { token: org })).status).toBe(403)
  })
})
