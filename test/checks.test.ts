import { env } from 'cloudflare:workers'
import { describe, expect, it } from 'vitest'
import { CHECK_LIMITS } from '../src/api-types'
import type { Check, ServiceTokenCreated } from '../src/api-types'
import { COOKIE, CONTENT_TAG, signEmail } from '../src/auth'
import { D1R2Store, sha256Hex } from '../src/store/d1r2'
import { StoreError } from '../src/store'
import { APP, CONTENT, api, fetchWorker, publish, slug, userToken } from './helpers'

const store = new D1R2Store(env)
const ANN = 'ann@metabase.com'
const BOB = 'bob@metabase.com'

const MD = `# list

- [x] Tests pass
- [ ] Docs updated
- [ ] Docs updated
  - [ ] nested **item**
- plain item

Text with a note[^1].

[^1]: the note
`

async function share(owner = ANN, files: Record<string, string> = { 'index.md': MD, 'page.html': '<p>hi</p>' }) {
  const top = slug('ck')
  expect((await publish(top, files, await userToken(owner))).status).toBe(200)
  return top
}

const post = (path: string, body: unknown, token: string) => api('POST', path, { token, body: JSON.stringify(body) })

const refused = async (p: Promise<unknown>) => {
  const e = await p.then(() => null, (e: unknown) => e)
  expect(e).toBeInstanceOf(StoreError)
  return (e as StoreError).status
}

const NAV = { 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document', accept: 'text/html,*/*' }
const FRAME = { 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'iframe', 'sec-fetch-site': 'same-site', accept: 'text/html' }
const appCookie = async (email: string) => `${COOKIE.app}=${await signEmail(env, email, 3600)}`
const contentCookie = async (email: string) => `${COOKIE.content}=${await signEmail(env, email, 3600, CONTENT_TAG)}`

// a checkbox save of the panel script: a fetch() of the panel's own origin
async function save(path: string, fields: Record<string, string>, email: string, headers: Record<string, string> = {}) {
  return fetchWorker(path, {
    method: 'POST',
    body: new URLSearchParams({ action: 'check', ...fields }),
    headers: {
      cookie: await appCookie(email),
      origin: APP,
      'content-type': 'application/x-www-form-urlencoded',
      'sec-fetch-mode': 'cors',
      'sec-fetch-dest': 'empty',
      'sec-fetch-site': 'same-origin',
      ...headers,
    },
  }, APP)
}

describe('task lists of rendered markdown', () => {
  it('give each box the key of its item text, disabled until the client loads the state', async () => {
    const top = await share()
    const html = await (await fetchWorker(`/${top}/index.md`, { headers: { ...NAV, cookie: await contentCookie(BOB) } }, CONTENT)).text()
    expect(html).toContain('<input type="checkbox" disabled data-share-check="Tests pass" checked> Tests pass')
    expect(html).toContain('<input type="checkbox" disabled data-share-check="Docs updated"> Docs updated')
    expect(html).toContain('<input type="checkbox" disabled data-share-check="Docs updated #2"> Docs updated')
    expect(html).toContain('<input type="checkbox" disabled data-share-check="nested **item**"> nested <strong>item</strong>')
    expect(html).toContain('<li>plain item</li>')
    expect(html.match(/data-share-check=/g)).toHaveLength(4)
    // the footnote extension still works
    expect(html).toContain('data-footnote-ref')
  })
})

describe('checkbox store', () => {
  it('stores a box per file and key, and keeps the last change', async () => {
    const top = await share()
    expect(await store.checks(top)).toEqual([])
    await store.setCheck(top, { path: 'index.md', key: 'Docs updated', checked: true }, BOB)
    const c = await store.setCheck(top, { path: 'index.md', key: 'Docs updated', checked: false }, ANN)
    expect(c).toMatchObject({ path: 'index.md', key: 'Docs updated', checked: false, changedBy: ANN })
    await store.setCheck(top, { path: 'page.html', key: 'a', checked: true }, BOB)
    expect((await store.checks(top)).map((x) => [x.path, x.key, x.checked])).toEqual([
      ['index.md', 'Docs updated', false], ['page.html', 'a', true]])
    expect((await store.checks(top, 'page.html')).map((x) => x.key)).toEqual(['a'])
  })

  it('refuses a bad key, a path that is not in the live version and a missing share', async () => {
    const top = await share()
    const set = (path: string, key: unknown, checked: unknown = true) => store.setCheck(top, { path, key, checked } as never, BOB)
    expect(await refused(set('index.md', ''))).toBe(400)
    expect(await refused(set('index.md', ' padded'))).toBe(400)
    expect(await refused(set('index.md', 'two\nlines'))).toBe(400)
    expect(await refused(set('index.md', 'x'.repeat(CHECK_LIMITS.key + 1)))).toBe(400)
    expect(await refused(set('index.md', 'k', 'yes'))).toBe(400)
    expect(await refused(set('gone.md', 'k'))).toBe(400)
    expect(await refused(set('', 'k'))).toBe(400)
    expect(await refused(store.setCheck(slug('none'), { path: 'index.md', key: 'k', checked: true }, BOB))).toBe(404)
    expect(await refused(store.checks(slug('none')))).toBe(404)
  })

  it('refuses a new box when the share has the most it can hold, and still changes a stored box', async () => {
    const top = await share()
    await env.DB.prepare(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?2)
      INSERT INTO checks (share, path, key, checked, changed_by, changed_at) SELECT ?1, 'index.md', 'k' || i, 0, 'x', 0 FROM n`)
      .bind(top, CHECK_LIMITS.perShare).run()
    expect(await refused(store.setCheck(top, { path: 'index.md', key: 'one more', checked: true }, BOB))).toBe(400)
    expect(await store.setCheck(top, { path: 'index.md', key: 'k1', checked: true }, BOB)).toMatchObject({ checked: true })
  })

  it('moves the boxes with a rename and removes them with the share', async () => {
    const top = await share()
    await store.setCheck(top, { path: 'index.md', key: 'Tests pass', checked: false }, BOB)
    const to = `${top}-renamed`
    await store.rename(top, to, ANN)
    expect((await store.checks(to)).map((x) => x.key)).toEqual(['Tests pass'])
    await store.deleteShare(to, ANN)
    const left = await env.DB.prepare('SELECT count(*) AS n FROM checks WHERE share IN (?, ?)').bind(top, to).first<{ n: number }>()
    expect(left?.n).toBe(0)
  })
})

describe('checks API', () => {
  it('lets every reader read and set a box, and refuses a private share of another owner', async () => {
    const top = await share()
    const bob = await userToken(BOB)
    const base = `/_api/shares/${top}/checks`
    const r = await post(base, { path: 'index.md', key: 'Docs updated', checked: true }, bob)
    expect(r.status).toBe(200)
    expect(await r.json<Check>()).toMatchObject({ key: 'Docs updated', checked: true, changedBy: BOB })
    const list = await (await api('GET', `${base}?path=index.md`, { token: await userToken(ANN) })).json<Check[]>()
    expect(list.map((x) => [x.key, x.checked])).toEqual([['Docs updated', true]])
    expect((await post(base, { path: 'index.md', key: '', checked: true }, bob)).status).toBe(400)

    const mine = await share(ANN)
    expect((await post(`/_api/shares/${mine}`, { visibility: 'private' }, await userToken(ANN))).status).toBe(200)
    expect((await api('GET', `/_api/shares/${mine}/checks`, { token: bob })).status).toBe(404)
  })

  it('sets a box as agent:<name> with write scope, and reads only with read scope', async () => {
    const sha = (s: string) => sha256Hex(new TextEncoder().encode(s).buffer as ArrayBuffer)
    const serviceToken = async (body: object) =>
      (await (await api('POST', '/_api/tokens', { body: JSON.stringify(body) })).json<ServiceTokenCreated>()).token
    const writer = await serviceToken({ name: 'ck-writer', scopes: ['write:ck/*'] })
    const reader = await serviceToken({ name: 'ck-reader', scopes: ['read:ck/*'] })
    const top = slug('svc')
    const h = await sha(MD)
    expect((await api('PUT', `/_blobs/${h}`, { token: writer, body: MD })).status).toBe(200)
    expect((await post(`/_publish/${top}`, { files: [{ path: 'index.md', sha256: h }], collection: `ck/${slug('col')}` }, writer)).status).toBe(200)
    const base = `/_api/shares/${top}/checks`
    const r = await post(base, { path: 'index.md', key: 'Tests pass', checked: false }, writer)
    expect(await r.json<Check>()).toMatchObject({ checked: false, changedBy: 'agent:ck-writer' })
    expect((await post(base, { path: 'index.md', key: 'Tests pass', checked: true }, reader)).status).toBe(403)
    expect((await (await api('GET', base, { token: reader })).json<Check[]>()).map((x) => x.checked)).toEqual([false])
  })
})

describe('checkbox saves of the comment panel', () => {
  it('gives the state of the file in the data block, and lets the panel script fetch() its own origin', async () => {
    const top = await share()
    await store.setCheck(top, { path: 'index.md', key: 'Tests pass', checked: false }, ANN)
    const r = await fetchWorker(`/_c/${top}?f=index.md`, { headers: { ...FRAME, cookie: await appCookie(BOB) } }, APP)
    expect(r.headers.get('content-security-policy')).toContain("connect-src 'self'")
    const data = JSON.parse((await r.text()).match(/<script type="application\/json" id="cm-data">(.*?)<\/script>/)![1])
    expect(data.checks).toEqual({ 'Tests pass': [false, ANN, expect.any(Number)] })
  })

  it('saves a box of its file as the reader and answers with the state of all boxes', async () => {
    const top = await share()
    const r = await save(`/_c/${top}?f=index.md`, { key: 'Docs updated #2', checked: '1' }, BOB)
    expect(r.status).toBe(200)
    const j = await r.json<{ checks: Record<string, unknown> }>()
    expect(j.checks).toEqual({ 'Docs updated #2': [true, BOB, expect.any(Number)] })
    expect((await save(`/_c/${top}?f=index.md`, { key: 'Docs updated #2', checked: '' }, ANN)).status).toBe(200)
    expect((await store.checks(top, 'index.md')).map((x) => [x.checked, x.changedBy])).toEqual([[false, ANN]])
    // a refused save still gives the state, so the box goes back
    const bad = await save(`/_c/${top}?f=gone.md`, { key: 'k', checked: '1' }, BOB)
    expect(bad.status).toBe(400)
    expect(await bad.json()).toMatchObject({ error: expect.stringContaining('bad path'), checks: {} })
  })

  it('refuses a save from another origin or another site', async () => {
    const top = await share()
    const path = `/_c/${top}?f=index.md`
    expect((await save(path, { key: 'k', checked: '1' }, BOB, { origin: CONTENT })).status).toBe(403)
    expect((await save(path, { key: 'k', checked: '1' }, BOB, { 'sec-fetch-site': 'same-site' })).status).toBe(403)
    expect((await save(path, { key: 'k', checked: '1' }, BOB, { 'sec-fetch-dest': 'script' })).status).toBe(403)
    expect(await store.checks(top)).toEqual([])
  })

  it('answers a share that the reader may not read as a share that does not exist', async () => {
    const top = await share()
    expect((await post(`/_api/shares/${top}`, { visibility: 'private' }, await userToken(ANN))).status).toBe(200)
    expect((await save(`/_c/${top}?f=index.md`, { key: 'Tests pass', checked: '1' }, BOB)).status).toBe(404)
    expect(await store.checks(top)).toEqual([])
  })
})
