// The shared checkbox state of a share, for the JSON API of users (json.ts)
// and of service tokens (service.ts). The caller has checked that the share
// exists and that the reader can read it. Shapes: api-types.ts.

import type { CheckSet } from '../api-types'
import { StoreError } from '../store'
import type { QueryStore } from '../store'

const error = (status: number, message: string) => Response.json({ error: message }, { status })

// who: the reader that changes a box (an email, or agent:<name>); write:
// false for a service token without write scope on the share
export async function checksApi(req: Request, url: URL, store: QueryStore, slug: string,
  who: { author: string; write: boolean }): Promise<Response> {
  if (req.method === 'GET') return Response.json(await store.checks(slug, url.searchParams.get('path') ?? undefined))
  if (req.method !== 'POST') return error(405, 'method not allowed')
  if (!who.write) return error(403, 'out of token scope')
  let c: CheckSet
  try { c = await req.json() as CheckSet } catch { throw new StoreError(400, 'bad json') }
  return Response.json(await store.setCheck(slug, c, who.author))
}
