import { zipSync } from 'fflate'
import type { Env } from '../env'
import { isAdmin } from '../env'
import { ago, esc, notFound, page } from '../render/page'
import { render } from '../render/files'
import { INDEX_PAGES, baseSlug, canRead, isQueryStore, pinned, type OwnerActivity, type ShareStore, type ShareSummary } from '../store'
import type { Collection, ShareInfo } from '../api-types'
import { appBase, contentBase, hostKind } from '../origins'
import { approvePage, tokenPage } from './tokens'
import { sharePage } from './manage'
import { ICON, STYLE, copyLink, iconLink, nav, person, privateTag, recency, when } from './shell'
import { uploadToken, uploadUi } from './upload'

// entries of the hover preview
const PEEK_FILES = 12

const summary = (s: ShareInfo): [string, ShareSummary] =>
  [s.slug, { n: s.fileCount, t: s.updatedAt, o: s.owner, vis: s.visibility,
    ...(s.title ? { title: s.title } : {}), ...(s.collection ? { c: s.collection } : {}) }]

// a share slug in the view of collection col, without the collection slug
// at its start, word by word: collection "mr/repo/pr-1", slug
// "mr-repo-pr-1-abc" gives "abc". The whole slug when the words of col are
// not all at the start, or when nothing is left.
export const shortSlug = (slug: string, col: string) => {
  const low = slug.toLowerCase()
  let i = 0
  for (const w of col.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean)) {
    const m = low.startsWith(w, i) && /^[^a-z0-9]+/.exec(low.slice(i + w.length))
    if (!m) return slug
    i += w.length + m[0].length
  }
  return slug.slice(i) || slug
}

// ?q= on collection rows: every word of q is the start of a word of the
// slug or the title, as the share search takes each word as a prefix
const words = (s: string) => s.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean)
const colMatch = (q: string) => {
  const qs = words(q)
  return (k: Collection) => {
    const ws = words(`${k.slug} ${k.title ?? ''}`)
    return qs.every((w) => ws.some((x) => x.startsWith(w)))
  }
}

// The share's page in the app, for the info button of rendered pages: none
// on PUBLIC (no app), on a store without that page (KV), and in the index
// frame of that page itself. A pinned top "<slug>@<n>" opens version n.
export function infoLink(url: URL, env: Env, store: ShareStore, top: string, framed: boolean) {
  if (env.PUBLIC || framed || !isQueryStore(store)) return undefined
  const pin = pinned(top)
  return `${appBase(url, env)}/_s/${encodeURIComponent(pin?.slug ?? top)}${pin ? `?v=${pin.version}` : ''}`
}

// The comment panel of a share for its rendered pages, as a URL that ends
// ready for the `f` parameter. Only for a signed-in reader of a share with
// comments (D1+R2 store) on the content host, and not in a frame. On one
// combined host the panel would be same-origin with share HTML: no panel
// there, the share page is the place to comment. A pinned top
// "<slug>@<n>" gives its version to the panel; else the panel takes the
// live one.
export function panelLink(url: URL, env: Env, store: ShareStore, top: string, email: string | null, framed: boolean) {
  if (env.PUBLIC || framed || !email || !isQueryStore(store) || hostKind(url, env) !== 'content') return undefined
  const pin = pinned(top)
  return `${appBase(url, env)}/_c/${encodeURIComponent(pin?.slug ?? top)}?${pin ? `v=${pin.version}&` : ''}`
}

// Comments on the raw HTML files of a share are off when the share has
// the metadata key `comments` with the value "off" (`share set <slug>
// --meta comments=off`), and for one request with `?comments=0`.
async function rawComments(url: URL, store: ShareStore, top: string) {
  if (url.searchParams.get('comments') === '0' || !isQueryStore(store)) return false
  const meta = (await store.share(baseSlug(top)))?.meta
  return !!meta && meta.comments !== 'off' && meta.comments !== false
}

// framed: the request is a frame navigation (sec-fetch-dest iframe)
// opened: the request is a top-level document navigation of a browser
// head: the request is a HEAD request
export async function serve(url: URL, email: string | null, env: Env, store: ShareStore, accept: string | null,
  framed = false, opened = false, head = false): Promise<Response> {
  const key = decodeURIComponent(url.pathname.slice(1))
  // share links on the listing go to the content host; '' on a single host
  const content = contentBase(url, env)

  // PUBLIC: share content only. No listing (it would expose every slug and
  // burn the 1k/day KV list quota), no token page, no stats.
  if (env.PUBLIC && (key === '' || key === '_token' || key === '_stats' || key === '_device'
    || key === '_collections' || key.startsWith('_s/'))) return notFound()

  if (key === '') {
    // /?mine: admin's bookmarkable "just my shares" view (non-admins
    // already see only their own)
    const viewerAdmin = isAdmin(env, email)
    const admin = viewerAdmin && !url.searchParams.has('mine')
    // ?q=: full text search (D1+R2), best match first; ?c=: the shares of
    // a collection that the viewer can read (as the JSON API);
    // ?view=collections: collection rows only
    const q = url.searchParams.get('q')?.trim() || ''
    const c = url.searchParams.get('c') || ''
    const query = isQueryStore(store) ? store : null
    const onlyCols = !!query && !c && url.searchParams.get('view') === 'collections'
    let sorted: [string, ShareSummary][] = []
    let col: Collection | null = null
    if (query && c) {
      // a private collection of others answers as a missing one
      col = await query.collection(c, email)
      if (!col) return notFound()
      sorted = (await query.queryShares({ collection: c, viewer: email, limit: 1000 })).map(summary)
    } else if (onlyCols) {
      // no share rows
    } else if (query && q) {
      sorted = (await query.search(q, admin ? undefined : email!, email, 200)).map(summary)
    } else {
      // you see your shares; admin sees everyone's (with an owner column)
      // but the private and unlisted shares of others
      const mine = [...await store.shares()]
        .filter(([, s]) => (s.o || env.ADMIN_EMAIL) === email || (admin && s.vis !== 'private' && !s.unlisted))
      // newest first; pre-timestamp shares (no metadata) sink to the bottom
      sorted = mine.sort((a, b) => b[1].t - a[1].t || a[0].localeCompare(b[0]))
    }
    // collection rows: yours (owned, or holding a share of yours); admin in
    // Everyone: every collection the admin can read
    let cols: Collection[] = []
    if (query && !c) {
      cols = admin ? await query.collections('', email) : await query.collectionsFor(email!)
      if (q) cols = cols.filter(colMatch(q))
    }
    const owners = admin || !!c
    // view logs, one get per row (reads are 100k/day; lists are the scarce thing)
    const views = new Map(await Promise.all(sorted.map(async ([p]) =>
      [p, await store.views(p)] as const)))
    const viewCell = (p: string) => {
      const v = views.get(p)
      if (!v) return '<td class="v"></td>'
      const who = Object.entries(v).sort((a, b) => b[1].last - a[1].last)
        .map(([e, x]) => `${e.split('@')[0]} ×${x.n} ${ago(x.last)}`).join('\n')
      const n = Object.keys(v).length
      return `<td class="v" title="${esc(who)}">${n} viewer${n === 1 ? '' : 's'}</td>`
    }
    const timeCell = (t: number) => `<td class="t ${t ? recency(t) : 'old'}" title="${
      t ? new Date(t).toISOString() : 'published before timestamps existed'}">${ago(t)}</td>`
    // a share with an index page opens on that page on the content host,
    // with an info link to its page in the app; a share without one opens
    // its page in the app. A store without that page (KV) links to the
    // share on the content host.
    const indexes = query ? await query.indexPages(sorted.map(([p]) => p)) : new Map<string, string>()
    const threads = query ? await query.openThreads(sorted.map(([p]) => p)) : new Map<string, number>()
    const info = (p: string) => query ? `/_s/${encodeURIComponent(p)}` : `${content}/${esc(p)}/`
    const openHref = (p: string) => indexes.has(p) ? `${content}/${esc(p)}/` : info(p)
    // the name cell: the title, else the slug; the full slug is the hover
    // title. Outside a collection view, a share in a collection shows the
    // collection as a chip that links to its view.
    const nameCell = (p: string, s: ShareSummary) => {
      const label = s.title ? esc(s.title) : esc(c ? shortSlug(p, c) : p)
      const chip = s.c && !c ? `<a class="cc" href="/?c=${encodeURIComponent(s.c)}" title="Collection ${esc(s.c)}">${esc(s.c)}</a>` : ''
      const n = threads.get(p)
      const open = n ? `<a class="oc" href="${info(p)}#comments" title="${n} open comment thread${n === 1 ? '' : 's'}">${ICON.comment}${n}</a>` : ''
      return `<td class="s"><div class="nm"><a class="ti${s.title ? '' : ' sl'}" href="${openHref(p)}" title="${esc(p)}">${label}</a>${chip}${open}${
        s.vis === 'public' ? '<span class="pub" title="opens without login">public</span>' : s.vis === 'private' ? privateTag : ''}</div></td>`
    }
    const shareRow = ([p, s]: [string, ShareSummary]) =>
      `<tr data-p="/${esc(p)}/">${nameCell(p, s)}${
        owners ? `<td class="o">${person(s.o || env.ADMIN_EMAIL)}</td>` : ''
      }<td class="n"><a href="${info(p)}">${s.n} file${s.n === 1 ? '' : 's'}</a></td>${viewCell(p)}${timeCell(s.t)}<td class="acts">${
        indexes.has(p) ? iconLink(info(p), 'info', 'Files and details') : ''}${copyLink(`${content}/${p}/`)}</td></tr>`
    // a collection row has no peek (no data-p)
    const colRow = (k: Collection) =>
      `<tr class="col"><td class="s"><a class="nm fd" href="/?c=${encodeURIComponent(k.slug)}" title="${esc(k.slug)}">${ICON.folder}<span class="ti${
        k.title ? '' : ' sl'}">${esc(k.title || k.slug)}</span></a></td>${
        owners ? `<td class="o">${person(k.owner)}</td>` : ''
      }<td class="n">${k.shares} share${k.shares === 1 ? '' : 's'}</td><td class="v"></td>${timeCell(k.updatedAt)}<td class="acts"></td></tr>`
    // one list by updatedAt; a search keeps the share order (best match)
    // after the matching collections
    const items: { t: number; html: string }[] = [
      ...cols.map((k) => ({ t: k.updatedAt, html: colRow(k) })),
      ...sorted.map((r) => ({ t: q ? -1 : r[1].t, html: shareRow(r) })),
    ]
    const rows = (q ? items : items.sort((a, b) => b.t - a.t)).map((r) => r.html)
    const head = `<thead><tr><th>Share</th>${owners ? '<th>Owner</th>' : ''}<th class="r n">Files</th><th class="r v">Viewers</th><th>Updated</th><th></th></tr></thead>`
    // the scope toggle (admin) and the view filter keep each other and the search text
    const href = (o: { mine: boolean; cols: boolean }) => {
      const ps = [...(o.mine ? ['mine'] : []), ...(o.cols ? ['view=collections'] : []), ...(q ? [`q=${encodeURIComponent(q)}`] : [])]
      return `/${ps.length ? `?${ps.join('&')}` : ''}`
    }
    const seg = (label: string, on: boolean, h: string) =>
      `<a href="${h}"${on ? ' class="on" aria-current="true"' : ''}>${label}</a>`
    const scope = viewerAdmin && !c
      ? `<div class="scope" role="group" aria-label="Scope">${seg('Mine', !admin, href({ mine: true, cols: onlyCols }))}${
        seg('Everyone', admin, href({ mine: false, cols: onlyCols }))}</div>`
      : ''
    const filter = query && !c
      ? `<div class="scope" role="group" aria-label="Show">${seg('All', !onlyCols, href({ mine: viewerAdmin && !admin, cols: false }))}${
        seg('Collections', onlyCols, href({ mine: viewerAdmin && !admin, cols: true }))}</div>`
      : ''
    // new share by upload; in a collection view it lands in that collection
    const up = query?.commit ? `<span class="hdup">${uploadUi({ token: await uploadToken(env, email!), mode: 'new', collection: c || undefined })}</span>` : ''
    const title = col ? (col.title ? esc(col.title) : `Collection <code>${esc(c)}</code>`) : q ? 'Search' : admin ? 'Shares' : 'My shares'
    const colHead = col ? `<p class="sub chd"><span class="mono">${esc(col.slug)}</span>${person(col.owner)}<span>${
      col.shares} share${col.shares === 1 ? '' : 's'}</span>${Object.entries(col.meta).map(([k, v]) =>
      `<span class="tag">${esc(k)}: ${esc(typeof v === 'string' ? v : JSON.stringify(v))}</span>`).join('')}</p>` : ''
    const empty = q || c ? 'No match.' : onlyCols ? 'No collections yet.' : 'No shares yet.'
    return page(c ? 'Collection' : q ? 'Search' : admin ? 'Shares' : 'My shares', `<style>
  .hd .hdup{margin-left:auto}
  .hd .scope+.hdup,.hd .scope+.scope{margin-left:0}
  .chd{display:flex;flex-wrap:wrap;align-items:center;gap:.4rem .9rem}
  .lst a.nm.fd{flex-direction:row;flex-wrap:nowrap;align-items:center;gap:.55rem}
  .lst .fd svg{flex:none;width:18px;height:18px;color:var(--muted)}
  .lst .fd:hover .ti{color:var(--link)}
  .lst div.nm a{text-decoration:none}
  .lst a.ti:hover{color:var(--link)}
  .lst .cc{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:.7rem;color:var(--muted);
    border:1px solid var(--border);border-radius:5px;padding:0 .35em;overflow-wrap:anywhere;min-width:0}
  .lst div.nm a.cc:hover{color:var(--link);border-color:var(--link)}
  .lst .oc{display:inline-flex;align-items:center;gap:.2rem;font-size:.75rem;color:var(--muted);font-variant-numeric:tabular-nums}
  .lst .oc svg{width:13px;height:13px}
  .lst div.nm a.oc:hover{color:var(--link)}
  .lst td.n a{color:inherit;text-decoration:none}
  /* phone: the name, owner, time and copy link fit without a side scroll */
  @media (max-width:40rem){.lst .n,.lst .v{display:none}.app .lst td.s{min-width:0}}
  .lst td.n a:hover{color:var(--link);text-decoration:underline}
  #q{width:100%;box-sizing:border-box;font:inherit;font-size:.9rem;padding:.5rem .75rem;
    background:var(--code-bg);color:var(--fg);border:1px solid var(--border);
    border-radius:6px;margin:0 0 .75rem}
  #q:focus{outline:2px solid var(--link);outline-offset:-1px}
  #pv{display:none;position:fixed;z-index:10;max-width:44rem;max-height:45vh;overflow:hidden;
    background:var(--code-bg);border:1px solid var(--border);border-radius:6px;
    box-shadow:0 4px 16px rgba(0,0,0,.25);padding:.5rem .75rem}
  /* invisible bridges above/below: crossing the row->card gap stays "inside" */
  #pv::before{content:'';position:absolute;left:0;right:0;top:-14px;height:14px}
  #pv::after{content:'';position:absolute;left:0;right:0;bottom:-14px;height:14px}
  #pv .f{color:var(--muted);font-size:.75rem;margin:0 3.5rem .25rem 0;
    font-family:ui-monospace,SFMono-Regular,Menlo,monospace}
  #pv .c{position:absolute;top:.35rem;right:.4rem;display:flex;color:var(--muted);background:none;
    border:1px solid var(--border);border-radius:5px;padding:.2rem;cursor:pointer}
  #pv .c svg{width:14px;height:14px}
  #pv .c:focus-visible{outline:2px solid var(--link);outline-offset:2px}
  #pv .c:hover{color:var(--fg);border-color:var(--muted)}
  #pv pre{margin:0;padding:0;background:none;min-width:0;width:auto;left:0;transform:none;
    max-width:none;font-size:.75rem;line-height:1.4;white-space:pre-wrap;overflow:hidden}
</style>
${STYLE}<div class="app">${nav(email!, 'shares')}
<div class="hd"><h1>${title}</h1>${filter}${scope}${up}</div>${colHead}
<form method="get" action="/">${admin ? '' : viewerAdmin ? '<input type="hidden" name="mine" value="">' : ''}${
  onlyCols ? '<input type="hidden" name="view" value="collections">' : ''}
<input id="q" name="q" value="${esc(q)}" placeholder="Search shares" aria-label="Search shares" autofocus></form>
${rows.length ? `<div class="scroll"><table class="lst">${head}<tbody id="shares">${rows.join('')}</tbody></table></div>` : `<p class="sub">${empty}</p>`}
${q || c ? '<p><small><a href="/">All shares</a></small></p>' : ''}
</div>
<script>
document.getElementById('q').addEventListener('input', function () {
  var q = this.value.toLowerCase()
  document.querySelectorAll('#shares tr').forEach(function (tr) {
    var ti = tr.querySelector('.s [title]')
    var t = tr.textContent + ' ' + (ti ? ti.getAttribute('title') : '')
    tr.style.display = t.toLowerCase().indexOf(q) === -1 ? 'none' : ''
  })
})
var pv = document.createElement('div')
pv.id = 'pv'
pv.innerHTML = '<div class="f"></div><button type="button" class="c" aria-label="Copy" title="Copy">${ICON.copy}</button><pre></pre>'
document.body.appendChild(pv)
var pvCache = {}, pvHide = null, pvCur = null
function hidePv() { pv.style.display = 'none'; pvCur = null }
function peek(u) {
  return pvCache[u]
    ? Promise.resolve(pvCache[u])
    : fetch(u + '_peek').then(function (r) { return r.json() })
        .then(function (j) { pvCache[u] = j; return j })
}
pv.addEventListener('mouseenter', function () { clearTimeout(pvHide) })
pv.addEventListener('mouseleave', function () { pvHide = setTimeout(hidePv, 150) })
pv.querySelector('.c').addEventListener('click', function () {
  var b = this
  fetch(pv.dataset.u + '_peek?full', { cache: 'no-store' })
    .then(function (r) { return r.json() })
    .then(function (j) { return navigator.clipboard.writeText(j.text) })
    .then(function () { appToast('Copied') }, function () { appToast('Could not copy') })
})
document.querySelectorAll('#shares tr').forEach(function (tr) {
  var u = tr.getAttribute('data-p')
  if (!u) return
  tr.addEventListener('mouseenter', function () {
    clearTimeout(pvHide)
    pvCur = u
    peek(u).then(function (j) {
      if (pvCur !== u) return
      pv.querySelector('.f').textContent = j.file
      pv.querySelector('pre').textContent = j.text
      pv.dataset.u = u
      var r = tr.getBoundingClientRect()
      pv.style.left = Math.min(r.left + 24, innerWidth - 400) + 'px'
      pv.style.display = 'block'
      var below = innerHeight - r.bottom - 8
      if (below < pv.offsetHeight && r.top > innerHeight / 2) {
        pv.style.top = Math.max(4, r.top - pv.offsetHeight - 4) + 'px'
      } else {
        pv.style.top = (r.bottom + 4) + 'px'
      }
    }).catch(function () {})
  })
  tr.addEventListener('mouseleave', function () {
    pvHide = setTimeout(hidePv, 150)
  })
})
// warm the peek cache so hovers are instant (4 in flight at a time)
var pvq = Array.prototype.map.call(
  document.querySelectorAll('#shares tr[data-p]'),
  function (tr) { return tr.getAttribute('data-p') })
var pvActive = 0
function pvPump() {
  while (pvq.length && pvActive < 4) {
    (function (u) {
      pvActive++
      peek(u).catch(function () {}).then(function () { pvActive--; pvPump() })
    })(pvq.shift())
  }
}
pvPump()
</script>`, { vsrc: JSON.stringify([sorted, cols]), poll: false })
  }

  // /_stats: numbers per owner for every signed-in user; ?m= picks the
  // metric that orders the rows and draws the bar
  if (key === '_stats') return activityPage(url, env, store, email!)

  // /_token: personal CLI token + setup, derived from the signed-in session
  if (key === '_token') return tokenPage(url, env, email!)
  if (key === '_device' || (key === 'cli' && hostKind(url, env) === 'app')) return approvePage(url, env, email!)

  // the collections page of old: the list's Collections filter
  if (key === '_collections') return Response.redirect(`${url.origin}/?view=collections`, 302)
  if (key.startsWith('_s/')) return sharePage(url, env, store, email!, key.slice('_s/'.length))

  // reserved namespace: /_own/... must not render or list (slug enumeration)
  if (key.startsWith('_')) return notFound()

  // One read gate for every path below: content, _peek, _zip, the
  // directory listing, the redirects and <slug>@<n>. A reader who may not
  // read the share gets the answer of a slug that does not exist.
  const access = await store.access(key.split('/')[0])
  if (access && !canRead(access, email)) return notFound()

  // /slug/_peek: the file list of the share (what its folder view shows),
  // for hover previews: the first entries; ?full: all of them, for the
  // preview's copy button
  if (key.endsWith('/_peek')) {
    const prefix = key.slice(0, -'_peek'.length)
    const names = await store.filesUnder(prefix)
    if (!names.length) return notFound()
    const paths = names.map((n) => n.slice(prefix.length))
    const more = paths.length - PEEK_FILES
    const text = url.searchParams.has('full') || more <= 0 ? paths.join('\n')
      : `${paths.slice(0, PEEK_FILES).join('\n')}\n… ${more} more`
    return new Response(JSON.stringify({ file: `${paths.length} file${paths.length === 1 ? '' : 's'}`, text }), {
      headers: { 'content-type': 'application/json', 'cache-control': 'private, no-cache' },
    })
  }

  // /slug/_zip: whole share as a zip (in-memory; KV caps files at 25MB)
  if (key.endsWith('/_zip')) {
    const prefix = key.slice(0, -'_zip'.length)
    const names = await store.filesUnder(prefix)
    if (!names.length) return notFound()
    const files: Record<string, Uint8Array> = {}
    for (const n of names) {
      files[n.slice(prefix.length)] = new Uint8Array((await store.getBytes(n))!)
    }
    const base = prefix.replace(/\/$/, '').split('/').pop()
    return new Response(zipSync(files), {
      headers: {
        'content-type': 'application/zip',
        'content-disposition': `attachment; filename="${base}.zip"`,
        'cache-control': 'private, no-cache',
      },
    })
  }

  // HEAD of a file, or of a directory with an index page: the fingerprint
  // of the file in `etag`, with no file read and no render. The
  // auto-refresh poll of rendered pages asks this every 15 s per open tab.
  if (head) {
    for (const cand of key.endsWith('/') ? INDEX_PAGES.map((n) => key + n) : [key]) {
      const tag = await store.fingerprint(cand)
      if (tag) return new Response(null, { headers: { etag: `"${tag}"`, 'cache-control': 'private, no-cache' } })
    }
  }

  const info = infoLink(url, env, store, key.split('/')[0], framed)
  const panel = access ? panelLink(url, env, store, key.split('/')[0], email, framed) : undefined
  // a raw HTML file gets the comment client only on a document navigation:
  // a fetch() of the file by script of a share gets its bytes
  const raw = panel && opened ? () => rawComments(url, store, key.split('/')[0]) : undefined

  if (key.endsWith('/')) {
    for (const cand of INDEX_PAGES.map((n) => key + n)) {
      const hit = await render(cand, env, store, accept, info, panel, raw)
      if (hit) return hit
    }
    const names = await store.filesUnder(key)
    if (!names.length) return notFound()
    // one file -> skip the listing, land on the file itself
    if (names.length === 1) return Response.redirect(`${url.origin}/${encodeURI(names[0])}`, 302)
    const items = names.map(
      (n) => `<li><a href="/${esc(n)}">${esc(n.slice(key.length))}</a></li>`,
    )
    return page(key, `<h1>${esc(key.replace(/\/$/, ''))}</h1><ul>${items.join('')}</ul>
<p><a href="/${esc(key)}_zip">download all (.zip)</a></p>`, { slug: !env.PUBLIC && key.split('/')[0], info })
  }

  const hit = await render(key, env, store, accept, info, panel, raw)
  if (hit) return hit

  // /name -> /name/ when the share exists. Manifest get only, no lazy heal:
  // this path sees every 404 typo, and heals cost a list() each.
  if (await store.manifest(key, { heal: false })) {
    return Response.redirect(`${url.origin}/${key}/`, 302)
  }
  // subdirectory inside a share (/slug/receipts): redirect to /slug/receipts/
  // when the slug's manifest has files under that prefix
  const top = key.split('/')[0]
  if (top !== key) {
    const man = await store.manifest(top, { heal: false })
    if (man?.files.some((f) => f.startsWith(`${key.slice(top.length + 1)}/`))) {
      return Response.redirect(`${url.origin}/${encodeURI(key)}/`, 302)
    }
  }
  return notFound()
}

const METRICS = {
  views: 'Views', viewers: 'Viewers', shares: 'Shares', files: 'Files', pushes: 'Pushes', comments: 'Comments',
} as const
type Metric = keyof typeof METRICS

// The activity page. Private shares and the owner's own views and
// comments do not count (see QueryStore.activity). The KV store has
// only shares, files and pushes.
async function activityPage(url: URL, env: Env, store: ShareStore, email: string) {
  let rows: Partial<OwnerActivity>[]
  let totals = ''
  let metrics: Metric[]
  if (isQueryStore(store)) {
    const a = await store.activity()
    rows = a.owners
    metrics = Object.keys(METRICS) as Metric[]
    const n = (v: number, one: string, many = `${one}s`) => `<span><b>${v}</b> ${v === 1 ? one : many}</span>`
    totals = `<p class="sub tot">${n(a.totals.shares, 'share')}${n(a.totals.views, 'view')}${
      n(a.totals.viewers, 'viewer')}${n(a.totals.publishers, 'person published in the last 7 days', 'people published in the last 7 days')}</p>`
  } else {
    const pushes = await store.pushes()
    const by = new Map<string, Partial<OwnerActivity>>()
    const row = (o: string) => by.get(o) || by.set(o, { owner: o, shares: 0, files: 0, pushes: pushes[o] || 0 }).get(o)!
    for (const s of (await store.shares()).values()) {
      const b = row(s.o || env.ADMIN_EMAIL)
      b.shares!++; b.files! += s.n
    }
    Object.keys(pushes).forEach(row)
    rows = [...by.values()]
    metrics = ['shares', 'files', 'pushes']
  }
  const asked = url.searchParams.get('m') as Metric
  const m = metrics.includes(asked) ? asked : metrics[0]
  const val = (r: Partial<OwnerActivity>, k: Metric) => r[k] ?? 0
  rows.sort((a, b) => val(b, m) - val(a, m) || (a.owner! < b.owner! ? -1 : 1))
  const max = Math.max(1, ...rows.map((r) => val(r, m)))
  const bar = (v: number) => '█'.repeat(v && Math.max(1, Math.round(v / max * 30)))
  const rest = metrics.filter((k) => k !== m)
  const seg = metrics.map((k) => `<a href="/_stats?m=${k}"${k === m ? ' class="on" aria-current="true"' : ''}>${METRICS[k]}</a>`).join('')
  return page('Activity', `${STYLE}<style>
  .tot{display:flex;flex-wrap:wrap;gap:.25rem 1.1rem}
  .tot b{color:var(--fg);font-variant-numeric:tabular-nums}
  .app td.bar{color:var(--link);white-space:nowrap}
</style><div class="app">${nav(email, 'activity')}
<div class="hd"><h1>Activity</h1><div class="scope" role="group" aria-label="Metric">${seg}</div></div>${totals}
<div class="scroll"><table class="auto"><tr><th>Owner</th><th class="r">${METRICS[m]}</th><th></th>${
  rest.map((k) => `<th class="r"><a href="/_stats?m=${k}">${METRICS[k]}</a></th>`).join('')}</tr>${rows.map((r) =>
  `<tr><td>${person(r.owner!)}</td><td class="r">${val(r, m)}</td><td class="bar">${bar(val(r, m))}</td>${
    rest.map((k) => `<td class="r">${val(r, k)}</td>`).join('')}</tr>`).join('')}</table></div>
<p><small>${isQueryStore(store)
  ? 'Private shares do not count, and owners\' own views and comments do not count. Reloads of a share within 30 minutes count as one view.'
  : 'Pushes are counted since the counter was added.'}</small></p></div>`, { poll: false })
}
