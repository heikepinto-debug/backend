// ============================================================
// Loja online (v128) — a chave da loja e a API que o site da loja lê
//
// Pedido do dono (7 e 11 Dez 2026): o stock da loja online é o mesmo da
// oficina; os artigos, os preços, as quantidades e as fotografias vivem no
// OficinaHub e o site da loja lê-os daqui. A loja vende por encomenda só os
// artigos que o dono marcar.
//
// Contrato com quem faz o site: oficinahub/api-de-stock-para-a-loja.md, nos
// documentos do projecto. Esta versão serve os ARTIGOS; as encomendas chegam
// no pacote seguinte.
//
// QUEM ENTRA
//   /api/v1/shop-admin/*   o dono (shop:manage): ver o estado e criar a chave
//   /api/v1/shop/*         o SERVIDOR da loja, com a chave da oficina
//                          (Authorization: Bearer ohs_…), nunca uma pessoa
//
// O QUE NUNCA SAI PELA API DA LOJA: o custo, a localização na oficina, as
// notas internas, e qualquer artigo que o dono não tenha posto «na loja».
// A chave não se guarda (só o resumo) e mostra-se uma única vez, ao criá-la.
// ============================================================
import { FastifyInstance } from 'fastify'
import { sql, withTenant, audit, can } from '../lib/core.js'
import { n2, n3, normSku } from '../lib/stock.js'
import { fotosDosArtigos, FotoDeArtigo, novaChave, resumoDaChave, pareceChave } from '../lib/loja.js'
import { PACOTE } from '../lib/pacote.js'

function guard(perm: string) {
  return async (req: any, reply: any) => {
    try { await req.jwtVerify() } catch { return reply.code(401).send({ error: 'Não autenticado' }) }
    if (!can(req.user.perms, perm)) return reply.code(403).send({ error: 'Sem permissão', needed: perm })
  }
}

// Pedidos por minuto que cada chave pode fazer (o contrato diz 60).
export const LIMITE_DA_LOJA = Math.max(1, Number(process.env.SHOP_RATE_PER_MINUTE) || 60)
const POR_PAGINA = 100

// ── O dono: estado da loja e a chave ────────────────────────
export async function shopAdminRoutes(app: FastifyInstance) {

  app.get('/shop-admin', { preHandler: [guard('shop:manage')] }, async (req: any) => {
    const tid = req.user.tid
    return withTenant(tid, async (tx) => {
      const [k] = await tx`select hint, created_at, last_used_at from shop_api_keys where tenant_id = ${tid} and revoked_at is null`
      const [c] = await tx`
        select count(*) filter (where i.shop)::int as na_loja,
               count(*) filter (where i.shop and i.active and i.sale_price > 0)::int as a_venda,
               count(*) filter (where i.shop and i.active and (i.sale_price is null or i.sale_price <= 0))::int as sem_preco,
               count(*) filter (where i.shop and not i.active)::int as desactivados,
               count(*) filter (where i.shop and i.active and i.sale_price > 0 and i.shop_backorder)::int as por_encomenda,
               count(*) filter (where i.shop and i.active and i.sale_price > 0 and not i.shop_backorder and coalesce(m.q, 0) <= 0)::int as esgotados,
               count(*) filter (where i.shop and i.active and not exists
                 (select 1 from stock_item_photos p where p.tenant_id = ${tid} and p.item_id = i.id))::int as sem_foto
        from stock_items i
        left join lateral (select sum(qty) as q from stock_moves where tenant_id = ${tid} and item_id = i.id) m on true
        where i.tenant_id = ${tid}`
      return {
        key: k ? { hint: k.hint, createdAt: k.created_at, lastUsedAt: k.last_used_at } : null,
        counts: { shop: c?.na_loja || 0, forSale: c?.a_venda || 0, noPrice: c?.sem_preco || 0, inactive: c?.desactivados || 0,
                  backorder: c?.por_encomenda || 0, soldOut: c?.esgotados || 0, noPhoto: c?.sem_foto || 0 },
        path: '/api/v1/shop', limitPerMinute: LIMITE_DA_LOJA,
      }
    })
  })

  // Criar a chave. Se já havia uma, deixa de funcionar NESTE momento: só há uma chave activa por oficina.
  // É a única resposta em que a chave aparece; não fica guardada em lado nenhum (nem no registo de quem mexeu).
  app.post('/shop-admin/key', { preHandler: [guard('shop:manage')] }, async (req: any, reply) => {
    const tid = req.user.tid, chave = novaChave(), hint = chave.slice(-4)
    const r = await withTenant(tid, async (tx) => {
      const velhas = await tx`update shop_api_keys set revoked_at = now() where tenant_id = ${tid} and revoked_at is null returning id`
      const [n] = await tx`insert into shop_api_keys (tenant_id, key_hash, hint, created_by)
                           values (${tid}, ${resumoDaChave(chave)}, ${hint}, ${req.user.sub}) returning created_at`
      await audit(tx, tid, req.user.sub, 'shop.key_create', 'tenant', tid, { substituiu: velhas.length > 0 })
      return { createdAt: n.created_at, replaced: velhas.length > 0 }
    })
    reply.header('Cache-Control', 'no-store')
    return reply.code(201).send({ ok: true, key: chave, hint, ...r })
  })

  // Anular a chave: a loja deixa de conseguir ler seja o que for até haver uma chave nova.
  app.delete('/shop-admin/key', { preHandler: [guard('shop:manage')] }, async (req: any, reply) => {
    const tid = req.user.tid
    return withTenant(tid, async (tx) => {
      const velhas = await tx`update shop_api_keys set revoked_at = now() where tenant_id = ${tid} and revoked_at is null returning id`
      if (velhas.length) await audit(tx, tid, req.user.sub, 'shop.key_revoke', 'tenant', tid, {})
      return reply.send({ ok: true, revoked: velhas.length > 0 })
    })
  })
}

// ── O servidor da loja ──────────────────────────────────────
// Erros sempre no formato do contrato: { error: 'codigo', message: 'texto em português' }.
const janelas = new Map<string, { t0: number; n: number }>()      // pedidos de cada chave no minuto que corre
const usada = new Map<string, number>()                            // última vez que se anotou o uso de cada chave
function esperar(keyId: string): number {
  const agora = Date.now(), j = janelas.get(keyId)
  if (!j || agora - j.t0 >= 60_000) { janelas.set(keyId, { t0: agora, n: 1 }); return 0 }
  if (j.n >= LIMITE_DA_LOJA) return Math.max(1, Math.ceil((j.t0 + 60_000 - agora) / 1000))
  j.n++
  return 0
}

// Um artigo como a loja o recebe. Só o que é para o público.
function paraLoja(r: any, iva: number, fotos: FotoDeArtigo[]) {
  const aVenda = !!r.shop && !!r.active && Number(r.sale_price) > 0
  return {
    sku: r.sku, name: r.name, brand: r.brand ?? null, category: r.category ?? null, description: r.description ?? null, unit: r.unit,
    price: r.sale_price != null ? n2(r.sale_price) : null, vatRate: iva,
    available: Math.max(0, n3(r.qty)),
    backorder: aVenda && !!r.shop_backorder,
    leadDays: aVenda && r.shop_backorder ? (r.shop_lead_days ?? null) : null,
    active: aVenda,
    images: fotos.map(f => ({ url: f.url, thumbUrl: f.thumbUrl, width: f.width, height: f.height })),
    updatedAt: new Date(r.changed_at).toISOString(),
  }
}

export async function shopApiRoutes(app: FastifyInstance) {
  const erro = (reply: any, code: number, error: string, message: string, extra: Record<string, unknown> = {}) =>
    reply.code(code).send({ error, message, ...extra })

  app.setNotFoundHandler((_req: any, reply: any) => erro(reply, 404, 'not_found', 'Esse endereço não existe na API da loja.'))
  app.setErrorHandler(async (error: any, req: any, reply: any) => {
    const status = error?.statusCode && error.statusCode >= 400 ? error.statusCode : 500
    if (status === 429) return erro(reply, 429, 'rate_limited', 'Pedidos a mais. Espera um pouco e tenta outra vez.')
    if (status >= 500) {
      app.log.error(error)
      try {
        await sql`insert into error_logs (tenant_id, user_id, method, route, status_code, message, error_code, app_version)
                  values (${req.loja?.tid || null}, ${null}, ${req.method || null}, ${(req.url || '').split('?')[0] || null},
                          ${status}, ${String(error?.message || '').slice(0, 500)}, ${error?.code || null}, ${'loja'})`
      } catch { /* o registo do erro nunca pode estragar a resposta */ }
      return erro(reply, 500, 'server_error', 'Erro do servidor. Tenta outra vez daqui a pouco.')
    }
    return erro(reply, status, 'bad_request', 'Pedido inválido.')
  })

  // A chave da oficina vai em todos os pedidos. Diz de que oficina é a loja — e só dessa.
  const loja = async (req: any, reply: any) => {
    const h = String(req.headers.authorization || '')
    const k = h.startsWith('Bearer ') ? h.slice(7).trim() : ''
    if (!pareceChave(k)) return erro(reply, 401, 'unauthorized', 'Chave da loja em falta ou errada.')
    const [r] = await sql`
      select k.id, k.tenant_id from shop_api_keys k join tenants t on t.id = k.tenant_id
      where k.key_hash = ${resumoDaChave(k)} and k.revoked_at is null and t.active`
    if (!r) return erro(reply, 401, 'unauthorized', 'Chave da loja em falta ou errada.')
    const espera = esperar(r.id)
    if (espera) {
      reply.header('Retry-After', String(espera))
      return erro(reply, 429, 'rate_limited', `Pedidos a mais: são ${LIMITE_DA_LOJA} por minuto. Tenta outra vez daqui a ${espera} s.`)
    }
    req.loja = { tid: r.tenant_id as string, keyId: r.id as string }
    if (Date.now() - (usada.get(r.id) || 0) > 60_000) {              // anota o uso, no máximo de minuto a minuto
      usada.set(r.id, Date.now())
      sql`update shop_api_keys set last_used_at = now() where id = ${r.id}`.catch(() => {})
    }
  }

  // Está tudo ligado? Serve para a loja experimentar a chave.
  const estado = async (req: any) => {
    const tid = req.loja.tid
    return withTenant(tid, async (tx) => {
      const [t] = await tx`select name, vat_rate from tenants where id = ${tid}`
      const [c] = await tx`select count(*)::int as n from stock_items where tenant_id = ${tid} and shop and active and sale_price > 0`
      return { ok: true, workshop: t?.name || null, vatRate: Number(t?.vat_rate || 0), items: c?.n || 0, currency: 'MZN', pacote: PACOTE }
    })
  }
  app.get('/', { preHandler: [loja] }, estado)
  app.get('/status', { preHandler: [loja] }, estado)

  // Os artigos que o dono pôs «na loja online».
  //   sem `since`  os que estão à venda agora (a loja refaz o catálogo a partir daqui)
  //   com `since`  só os que mudaram desde então — preço, quantidade, fotografias, dados — incluindo os que
  //                DEIXARAM de se vender (vêm com active:false, para a loja os esconder)
  // `serverTime` vem com uns segundos de margem: a loja usa-o tal e qual como `since` do pedido seguinte.
  app.get('/items', { preHandler: [loja] }, async (req: any, reply: any) => {
    const tid = req.loja.tid, qs = req.query || {}
    let desde: Date | null = null
    if (qs.since != null && String(qs.since) !== '') {
      desde = new Date(String(qs.since))
      if (Number.isNaN(desde.getTime())) return erro(reply, 400, 'bad_request', 'O parâmetro since tem de ser uma data ISO, por exemplo 2026-12-11T10:00:00Z.')
    }
    const pagina = qs.page == null || String(qs.page) === '' ? 1 : Number(qs.page)
    if (!Number.isInteger(pagina) || pagina < 1 || pagina > 100000) return erro(reply, 400, 'bad_request', 'O parâmetro page é um número inteiro, a começar em 1.')
    return withTenant(tid, async (tx) => {
      const [t] = await tx`select vat_rate, now() - interval '10 seconds' as agora from tenants where id = ${tid}`
      const rows = await tx`
        select i.id, i.sku, i.name, i.brand, i.category, i.description, i.unit, i.sale_price, i.active, i.shop, i.shop_backorder, i.shop_lead_days,
               coalesce(m.q, 0) as qty, greatest(i.updated_at, coalesce(m.ultimo, i.updated_at)) as changed_at
        from stock_items i
        left join lateral (select sum(qty) as q, max(created_at) as ultimo from stock_moves where tenant_id = ${tid} and item_id = i.id) m on true
        where i.tenant_id = ${tid}
          and ${desde
            ? tx`(i.shop or i.shop_off_at >= ${desde}) and greatest(i.updated_at, coalesce(m.ultimo, i.updated_at)) >= ${desde}`
            : tx`i.shop and i.active and i.sale_price > 0`}
        order by i.sku_norm
        limit ${POR_PAGINA + 1} offset ${(pagina - 1) * POR_PAGINA}`
      const estes = rows.slice(0, POR_PAGINA)
      const fotos = await fotosDosArtigos(tx, tid, estes.map((r: any) => r.id))
      const iva = Number(t?.vat_rate || 0)
      return { items: estes.map((r: any) => paraLoja(r, iva, fotos.get(r.id) || [])), nextPage: rows.length > POR_PAGINA ? pagina + 1 : null,
               serverTime: new Date(t.agora).toISOString() }
    })
  })

  // Um artigo, com a quantidade do momento. A referência compara-se como sempre (só letras e números), por isso
  // «FB928%2F20», «FB928/20» e «FB92820» chegam ao mesmo artigo. Um artigo que não está na loja não existe para a loja.
  app.get('/items/*', { preHandler: [loja] }, async (req: any, reply: any) => {
    const tid = req.loja.tid
    let pedido = String(req.params['*'] || '')
    try { pedido = decodeURIComponent(pedido) } catch { /* fica como veio */ }
    const ref = normSku(pedido)
    if (!ref) return erro(reply, 404, 'not_found', 'Artigo não encontrado.')
    return withTenant(tid, async (tx) => {
      const [r] = await tx`
        select i.id, i.sku, i.name, i.brand, i.category, i.description, i.unit, i.sale_price, i.active, i.shop, i.shop_backorder, i.shop_lead_days,
               coalesce(m.q, 0) as qty, greatest(i.updated_at, coalesce(m.ultimo, i.updated_at)) as changed_at
        from stock_items i
        left join lateral (select sum(qty) as q, max(created_at) as ultimo from stock_moves where tenant_id = ${tid} and item_id = i.id) m on true
        where i.tenant_id = ${tid} and i.sku_norm = ${ref} and i.shop`
      if (!r) return erro(reply, 404, 'not_found', 'Artigo não encontrado.')
      const [t] = await tx`select vat_rate from tenants where id = ${tid}`
      const fotos = await fotosDosArtigos(tx, tid, [r.id])
      return paraLoja(r, Number(t?.vat_rate || 0), fotos.get(r.id) || [])
    })
  })

  // As encomendas ainda não existem: diz-se isso com clareza, em vez de um «não encontrado» que parece um endereço errado.
  const aindaNao = async (_req: any, reply: any) =>
    erro(reply, 501, 'not_implemented', 'As encomendas ainda não estão disponíveis nesta versão do OficinaHub. Os artigos já se podem ler.')
  app.all('/orders', { preHandler: [loja] }, aindaNao)
  app.all('/orders/*', { preHandler: [loja] }, aindaNao)
}
