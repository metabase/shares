// Comment threads of a share, for the JSON API of users (json.ts) and of
// service tokens (service.ts). The caller has checked that the share exists
// and that the reader can read it. Shapes: api-types.ts.

import type { CommentCreate, CommentUpdate } from '../api-types'
import { StoreError } from '../store'
import type { QueryStore } from '../store'

export interface CommentCaller {
  // the author of new comments: an email, or agent:<name>
  author: string
  // false: reads only (a service token without write scope on the share)
  write: boolean
  // deletes the comments of other authors: the share owner and admins
  deleteAny: boolean
}

const error = (status: number, message: string) => Response.json({ error: message }, { status })

async function body<T>(req: Request) {
  try { return await req.json() as T } catch { throw new StoreError(400, 'bad json') }
}

// id: the comment of /comments/<id>; undefined for /comments
export async function commentsApi(req: Request, url: URL, store: QueryStore, slug: string, id: string | undefined,
  who: CommentCaller): Promise<Response> {
  if (req.method === 'GET') {
    if (id !== undefined) return error(405, 'method not allowed')
    const q = url.searchParams
    return Response.json(await store.comments(slug, { path: q.get('path') ?? undefined, open: q.get('open') === '1' }))
  }
  if (!who.write) return error(403, 'out of token scope')
  if (id === undefined) {
    if (req.method !== 'POST') return error(405, 'method not allowed')
    return Response.json(await store.addComment(slug, await body<CommentCreate>(req), who.author))
  }

  const c = await store.comment(slug, id)
  if (!c) return error(404, 'not found')
  if (req.method === 'DELETE') {
    if (c.deleted) return error(404, 'not found')
    if (c.author !== who.author && !who.deleteAny) return error(403, `written by ${c.author}`)
    await store.deleteComment(slug, id, who.author)
    return Response.json({ deleted: id })
  }
  if (req.method !== 'POST') return error(405, 'method not allowed')
  const u = await body<CommentUpdate>(req)
  const edit = u?.body !== undefined
  const resolve = u?.resolved !== undefined
  if (!edit && !resolve) return error(400, 'nothing to change: body or resolved')
  if (resolve && typeof u.resolved !== 'boolean') return error(400, 'bad resolved: true or false')
  // A deleted comment has no text to edit. The store decides if it is
  // still a thread that can be resolved: a root with a live reply.
  if (edit && c.deleted) return error(404, 'not found')
  if (edit && c.author !== who.author) return error(403, `written by ${c.author}`)
  let out = c
  if (edit) out = await store.editComment(slug, id, u.body!)
  if (resolve) out = await store.resolveComment(slug, id, u.resolved ? who.author : null)
  return Response.json(out)
}
