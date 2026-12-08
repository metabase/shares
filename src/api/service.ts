// Bearer endpoints for service tokens: agents and CI. Deny by
// default: a service token reaches only the routes below, and only for
// collections that its scopes match. A share is in scope when its
// collection is; a share without a collection never is, except for reads
// with "read:org" (ORG_SCOPE). Shapes: api-types.ts.

import type { Env } from '../env'
import type { WhoAmI } from '../api-types'
import { baseSlug, canRead, isQueryStore, pinned, StoreError } from '../store'
import type { CommitFile, QueryStore, ShareAttrs, ShareInfo, ShareStore } from '../store'
import type { ServiceCaller } from '../tokens'
import { revokeServiceToken } from '../tokens'
import { badSlug, publishResponse } from './cli'
import { checksApi } from './checks'
import { commentsApi } from './comments'

type Access = 'read' | 'write'

// Read of every share that is not private, with or without a collection:
// for company tools that index what people share. It is not a collection
// scope, so no token reads or writes a collection "org" with it.
export const ORG_SCOPE = 'read:org'

// "write:metareview/*" matches write and read of metareview/run-1
export function allows(scopes: string[], access: Access, collection: string | null | undefined) {
  if (!collection) return false
  return scopes.some((s) => {
    if (s === ORG_SCOPE) return false
    const i = s.indexOf(':')
    const kind = s.slice(0, i)
    if (kind !== 'write' && kind !== access) return false
    const pat = s.slice(i + 1)
    return pat.endsWith('*') ? collection.startsWith(pat.slice(0, -1)) : collection === pat
  })
}

const error = (status: number, message: string) => Response.json({ error: message }, { status })
const lines = (xs: string[]) => new Response(xs.join('\n') + (xs.length ? '\n' : ''))
const outOfScope = () => error(403, 'out of token scope')

// A service token makes private or org shares, never public ones
function checkVisibility(a: ShareAttrs) {
  if (a?.visibility === 'public') throw new StoreError(403, 'a service token cannot make a share public')
}

async function body<T>(req: Request) {
  try { return await req.json() as T } catch { throw new StoreError(400, 'bad json') }
}

export async function serviceApi(req: Request, url: URL, env: Env, store: ShareStore, who: ServiceCaller): Promise<Response> {
  if (!isQueryStore(store)) return error(501, 'not supported')
  try {
    return await dispatch(req, url, env, store, who)
  } catch (e) {
    if (e instanceof StoreError) return error(e.status, e.message)
    throw e
  }
}

// the D1+R2 store: it has the versioned publish methods too
async function dispatch(req: Request, url: URL, env: Env, store: ShareStore & QueryStore,
  who: ServiceCaller): Promise<Response> {
  const can = (access: Access, collection: string | null | undefined) => allows(who.scopes, access, collection)
  // The token reads as who.email: its own private shares (those it made
  // for itself), never the private shares of a person.
  const viewer = who.email
  // the share, or null when it does not exist or the token may not read it
  const readable = async (slug: string): Promise<ShareInfo | null> => {
    const s = await store.share(slug)
    return s && canRead(s, viewer) ? s : null
  }
  const readsOrg = who.scopes.includes(ORG_SCOPE)
  // a share is in scope when the token can read it and its collection
  // matches, or, for a read with read:org, when it is not private
  const inScope = (access: Access, s: ShareInfo | null) =>
    !!s && (can(access, s.collection) || (access === 'read' && readsOrg && s.visibility !== 'private'))
  // a version read path is in scope when its share is
  const shareIn = async (access: Access, top: string) => inScope(access, await readable(baseSlug(top)))
  const key = decodeURIComponent(url.pathname.slice(1))
  const get = req.method === 'GET'

  if (key === '_api/whoami' && get) {
    return Response.json({
      kind: 'service', email: who.email, admin: false, token: who.id, agent: who.agent, scopes: who.scopes,
    } satisfies WhoAmI)
  }
  if (key === '_api/tokens/current' && req.method === 'DELETE') {
    await revokeServiceToken(env, who.agent, who.id)
    return Response.json({ revoked: who.id })
  }

  // blobs are content addressed: an upload changes no share
  if (key === '_blobs/missing' && req.method === 'POST') {
    return lines(await store.missingBlobs!((await req.text()).split('\n').map((s) => s.trim()).filter(Boolean)))
  }
  if (key.startsWith('_blobs/') && req.method === 'PUT') {
    await store.putBlob!(key.slice('_blobs/'.length), await req.arrayBuffer())
    return new Response('ok\n')
  }

  // the new collection and, for an existing share, its current one must
  // be in write scope
  if (key.startsWith('_publish/') && req.method === 'POST') {
    const top = key.slice('_publish/'.length).replace(/\/$/, '')
    if (badSlug(top)) return error(400, 'bad slug')
    const b = await body<{ files?: CommitFile[]; message?: string } & ShareAttrs>(req)
    if (!Array.isArray(b.files)) return error(400, 'files missing')
    checkVisibility(b)
    // a share without a live version can still have an owner
    const a = await store.access(top)
    if (a && !canRead(a, viewer)) return error(404, 'not found')
    const share = await store.share(top)
    const collection = b.collection === undefined ? share?.collection : b.collection
    if (!can('write', collection) || (share && !can('write', share.collection))) return outOfScope()
    const { title, meta, visibility, listed } = b
    if (listed !== undefined && a && a.owner !== viewer) return error(403, 'only the owner sets listed')
    const version = await store.commit!(top, b.files, who.agent, b.message, { title, collection, meta, visibility, listed }, who.email)
    return Response.json(publishResponse(url, env, top, version))
  }

  if (key === '_api/collections' && get) {
    return Response.json((await store.collections(url.searchParams.get('prefix') ?? '', viewer)).filter((c) => can('read', c.slug)))
  }
  if (key.startsWith('_api/collections/')) {
    const slug = key.slice('_api/collections/'.length)
    if (get) {
      if (!can('read', slug)) return outOfScope()
      const c = await store.collection(slug, viewer)
      return c ? Response.json(c) : error(404, 'not found')
    }
    if (req.method !== 'PUT' && req.method !== 'DELETE') return error(405, 'method not allowed')
    if (!can('write', slug)) return outOfScope()
    // a private collection that this token cannot read: refused without its owner
    const c = await store.collection(slug, viewer)
    if (!c && await store.collectionOwner(slug)) return error(403, 'not your collection')
    if (req.method === 'DELETE') {
      if (!c) return error(404, 'not found')
      const deleted = await store.deleteCollection(slug, who.agent, { viewer, mode: 'readable' })
      return deleted ? Response.json({ deleted: slug }) : error(404, 'not found')
    }
    return Response.json(await store.putCollection(slug, await body(req), who.email))
  }

  if (key === '_api/shares' && get) {
    const q = url.searchParams
    const collection = q.get('collection')
    const inCollection = can('read', collection)
    if (!inCollection && !readsOrg) return outOfScope()
    const limit = Number(q.get('limit') ?? 100)
    const before = q.has('before') ? Number(q.get('before')) : undefined
    if (!Number.isInteger(limit) || limit < 1 || limit > 1000) return error(400, 'bad limit: 1 to 1000')
    if (before !== undefined && !Number.isFinite(before)) return error(400, 'bad before')
    const meta: Record<string, string> = {}
    for (const [k, v] of q) if (k.startsWith('meta.')) meta[k.slice('meta.'.length)] = v
    // with read:org only, no private share, also not the token's own
    return Response.json(await store.queryShares({
      collection: collection ?? undefined, owner: q.get('owner') ?? undefined, meta,
      viewer: inCollection ? viewer : null, limit, before,
    }))
  }
  if (key.startsWith('_api/shares/')) {
    const [slug, sub, ...extra] = key.slice('_api/shares/'.length).split('/')
    const comments = sub === 'comments' && extra.length <= 1
    if ((extra.length && !comments) || !slug || slug.startsWith('_')) return error(404, 'not found')
    const share = await readable(slug)
    if (!share || !inScope('read', share)) return outOfScope()
    // the token comments as agent:<name>. It deletes the comments of
    // others only on a share that it owns.
    if (comments) {
      const write = can('write', share.collection)
      return commentsApi(req, url, store, slug, extra[0],
        { author: who.agent, write, deleteAny: write && share.owner === viewer })
    }
    if (sub === 'checks') return checksApi(req, url, store, slug, { author: who.agent, write: can('write', share.collection) })
    if (sub === undefined && req.method === 'POST') {
      const attrs = await body<ShareAttrs>(req)
      if (!can('write', share.collection)
        || (attrs.collection !== undefined && !can('write', attrs.collection))) return outOfScope()
      checkVisibility(attrs)
      // only the owner changes who can read or find a share
      if (attrs.visibility !== undefined && share.owner !== viewer) return error(403, 'only the owner sets the visibility')
      if (attrs.listed !== undefined && share.owner !== viewer) return error(403, 'only the owner sets listed')
      await store.setAttrs(slug, attrs, who.agent)
      return Response.json(await store.share(slug))
    }
    if (!get) return error(405, 'method not allowed')
    if (sub === undefined) return Response.json(share)
    if (sub === 'versions') return Response.json(await store.versions(slug))
    if (sub === 'manifest') {
      const v = url.searchParams.get('version')
      if (v !== null && !/^[1-9][0-9]*$/.test(v)) return error(400, 'bad version')
      const m = await store.shareManifest(slug, v === null ? undefined : Number(v))
      return m ? Response.json(m) : error(404, 'not found')
    }
    return error(404, 'not found')
  }

  // `share ls`, `share cat`, `share download` of an in-scope share
  if (key === '_list' && get) {
    const prefix = url.searchParams.get('prefix') ?? ''
    const top = prefix.replace(/\/.*$/, '')
    if (!top || top.startsWith('_') || !prefix.startsWith(`${top}/`)) return outOfScope()
    if (!await shareIn('read', top)) return outOfScope()
    return lines(await store.filesUnder(prefix))
  }
  if (key.startsWith('_')) return outOfScope()
  const top = key.replace(/\/.*$/, '')
  if (get && key.includes('/') && !key.endsWith('/_views')) {
    if (!await shareIn('read', top)) return outOfScope()
    const b = await store.getStream(key)
    return b === null ? new Response('not found', { status: 404 }) : new Response(b)
  }
  // DELETE /<slug>/ removes the whole share
  if (req.method === 'DELETE' && key === `${top}/` && !pinned(top)) {
    if (!await shareIn('write', top)) return outOfScope()
    return new Response(`deleted ${await store.deleteShare(top)}\n`)
  }
  return outOfScope()
}
