// The comment panel /_c/<slug>?f=<path>[&v=<n>][&t=<theme>] on the app
// host: the threads of one file of a share, with the forms to comment,
// reply, resolve, reopen and edit. Rendered pages on the content host show
// it in a frame, so it is the one app page that the content host may
// frame. Script of a share runs in the page around the frame: a share can
// put the frame under other content and take a click of the reader
// (clickjacking). For that reason the panel has no delete; the share page
// has it.
//
// The panel also keeps the shared state of the checkboxes of its file
// (task list items, and HTML checkboxes with data-share-check). The page
// sends a change of a box to the panel; the panel saves it with a fetch()
// of its own origin. Script of the share can send such a change too: it
// can set the boxes of its own file in the name of the reader, and nothing
// else.

import { COMMENT_LIMITS } from '../api-types'
import type { Env } from '../env'
import { contentBase } from '../origins'
import { THEME_CSS, esc } from '../render/page'
import { canRead, isQueryStore, StoreError, type Check, type ShareStore } from '../store'
import { COMMENT_STYLE, commentPanel, commentPost, encPath, openCount } from './comments'
import { STYLE_CSS } from './shell'
import PANEL_JS from '../client/comments-panel.js.txt' // text module

const THEMES = new Set(['light', 'dark', 'tokyo', 'nord'])

export const isPanel = (url: URL) => url.pathname.startsWith('/_c/')

const slugOf = (url: URL) => decodeURIComponent(url.pathname.slice('/_c/'.length))

// Only the content host frames the panel. With a nonce, only the script of
// the panel runs in it.
export function panelCsp(url: URL, env: Env, nonce?: string) {
  return `frame-ancestors ${contentBase(url, env)}; default-src 'none'; style-src 'unsafe-inline'; connect-src 'self'; form-action 'self'; base-uri 'none'${
    nonce ? `; script-src 'nonce-${nonce}'` : ''}`
}

// JSON text for a <script> data block
const json = (v: unknown) => JSON.stringify(v).replace(/</g, '\\u003c')

function doc(url: URL, env: Env, body: string, status = 200) {
  const nonce = crypto.randomUUID()
  const theme = url.searchParams.get('t') ?? ''
  return new Response(`<!doctype html><html${THEMES.has(theme) ? ` data-theme="${theme}"` : ''}><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Comments</title>
<style>
${THEME_CSS}
</style>${STYLE_CSS}${COMMENT_STYLE}<style>
  html{color-scheme:light dark}
  /* the shell gives buttons a display value: keep hidden things hidden */
  [hidden]{display:none!important}
  body{max-width:none;margin:0;padding:.75rem;font:14px/1.5 -apple-system,system-ui,sans-serif;background:var(--bg);color:var(--fg)}
  a{color:var(--link)}
  .cm h3{margin-top:0}
  .cm-t.on{border-color:var(--link);box-shadow:0 0 0 1px var(--link)}
  .cm-t .cm-q{cursor:pointer}
  #cm-out{margin:0 0 1rem;padding-bottom:.4rem;border-bottom:1px dashed var(--border)}
  .cm-new .sub{margin:0;flex:1 1 8rem;font-size:.75rem}
  .cm-more{font-size:.78rem;color:var(--muted);margin:1rem 0 0}
</style>
<div class="app">${body}</div>${body.includes('id="cm-data"') ? `<script nonce="${nonce}">${PANEL_JS}</script>` : ''}`, {
    status,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'content-security-policy': panelCsp(url, env, nonce),
    },
  })
}

const note = (url: URL, env: Env, html: string, status: number) => doc(url, env, `<p class="sub">${html}</p>`, status)

// the answer for a slug without a share, and for a share that the reader
// may not read: the two must be the same
const noShare = (url: URL, env: Env) => note(url, env, 'No share with that slug.', 404)

// The reader has a session on the content host but none on the app host.
export const panelLogin = (url: URL, env: Env) => note(url, env,
  `To comment, <a href="/" target="_blank" rel="noopener">sign in to the app</a>, then load this page again.`, 401)

// the panel URL with its file, version and theme, for form targets and
// the redirect after a post
function self(url: URL, slug: string, path: string, version: number) {
  const q = new URLSearchParams({ f: path, v: String(version) })
  const theme = url.searchParams.get('t') ?? ''
  if (THEMES.has(theme)) q.set('t', theme)
  return `/_c/${encodeURIComponent(slug)}?${q}`
}

// GET: the caller has checked that the request is a frame navigation of a
// same-site page.
export async function panelPage(url: URL, env: Env, store: ShareStore, email: string) {
  if (!isQueryStore(store)) return noShare(url, env)
  const slug = slugOf(url)
  const share = await store.share(slug)
  if (!share || !canRead(share, email)) return noShare(url, env)
  const path = url.searchParams.get('f') ?? ''
  if (!path) return note(url, env, 'No file.', 400)
  // the version that the reader sees: a pinned page gives it, and the
  // forms keep it when the panel loads again after a post
  const v = Number(url.searchParams.get('v'))
  const version = Number.isSafeInteger(v) && v >= 1 && v <= share.version ? v : share.version
  const threads = await store.comments(slug, { path })
  const open = threads.filter((t) => t.resolvedAt === null)
  const page = `/_s/${encodeURIComponent(slug)}`
  // a file that the live version does not have: the version that the reader sees
  const live = (await store.shareManifest(slug))?.files.some((f) => f.path === path)
  const at = encodeURIComponent(slug) + (live ? '' : `@${version}`)
  const data = {
    parent: contentBase(url, env),
    limits: COMMENT_LIMITS,
    open: openCount(threads),
    // the page needs the anchors only, not who wrote what
    threads: open.filter((t) => !t.deleted).map((t) => ({ id: t.id, anchor: t.anchor })),
    checks: checkState(await store.checks(slug, path)),
  }
  return doc(url, env, `${commentPanel(threads, {
    action: self(url, slug, path, version), base: contentBase(url, env), slug, live: share.version,
    files: [], email, remove: 'none', target: '_blank',
    page: `${contentBase(url, env)}/${at}/${encPath(path)}`,
  }, path, version)}
<p class="cm-more"><a href="${esc(page)}#comments" target="_blank" rel="noopener">All comments of this share</a>. Delete a comment there.</p>
<script type="application/json" id="cm-data">${json(data)}</script>`)
}

// key -> [checked, changed by, changed at], for the data block and the
// answer of a save
const checkState = (list: Check[]) => Object.fromEntries(list.map((c) => [c.key, [c.checked, c.changedBy, c.changedAt]]))

// POST: a form of the panel, or a checkbox save (action=check, a fetch()
// of the panel script, answered with JSON). The caller has checked the
// Origin and the session.
export async function panelPost(req: Request, url: URL, env: Env, store: ShareStore, email: string) {
  if (!isQueryStore(store)) return noShare(url, env)
  const slug = slugOf(url)
  const share = await store.share(slug)
  if (!share || !canRead(share, email)) return noShare(url, env)
  let form: FormData
  try { form = await req.formData() } catch { return note(url, env, 'Bad form.', 400) }
  const field = (k: string) => String(form.get(k) ?? '').trim()
  const back = `${url.pathname}${url.search}`
  if (field('action') === 'check') {
    const path = url.searchParams.get('f') ?? ''
    try {
      await store.setCheck(slug, { path, key: field('key'), checked: field('checked') === '1' }, email)
      return Response.json({ checks: checkState(await store.checks(slug, path)) })
    } catch (e) {
      if (!(e instanceof StoreError)) throw e
      return Response.json({ error: e.message, checks: checkState(await store.checks(slug, path)) }, { status: e.status })
    }
  }
  try {
    // remove none: the panel deletes nothing
    const at = await commentPost(store, slug, field('action'), field, { email, remove: 'none' })
    if (at === null) return note(url, env, 'Bad action.', 400)
    return new Response(null, { status: 303, headers: { location: `${back}#${at}` } })
  } catch (e) {
    if (!(e instanceof StoreError)) throw e
    return note(url, env, `Not saved: ${esc(e.message)}. <a href="${esc(back)}">Back to the comments</a>`, e.status)
  }
}
