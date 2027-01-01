// ============================================================
// Stock — artigos, movimentos e peças no carro (v127)
//
// Pedido do dono (7 Dez 2026): o mesmo stock para a oficina e para a
// loja online; o gerente regista cada peça que tira do stock físico e
// para que carro, «para podermos fazer match de tudo que sai, para onde
// foi e se recebemos por aquilo».
//
// QUEM VÊ O QUÊ
//   stock:read      artigos, quantidades e PREÇO DE VENDA (o gerente)
//   stock:use       tirar e devolver peças para carros (o gerente)
//   stock:manage    criar e mudar artigos, dar entrada, contar, colar (o dono)
//                   e, desde o v128, o que vai para a loja online e as fotografias
//   pricing:manage  o CUSTO, o valor do stock e a lista do que saiu (o dono)
// O custo nunca sai numa resposta para quem não tem pricing:manage, nem
// vai para o registo de quem mexeu.
//
// A quantidade nunca se escreve: é a soma dos movimentos (stock_moves).
// ============================================================
import { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { randomUUID } from 'node:crypto'
import { withTenant, audit, can, supabase } from '../lib/core.js'
import { n2, n3, normSku, quantoHa, carroFechadoParaPecas, stockPorVer, padroes } from '../lib/stock.js'
import { pagamentoDoCarro } from './os.js'
import { SHOP_BUCKET, FOTOS_POR_ARTIGO, urlPublico, garantirEspacoDaLoja, fotosDosArtigos, apagarFicheirosDeFotos, referenciasDoFicheiro } from '../lib/loja.js'
import { seHouverEncomendas } from '../lib/encomendas.js'

function guard(perm: string) {
  return async (req: any, reply: any) => {
    try { await req.jwtVerify() } catch { return reply.code(401).send({ error: 'Não autenticado' }) }
    if (!can(req.user.perms, perm)) return reply.code(403).send({ error: 'Sem permissão', needed: perm })
  }
}

const dinheiro = z.number().min(0).max(99_999_999_999)
const quantidade = z.number().positive().max(9_999_999)
const txt = (max: number) => z.string().trim().max(max).nullable().optional()
const limpo = (v: any) => { const s = v == null ? '' : String(v).trim(); return s === '' ? null : s }
const numOuNull = (v: any) => (v == null ? null : Number(v))
const KIND_LABEL: Record<string, string> = { in: 'Chegou mercadoria', out_car: 'Saiu para um carro', return_car: 'Voltou de um carro', count: 'Contagem',
  out_shop: 'Vendida na loja online', return_shop: 'Voltou da loja online' }

// Um artigo como sai para o ecrã. O custo só vai para o dono.
function artigo(r: any, dono: boolean) {
  const o: any = { id: r.id, sku: r.sku, name: r.name, brand: r.brand, unit: r.unit, salePrice: numOuNull(r.sale_price),
                   location: r.location, notes: r.notes, active: r.active, qty: n3(r.qty),
                   shop: !!r.shop, shopBackorder: !!r.shop_backorder, shopLeadDays: r.shop_lead_days ?? null,
                   category: r.category ?? null, description: r.description ?? null, thumb: urlPublico(r.thumb) }
  if (dono) o.cost = numOuNull(r.cost)
  return o
}
// Cada palavra da procura tem de aparecer na referência (como escrita ou só letras e números), no nome, na marca ou na categoria.
// Sem olhar a acentos nem a maiúsculas: «oleo» encontra «Óleo» e «travao» encontra «travão», como na procura dos carros.
// (padroes() vive em lib/stock.ts: a API da loja procura da mesma maneira.)

// As categorias que a oficina já usou, para o formulário as sugerir (e não nascerem «Filtros» e «filtros»).
async function categoriasUsadas(tx: any, tid: string): Promise<string[]> {
  const rows = await tx`select category, count(*) as n from stock_items where tenant_id = ${tid} and category is not null group by category order by count(*) desc, lower(category) limit 60`
  return rows.map((r: any) => r.category)
}
const eJpeg = (b: Buffer) => b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff

export async function stockRoutes(app: FastifyInstance) {

  // ── Artigos: lista e procura ────────────────────────────────
  app.get('/stock/items', { preHandler: [guard('stock:read')] }, async (req: any) => {
    const tid = req.user.tid, dono = can(req.user.perms, 'pricing:manage'), gere = can(req.user.perms, 'stock:manage')
    const qs = req.query || {}
    const pat = padroes(String(qs.q || ''))
    const todos = gere && qs.all === '1'                          // os desactivados só os vê quem gere o stock
    const so = ['instock', 'zero', 'shop', 'shop_noprice', 'shop_nophoto'].includes(qs.only) ? qs.only : ''
    const limite = Math.min(Math.max(parseInt(String(qs.limit || '60'), 10) || 60, 1), 200)
    const desde = Math.max(parseInt(String(qs.offset || '0'), 10) || 0, 0)
    return withTenant(tid, async (tx) => {
      const rows = await tx`
        select i.id, i.sku, i.name, i.brand, i.unit, i.sale_price, i.cost, i.location, i.notes, i.active,
               i.shop, i.shop_backorder, i.shop_lead_days, i.category, coalesce(m.q, 0) as qty, f.p as thumb
        from stock_items i
        left join lateral (select sum(qty) as q from stock_moves where tenant_id = ${tid} and item_id = i.id) m on true
        left join lateral (select coalesce(thumb_path, path) as p from stock_item_photos
                           where tenant_id = ${tid} and item_id = i.id order by position, created_at, id limit 1) f on true
        where i.tenant_id = ${tid}
          ${todos ? tx`` : tx`and i.active = true`}
          ${pat.length ? tx`and unaccent(i.sku || ' ' || i.sku_norm || ' ' || i.name || ' ' || coalesce(i.brand, '') || ' ' || coalesce(i.category, '')) ilike all(select unaccent(p) from unnest(${pat}::text[]) p)` : tx``}
          ${so === 'instock' ? tx`and coalesce(m.q, 0) > 0` : so === 'zero' ? tx`and coalesce(m.q, 0) <= 0`
            : so === 'shop' ? tx`and i.shop` : so === 'shop_noprice' ? tx`and i.shop and (i.sale_price is null or i.sale_price <= 0)`
            : so === 'shop_nophoto' ? tx`and i.shop and f.p is null` : tx``}
        order by lower(i.name), i.sku
        limit ${limite + 1} offset ${desde}`
      const [t] = await tx`select vat_rate from tenants where id = ${tid}`
      const base = { items: rows.slice(0, limite).map((r: any) => artigo(r, dono)), more: rows.length > limite, vatRate: Number(t?.vat_rate || 0),
                     canManage: gere, canUse: can(req.user.perms, 'stock:use'), canCost: dono, canShop: can(req.user.perms, 'shop:manage') }
      // quem só procura (o «+ Peça» do carro, a página seguinte da lista) não precisa do resumo: poupa-se a conta do stock inteiro
      if (qs.nosum === '1') return base
      if (gere) (base as any).categories = await categoriasUsadas(tx, tid)
      const [s] = await tx`
        select count(*) filter (where i.active)::int as n,
               count(*) filter (where i.active and coalesce(m.q, 0) < 0)::int as negativos,
               count(*) filter (where i.active and i.sale_price is null)::int as sem_preco,
               coalesce(sum(greatest(coalesce(m.q, 0), 0) * coalesce(i.cost, 0)) filter (where i.active), 0) as valor,
               count(*) filter (where i.active and coalesce(m.q, 0) > 0 and i.cost is null)::int as sem_custo,
               count(*) filter (where i.active and i.shop)::int as na_loja
        from stock_items i
        left join lateral (select sum(qty) as q from stock_moves where tenant_id = ${tid} and item_id = i.id) m on true
        where i.tenant_id = ${tid}`
      const summary: any = { items: s?.n || 0, negatives: s?.negativos || 0, shop: s?.na_loja || 0 }
      if (dono) { summary.value = n2(s?.valor); summary.noCost = s?.sem_custo || 0; summary.noPrice = s?.sem_preco || 0; summary.parts = (await stockPorVer(tx, tid)).pecas }
      // (v133) as encomendas da loja online que estão em aberto, para quem trata delas (as de teste não contam)
      if (can(req.user.perms, 'stock:use')) {
        const [e] = await seHouverEncomendas(tx, (sp) => sp`
          select count(*) filter (where status = 'to_ship')::int as preparar, count(*) filter (where status = 'ready')::int as prontas,
                 count(*) filter (where status = 'shipped')::int as caminho, count(*) filter (where status = 'returning')::int as voltar,
                 (select count(*)::int from shop_orders where tenant_id = ${tid}) as todas
          from shop_orders where tenant_id = ${tid} and is_test = false`, [] as any[])
        if (e) summary.orders = { toShip: e.preparar, ready: e.prontas, shipped: e.caminho, returning: e.voltar, any: e.todas > 0 }
      }
      return { ...base, summary }
    })
  })

  // ── Um artigo, com os últimos movimentos ────────────────────
  app.get('/stock/items/:id', { preHandler: [guard('stock:read')] }, async (req: any, reply) => {
    const tid = req.user.tid, dono = can(req.user.perms, 'pricing:manage')
    return withTenant(tid, async (tx) => {
      const [r] = await tx`
        select i.*, coalesce((select sum(qty) from stock_moves where tenant_id = ${tid} and item_id = i.id), 0) as qty
        from stock_items i where i.id = ${req.params.id} and i.tenant_id = ${tid}`
      if (!r) return reply.code(404).send({ error: 'Artigo não encontrado' })
      const moves = await tx`
        select m.id, m.kind, m.qty, m.note, m.created_at, m.unit_cost, u.full_name as by_name,
               jo.id as jo_id, jo.number, v.plate
        from stock_moves m
        left join users u on u.id = m.created_by
        left join job_orders jo on jo.id = m.job_order_id
        left join vehicles v on v.id = jo.vehicle_id
        where m.tenant_id = ${tid} and m.item_id = ${r.id}
        order by m.created_at desc, m.id limit 60`
      // onde está agora: as linhas deste artigo em carros que ainda não saíram
      const emCarros = await tx`
        select jo.id as jo_id, jo.number, v.plate, sum(i.qty) as qty
        from job_service_items i join job_services s on s.id = i.job_service_id join job_orders jo on jo.id = s.job_order_id
        left join vehicles v on v.id = jo.vehicle_id
        where i.tenant_id = ${tid} and i.stock_item_id = ${r.id} and jo.status not in ('delivered', 'cancelled')
        group by jo.id, jo.number, v.plate order by jo.number`
      const [t] = await tx`select vat_rate from tenants where id = ${tid}`
      // (v133) o que está vendido na loja online e ainda não saiu da oficina: já não conta na quantidade (saiu do stock
      // ao ser encomendado), mas ainda está na prateleira — quem conta o stock tem de saber que não é para contar.
      const porSair: any[] = await seHouverEncomendas(tx, (sp) => sp`
        select o.id, o.reference, o.status, sum(l.qty) as qty
        from shop_order_lines l join shop_orders o on o.id = l.order_id
        where l.tenant_id = ${tid} and l.item_id = ${r.id} and o.is_test = false and o.status in ('to_ship', 'ready')
        group by o.id, o.reference, o.status, o.created_at order by o.created_at`, [] as any[])
      return {
        item: artigo(r, dono), vatRate: Number(t?.vat_rate || 0), canManage: can(req.user.perms, 'stock:manage'), canCost: dono,
        shopOrders: porSair.map((o: any) => ({ id: o.id, reference: o.reference, status: o.status, qty: n3(o.qty) })),
        photos: (await fotosDosArtigos(tx, tid, [r.id])).get(r.id) || [], maxPhotos: FOTOS_POR_ARTIGO,
        ...(can(req.user.perms, 'stock:manage') ? { categories: await categoriasUsadas(tx, tid) } : {}),
        moves: moves.map((m: any) => ({ id: m.id, kind: m.kind, label: KIND_LABEL[m.kind] || m.kind, qty: n3(m.qty), note: m.note, at: m.created_at, by: m.by_name,
          car: m.jo_id ? { id: m.jo_id, number: m.number, plate: m.plate } : null, ...(dono ? { unitCost: numOuNull(m.unit_cost) } : {}) })),
        onCars: emCarros.map((c: any) => ({ id: c.jo_id, number: c.number, plate: c.plate, qty: n3(c.qty) })),
      }
    })
  })

  // ── Criar um artigo (quem gere o stock) ─────────────────────
  const corpoArtigo = z.object({
    sku: z.string().trim().min(1).max(60), name: z.string().trim().min(1).max(160),
    brand: txt(80), unit: txt(12), salePrice: dinheiro.nullable().optional(), cost: dinheiro.nullable().optional(),
    location: txt(80), notes: txt(500), qty: z.number().min(0).max(9_999_999).nullable().optional(),
    // a loja online (v128)
    shop: z.boolean().optional(), shopBackorder: z.boolean().optional(),
    shopLeadDays: z.number().int().min(1).max(365).nullable().optional(), category: txt(80), description: txt(4000),
  })
  // o que dizer quando um dos campos da loja vem mal
  const recusaDaLoja = (e: z.ZodError): string | null => {
    const campos = e.issues.map(i => String(i.path[0]))
    if (campos.includes('shopLeadDays')) return 'O prazo de entrega é em dias inteiros, de 1 a 365.'
    if (campos.includes('description')) return 'A descrição é comprida demais (cabem 4000 letras).'
    if (campos.includes('category')) return 'A categoria é comprida demais (cabem 80 letras).'
    return null
  }
  app.post('/stock/items', { preHandler: [guard('stock:manage')] }, async (req: any, reply) => {
    const b = corpoArtigo.safeParse(req.body)
    if (!b.success) return reply.code(400).send({ error: recusaDaLoja(b.error) || 'O artigo precisa de referência e de nome. Os valores escrevem-se sem sinal de menos.' })
    const d = b.data, tid = req.user.tid, dono = can(req.user.perms, 'pricing:manage')
    if (!normSku(d.sku)) return reply.code(400).send({ error: 'A referência tem de ter pelo menos uma letra ou um número.' })
    return withTenant(tid, async (tx) => {
      const [ja] = await tx`select name from stock_items where tenant_id = ${tid} and sku_norm = ${normSku(d.sku)}`
      if (ja) return reply.code(409).send({ error: `Já existe um artigo com essa referência: ${ja.name}.` })
      const [r] = await tx`
        insert into stock_items (tenant_id, sku, name, brand, unit, sale_price, cost, location, notes, created_by,
                                 shop, shop_backorder, shop_lead_days, category, description)
        values (${tid}, ${d.sku}, ${d.name}, ${limpo(d.brand)}, ${limpo(d.unit) || 'un'}, ${d.salePrice ?? null}, ${dono ? (d.cost ?? null) : null},
                ${limpo(d.location)}, ${limpo(d.notes)}, ${req.user.sub},
                ${d.shop === true}, ${d.shopBackorder === true}, ${d.shopLeadDays ?? null}, ${limpo(d.category)}, ${limpo(d.description)})
        returning *`
      const q = n3(d.qty || 0)
      if (q > 0) await tx`insert into stock_moves (tenant_id, item_id, kind, qty, unit_cost, note, created_by)
                          values (${tid}, ${r.id}, 'count', ${q}, ${dono ? (d.cost ?? null) : null}, 'Quantidade inicial', ${req.user.sub})`
      await audit(tx, tid, req.user.sub, 'stock.item_create', 'stock_item', r.id, { sku: r.sku, nome: r.name, ...(q > 0 ? { quantidade: q } : {}) })
      return reply.code(201).send({ ok: true, item: artigo({ ...r, qty: q }, dono) })
    })
  })

  // ── Mudar um artigo ─────────────────────────────────────────
  app.patch('/stock/items/:id', { preHandler: [guard('stock:manage')] }, async (req: any, reply) => {
    const b = corpoArtigo.omit({ qty: true }).partial().extend({ active: z.boolean().optional() }).safeParse(req.body)
    if (!b.success) return reply.code(400).send({ error: recusaDaLoja(b.error) || 'Valores inválidos. A referência e o nome não podem ficar vazios; os valores escrevem-se sem sinal de menos.' })
    const d = b.data, tid = req.user.tid, dono = can(req.user.perms, 'pricing:manage')
    return withTenant(tid, async (tx) => {
      const [r] = await tx`select * from stock_items where id = ${req.params.id} and tenant_id = ${tid} for update`
      if (!r) return reply.code(404).send({ error: 'Artigo não encontrado' })
      if (d.sku !== undefined) {
        if (!normSku(d.sku)) return reply.code(400).send({ error: 'A referência tem de ter pelo menos uma letra ou um número.' })
        const [ja] = await tx`select name from stock_items where tenant_id = ${tid} and sku_norm = ${normSku(d.sku)} and id <> ${r.id}`
        if (ja) return reply.code(409).send({ error: `Já existe um artigo com essa referência: ${ja.name}.` })
      }
      const novo = {
        sku: d.sku ?? r.sku, name: d.name ?? r.name,
        brand: d.brand !== undefined ? limpo(d.brand) : r.brand, unit: d.unit !== undefined ? (limpo(d.unit) || 'un') : r.unit,
        sale_price: d.salePrice !== undefined ? d.salePrice : r.sale_price,
        cost: dono && d.cost !== undefined ? d.cost : r.cost,                       // o custo só o dono muda
        location: d.location !== undefined ? limpo(d.location) : r.location, notes: d.notes !== undefined ? limpo(d.notes) : r.notes,
        active: d.active ?? r.active,
        shop: d.shop ?? r.shop, shop_backorder: d.shopBackorder ?? r.shop_backorder,
        shop_lead_days: d.shopLeadDays !== undefined ? d.shopLeadDays : r.shop_lead_days,
        category: d.category !== undefined ? limpo(d.category) : r.category, description: d.description !== undefined ? limpo(d.description) : r.description,
      }
      // um artigo que sai da loja fica com a hora a que saiu, para a loja saber que deixou de se vender
      const saiuDaLoja = r.shop && !novo.shop
      const [u] = await tx`
        update stock_items set sku = ${novo.sku}, name = ${novo.name}, brand = ${novo.brand}, unit = ${novo.unit}, sale_price = ${novo.sale_price},
               cost = ${novo.cost}, location = ${novo.location}, notes = ${novo.notes}, active = ${novo.active},
               shop = ${novo.shop}, shop_backorder = ${novo.shop_backorder}, shop_lead_days = ${novo.shop_lead_days},
               category = ${novo.category}, description = ${novo.description},
               shop_off_at = ${novo.shop ? null : saiuDaLoja ? tx`now()` : (r.shop_off_at ?? null)}, updated_at = now()
        where id = ${r.id} and tenant_id = ${tid} returning *`
      const mudou = ['sku', 'name', 'brand', 'unit', 'location', 'notes', 'active'].filter(k => String((novo as any)[k] ?? '') !== String(r[k] ?? ''))
      for (const [k, nome] of [['shop', 'na loja'], ['shop_backorder', 'por encomenda'], ['shop_lead_days', 'prazo'], ['category', 'categoria'], ['description', 'descrição']])
        if (String((novo as any)[k] ?? '') !== String(r[k] ?? '')) mudou.push(nome)
      if (Number(novo.sale_price ?? -1) !== Number(r.sale_price ?? -1)) mudou.push('preço de venda')
      if (Number(novo.cost ?? -1) !== Number(r.cost ?? -1)) mudou.push('custo')
      await audit(tx, tid, req.user.sub, 'stock.item_update', 'stock_item', r.id, { sku: u.sku, mudou })
      return reply.send({ ok: true, item: artigo({ ...u, qty: await quantoHa(tx, tid, r.id) }, dono) })
    })
  })

  // ── Apagar um artigo: só enquanto nunca mexeu ───────────────
  app.delete('/stock/items/:id', { preHandler: [guard('stock:manage')] }, async (req: any, reply) => {
    const tid = req.user.tid
    let fotos: any[] = []
    const fim = await withTenant(tid, async (tx) => {
      const [r] = await tx`select id, sku, name from stock_items where id = ${req.params.id} and tenant_id = ${tid} for update`
      if (!r) return reply.code(404).send({ error: 'Artigo não encontrado' })
      const [{ n }] = await tx`select (select count(*) from stock_moves where tenant_id = ${tid} and item_id = ${r.id})
                                    + (select count(*) from job_service_items where tenant_id = ${tid} and stock_item_id = ${r.id}) as n`
      if (Number(n) > 0) return reply.code(409).send({ error: 'Este artigo já tem movimentos: fica na história. Em vez de o apagar, desactiva-o.' })
      const [enc] = await seHouverEncomendas(tx, (sp) => sp`select count(*)::int as n from shop_order_lines where tenant_id = ${tid} and item_id = ${r.id}`, [] as any[])
      if (enc?.n) return reply.code(409).send({ error: 'Este artigo está em encomendas da loja online: fica na história. Em vez de o apagar, desactiva-o.' })
      fotos = await tx`select path, thumb_path from stock_item_photos where tenant_id = ${tid} and item_id = ${r.id}`
      await tx`delete from stock_items where id = ${r.id} and tenant_id = ${tid}`
      await audit(tx, tid, req.user.sub, 'stock.item_delete', 'stock_item', r.id, { sku: r.sku, nome: r.name })
      return reply.send({ ok: true })
    })
    await apagarFicheirosDeFotos(fotos)       // só depois de o artigo estar mesmo apagado
    return fim
  })

  // ── Entrada de mercadoria e contagem ────────────────────────
  // Entrada: chegou mercadoria (soma). Contagem: «contei e há X» — a aplicação regista a diferença para o que tinha.
  app.post('/stock/items/:id/moves', { preHandler: [guard('stock:manage')] }, async (req: any, reply) => {
    const b = z.object({
      kind: z.enum(['in', 'count']), qty: quantidade.optional(), counted: z.number().min(0).max(9_999_999).optional(),
      unitCost: dinheiro.nullable().optional(), note: txt(200), opId: z.string().uuid().optional(),
    }).safeParse(req.body)
    if (!b.success) return reply.code(400).send({ error: 'Valores inválidos. A quantidade escreve-se sem sinal de menos.' })
    const d = b.data, tid = req.user.tid, dono = can(req.user.perms, 'pricing:manage')
    if (d.kind === 'in' && d.qty == null) return reply.code(400).send({ error: 'Diz quantas unidades chegaram.' })
    if (d.kind === 'count' && d.counted == null) return reply.code(400).send({ error: 'Diz quantas unidades contaste.' })
    return withTenant(tid, async (tx) => {
      const [r] = await tx`select id, sku, name, cost from stock_items where id = ${req.params.id} and tenant_id = ${tid} for update`
      if (!r) return reply.code(404).send({ error: 'Artigo não encontrado' })
      if (d.opId) {
        const [ja] = await tx`select id from stock_moves where tenant_id = ${tid} and op_id = ${d.opId}`
        if (ja) return reply.send({ ok: true, repeated: true, qty: await quantoHa(tx, tid, r.id) })
      }
      const havia = await quantoHa(tx, tid, r.id)
      const custo = dono && d.unitCost != null ? d.unitCost : null
      if (d.kind === 'in') {
        await tx`insert into stock_moves (tenant_id, item_id, kind, qty, unit_cost, note, op_id, created_by)
                 values (${tid}, ${r.id}, 'in', ${n3(d.qty)}, ${custo ?? r.cost ?? null}, ${limpo(d.note)}, ${d.opId ?? null}, ${req.user.sub})`
        if (custo != null) await tx`update stock_items set cost = ${custo}, updated_at = now() where id = ${r.id} and tenant_id = ${tid}`   // fica o custo da última compra
        await audit(tx, tid, req.user.sub, 'stock.in', 'stock_item', r.id, { sku: r.sku, quantidade: n3(d.qty) })
        return reply.send({ ok: true, qty: n3(havia + n3(d.qty)) })
      }
      const dif = n3(n3(d.counted) - havia)
      if (dif === 0) return reply.send({ ok: true, unchanged: true, qty: havia })
      await tx`insert into stock_moves (tenant_id, item_id, kind, qty, unit_cost, note, op_id, created_by)
               values (${tid}, ${r.id}, 'count', ${dif}, ${r.cost ?? null}, ${limpo(d.note) || `Contagem: havia ${havia}, contou-se ${n3(d.counted)}`}, ${d.opId ?? null}, ${req.user.sub})`
      await audit(tx, tid, req.user.sub, 'stock.count', 'stock_item', r.id, { sku: r.sku, havia, contado: n3(d.counted), diferenca: dif })
      return reply.send({ ok: true, qty: n3(d.counted), difference: dif })
    })
  })

  // ── Colar artigos de uma folha de cálculo ───────────────────
  // Artigo novo: cria-se, com a quantidade que vier como quantidade inicial. Artigo que já existe (mesma referência):
  // actualiza-se o que vier preenchido, e a QUANTIDADE NÃO MEXE — para isso há a entrada e a contagem.
  // dryRun diz o que ia acontecer, sem gravar. A gravar, é tudo ou nada.
  app.post('/stock/import', { bodyLimit: 10 * 1024 * 1024, preHandler: [guard('stock:manage')] }, async (req: any, reply) => {
    const linha = z.object({
      sku: z.string().trim().max(60), name: z.string().trim().max(160).nullable().optional(), brand: txt(80), unit: txt(12),
      salePrice: dinheiro.nullable().optional(), cost: dinheiro.nullable().optional(), qty: z.number().min(0).max(9_999_999).nullable().optional(),
      location: txt(80), notes: txt(500),
      shop: z.boolean().nullable().optional(), shopBackorder: z.boolean().nullable().optional(),
      shopLeadDays: z.number().int().min(1).max(365).nullable().optional(), category: txt(80), description: txt(4000),
    })
    const b = z.object({ rows: z.array(linha).min(1).max(2000), dryRun: z.boolean().optional() }).safeParse(req.body)
    if (!b.success) return reply.code(400).send({ error: 'Não consegui ler as linhas. Cola até 2000 artigos de cada vez, com a referência e o nome.' })
    const tid = req.user.tid, dono = can(req.user.perms, 'pricing:manage'), ensaio = b.data.dryRun === true
    return withTenant(tid, async (tx) => {
      const existentes = new Map<string, any>((await tx`select id, sku_norm, name, shop from stock_items where tenant_id = ${tid}`).map((r: any) => [r.sku_norm, r]))
      const vistos = new Set<string>(), erros: { row: number; error: string }[] = []
      let novos = 0, actualizados = 0, comQtd = 0, qtdIgnorada = 0, paraLoja = 0
      const plano: { r: z.infer<typeof linha>; norm: string; ex: any }[] = []
      b.data.rows.forEach((r, i) => {
        const norm = normSku(r.sku), ex = existentes.get(norm)
        if (!norm) return erros.push({ row: i + 1, error: 'falta a referência' })
        if (vistos.has(norm)) return erros.push({ row: i + 1, error: `a referência ${r.sku} aparece duas vezes` })
        vistos.add(norm)
        if (!ex && !limpo(r.name)) return erros.push({ row: i + 1, error: `falta o nome do artigo ${r.sku}` })
        plano.push({ r, norm, ex })
        if (ex) { actualizados++; if ((r.qty || 0) > 0) qtdIgnorada++ } else { novos++; if ((r.qty || 0) > 0) comQtd++ }
        if (r.shop === true) paraLoja++
      })
      const resumo = { created: novos, updated: actualizados, withQty: comQtd, qtyIgnored: qtdIgnorada, toShop: paraLoja, errors: erros }
      if (ensaio) return reply.send({ ok: erros.length === 0, dryRun: true, ...resumo })
      if (erros.length) return reply.code(400).send({ error: 'Há linhas com erro. Nada foi gravado.', ...resumo })
      for (const { r, ex } of plano) {
        if (ex) {
          await tx`update stock_items set
                     name = coalesce(${limpo(r.name)}, name), brand = coalesce(${limpo(r.brand)}, brand), unit = coalesce(${limpo(r.unit)}, unit),
                     sale_price = coalesce(${r.salePrice ?? null}, sale_price), cost = coalesce(${dono ? (r.cost ?? null) : null}, cost),
                     location = coalesce(${limpo(r.location)}, location), notes = coalesce(${limpo(r.notes)}, notes),
                     shop = coalesce(${r.shop ?? null}, shop), shop_backorder = coalesce(${r.shopBackorder ?? null}, shop_backorder),
                     shop_lead_days = coalesce(${r.shopLeadDays ?? null}, shop_lead_days),
                     category = coalesce(${limpo(r.category)}, category), description = coalesce(${limpo(r.description)}, description),
                     shop_off_at = ${r.shop === true ? null : r.shop === false && ex.shop ? tx`now()` : tx`shop_off_at`}, updated_at = now()
                   where id = ${ex.id} and tenant_id = ${tid}`
        } else {
          const [n] = await tx`
            insert into stock_items (tenant_id, sku, name, brand, unit, sale_price, cost, location, notes, created_by,
                                     shop, shop_backorder, shop_lead_days, category, description)
            values (${tid}, ${r.sku}, ${limpo(r.name)}, ${limpo(r.brand)}, ${limpo(r.unit) || 'un'}, ${r.salePrice ?? null}, ${dono ? (r.cost ?? null) : null},
                    ${limpo(r.location)}, ${limpo(r.notes)}, ${req.user.sub},
                    ${r.shop === true}, ${r.shopBackorder === true}, ${r.shopLeadDays ?? null}, ${limpo(r.category)}, ${limpo(r.description)})
            returning id`
          const q = n3(r.qty || 0)
          if (q > 0) await tx`insert into stock_moves (tenant_id, item_id, kind, qty, unit_cost, note, created_by)
                              values (${tid}, ${n.id}, 'count', ${q}, ${dono ? (r.cost ?? null) : null}, 'Quantidade inicial', ${req.user.sub})`
        }
      }
      await audit(tx, tid, req.user.sub, 'stock.import', 'tenant', tid, { novos, actualizados, comQuantidade: comQtd })
      return reply.send({ ok: true, ...resumo })
    })
  })

  // ── PEÇAS NOS CARROS: para onde foi cada peça (v127 «O que saiu»; alargado no v136) ──
  // Pedido do dono (30 Dez 2026): «como é que sabemos para onde cada peça foi? … como eu sei que o sensor de ABS ou o
  // óleo foi para o carro X? Não tenho esses reports».
  // Uma linha por peça que está num carro: que peça, quanto, em que carro e serviço, quem a pôs lá e quando.
  //   ?days=N|all   o período (por omissão 90 dias)
  //   ?q=…          procura por peça, referência, matrícula, carro, serviço ou pessoa (sem olhar a acentos); pelo número da
  //                 entrada, escrevendo-o como ele é («JO-2026-0012»)
  //   ?source=      (vazio)  só as peças que saíram do stock: é o que as aplicações anteriores ao v136 pedem
  //                 all      também as escritas à mão (compradas para o carro: não saíram do stock)
  //                 stock | bought
  // QUEM VÊ O QUÊ
  //   stock:read E reception:read (o gerente)   a lista SEM dinheiro nenhum: nem preços, nem valores, nem custo, nem totais,
  //                            nem situação. Só stock:read (o vendedor) não chega: não vê carros, não vê as peças dos carros.
  //   pricing:manage (o dono)  mais o preço de cada linha, a situação e a conta do que saiu do stock:
  //     attention  há alguma coisa para resolver e o carro ainda cá está:
  //                  sem_preco        a peça não tem preço no orçamento
  //                  nao_feito        o serviço foi dado como não feito (a peça não entra na conta)
  //                  depois_de_pago   juntou-se depois de o pagamento estar confirmado
  //     state      quando não há nada para resolver:
  //                  pago | por_cobrar | oferta (a zero no orçamento) |
  //                  nao_cobrada      o carro já saiu (ou foi arquivado) com uma das situações de cima: saiu e não se cobrou
  //     extra      juntou-se depois de o orçamento estar aprovado (não estava no que o cliente aprovou)
  //     value      o preço da linha; sem preço, quantidade × preço de venda do artigo hoje
  //   A situação e a conta são só das peças do stock: uma peça escrita à mão não saiu de lado nenhum.
  //   PARA TODOS (não é dinheiro): `notDone` diz que o serviço dessa peça foi dado como não feito, e `car.status` diz se
  //   o carro foi arquivado: a peça está escrita no carro, mas o trabalho não se fez.
  type FiltroPecas = { dias: number | null; pat: string[]; origem: '' | 'stock' | 'bought'; limite: number }
  const filtroDasPecas = (qs: any, limite: number): FiltroPecas & { antiga: boolean } => {
    const tudo = String(qs?.days || '') === 'all'
    const dias = tudo ? null : Math.min(Math.max(parseInt(String(qs?.days || '90'), 10) || 90, 1), 730)
    const src = String(qs?.source || '')
    // sem «source», responde-se como antes do v136 (só as do stock): é o que uma aplicação antiga, ainda aberta, espera
    return { dias, pat: padroes(String(qs?.q || '').slice(0, 80)), origem: src === 'all' ? '' : src === 'bought' ? 'bought' : 'stock', limite, antiga: !src }
  }
  async function pecasNosCarros(tx: any, tid: string, f: FiltroPecas) {
    // Cada palavra da procura tem de aparecer na peça, na referência, na matrícula, no carro, no serviço ou em quem a pôs.
    // No número da entrada só se procura quando a palavra começa por «JO»: senão, quem escrevesse «202» (um bocado de
    // uma matrícula) apanhava todas as entradas de 2026, que se chamam «JO-2026-…».
    const palavra = (p: string) => tx`and (unaccent(i.label || ' ' || coalesce(si.sku, '') || ' ' || coalesce(si.sku_norm, '') || ' ' || coalesce(v.plate, '') || ' ' || coalesce(v.plate_norm, '')
                                          || ' ' || coalesce(v.brand, '') || ' ' || coalesce(v.model, '') || ' ' || coalesce(s.type_name, '') || ' ' || coalesce(u.full_name, '')) ilike unaccent(${p})
                                          ${/^%jo/i.test(p) ? tx`or jo.number ilike ${p}` : tx``})`
    const rows = await tx`
      select i.id, i.label, i.qty, i.unit, i.unit_price, i.price, i.created_at, i.stock_item_id, si.sku, si.cost, si.sale_price,
             s.type_name, s.status as svc_status,
             jo.id as jo_id, jo.number, jo.status as jo_status, jo.payment_status, jo.paid_at, v.plate, v.brand, v.model, u.full_name as by_name
      from job_service_items i
      join job_services s on s.id = i.job_service_id
      join job_orders jo on jo.id = s.job_order_id
      left join stock_items si on si.id = i.stock_item_id
      left join vehicles v on v.id = jo.vehicle_id
      left join users u on u.id = i.created_by
      where i.tenant_id = ${tid}
        ${f.dias == null ? tx`` : tx`and i.created_at >= now() - make_interval(days => ${f.dias})`}
        ${f.origem === 'stock' ? tx`and i.stock_item_id is not null` : f.origem === 'bought' ? tx`and i.stock_item_id is null` : tx``}
        ${f.pat.map(palavra).reduce((a: any, b: any) => tx`${a} ${b}`, tx``)}
      order by i.created_at desc, i.id limit ${f.limite + 1}`
    const cortada = rows.length > f.limite
    const linhas: any[] = rows.slice(0, f.limite)
    const carros = [...new Set(linhas.filter((r: any) => r.stock_item_id).map((r: any) => r.jo_id))] as string[]
    // o que o cliente aprovou em cada carro: as linhas da última versão aprovada do orçamento
    const aprovadas = new Map<string, Set<string>>()
    if (carros.length) {
      const qs = await tx`select distinct on (job_order_id) job_order_id, snapshot from job_quotes
                          where tenant_id = ${tid} and job_order_id = any(${carros}) and status = 'approved' order by job_order_id, version desc`
      for (const q of qs) {
        const snap = typeof q.snapshot === 'string' ? JSON.parse(q.snapshot) : q.snapshot
        aprovadas.set(q.job_order_id, new Set((snap?.items || []).map((x: any) => x.id)))
      }
    }
    const pago = new Map<string, boolean>()
    for (const c of carros) { const p = await pagamentoDoCarro(tx, tid, c); pago.set(c, !!p?.quitado) }
    const t = { taken: 0, paid: 0, toCharge: 0, notCharged: 0, offered: 0, cost: 0, attention: 0 }
    const out = linhas.map((r: any) => {
      const doStock = !!r.stock_item_id
      const preco = r.price == null ? null : Number(r.price), q = r.qty == null ? null : n3(r.qty)
      const base = { id: r.id, itemId: r.stock_item_id || null, sku: r.sku || null, label: r.label, qty: q, unit: r.unit, fromStock: doStock,
                     at: r.created_at, by: r.by_name, service: r.type_name, notDone: r.svc_status === 'not_done',
                     car: { id: r.jo_id, number: r.number, plate: r.plate, name: [r.brand, r.model].filter(Boolean).join(' '), status: r.jo_status } }
      if (!doStock) return { ...base, unitPrice: numOuNull(r.unit_price), price: preco, value: preco, attention: null, state: null, reason: null, extra: false }
      const quitado = !!pago.get(r.jo_id), qn = q ?? 0
      const valor = preco != null ? preco : n2(qn * (Number(r.sale_price) || 0))
      const ca = ['delivered', 'cancelled'].includes(r.jo_status)            // o carro já não está cá
      const ap = aprovadas.get(r.jo_id)
      let problema: string | null = null
      if (r.jo_status === 'cancelled') problema = 'arquivado'
      else if (r.svc_status === 'not_done') problema = 'nao_feito'
      else if (preco == null) problema = 'sem_preco'
      else if (r.payment_status === 'paid' && r.paid_at && new Date(r.created_at) > new Date(r.paid_at)) problema = 'depois_de_pago'
      const attention = problema && !ca ? problema : null
      const state = attention ? null : problema ? 'nao_cobrada' : preco === 0 ? 'oferta' : quitado ? 'pago' : 'por_cobrar'
      t.taken = n2(t.taken + valor); t.cost = n2(t.cost + qn * (Number(r.cost) || 0))
      if (attention) t.attention++
      else if (state === 'pago') t.paid = n2(t.paid + valor)
      else if (state === 'por_cobrar') t.toCharge = n2(t.toCharge + valor)
      else if (state === 'nao_cobrada') t.notCharged = n2(t.notCharged + valor)
      else if (state === 'oferta') t.offered = n2(t.offered + n2(qn * (Number(r.sale_price) || 0)))
      return { ...base, unitPrice: numOuNull(r.unit_price), price: preco, value: valor, attention, state, reason: state === 'nao_cobrada' ? problema : null, extra: !problema && !!ap && !ap.has(r.id) }
    })
    return { rows: out, totals: t, truncated: cortada }
  }
  // o que vai para quem não vê dinheiro: a peça, o carro, quem e quando
  const semDinheiro = (r: any) => ({ id: r.id, itemId: r.itemId, sku: r.sku, label: r.label, qty: r.qty, unit: r.unit, fromStock: r.fromStock, at: r.at, by: r.by, service: r.service, notDone: r.notDone, car: r.car })

  // Quem não vê carros (o perfil «Vendedor», que só trata do stock e da loja) não vê esta lista: ela é sobre os carros.
  app.get('/stock/outputs', { preHandler: [guard('stock:read'), guard('reception:read')] }, async (req: any) => {
    const tid = req.user.tid, dono = can(req.user.perms, 'pricing:manage')
    const f = filtroDasPecas(req.query, 600)
    return withTenant(tid, async (tx) => {
      const r = await pecasNosCarros(tx, tid, f)
      const n = { stock: r.rows.filter((x: any) => x.fromStock).length, bought: r.rows.filter((x: any) => !x.fromStock).length }
      if (!dono) return { days: f.dias, all: f.dias == null, rows: r.rows.map(semDinheiro), totals: null, truncated: r.truncated, counts: n, canCost: false }
      return { days: f.dias, all: f.dias == null, rows: r.rows, totals: r.totals, truncated: r.truncated, counts: n, canCost: true }
    })
  })

  // A mesma lista em folha de Excel (só o dono): o servidor arruma a folha e o browser escreve o ficheiro, como no relatório do
  // mês. O servidor não guarda cópia. No registo de acções fica só QUEM exportou e com que filtro, nunca valores.
  //   ?at=AAAA-MM-DDTHH:MM   o relógio de quem pede (para a folha dizer quando foi tirada)
  app.get('/stock/outputs/export', { preHandler: [guard('pricing:manage')] }, async (req: any) => {
    const tid = req.user.tid, qs = req.query || {}
    const f = filtroDasPecas({ ...qs, source: qs.source || 'all' }, 5000)
    const agora = Date.now()
    const local = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(qs.at || '') ? Date.parse(qs.at + ':00Z') : NaN
    const offMin = !isNaN(local) && Math.abs(local - agora) <= 26 * 3600e3 ? Math.round((local - agora) / 60000 / 15) * 15 : null
    const naHora = (d: any) => new Date(new Date(d).getTime() + (offMin || 0) * 60000).toISOString()
    const relogio = naHora(agora), hoje = relogio.slice(0, 10)
    const at = `${hoje.slice(8, 10)}/${hoje.slice(5, 7)}/${hoje.slice(0, 4)} às ${relogio.slice(11, 16)}${offMin == null ? ' (hora UTC)' : ''}`
    const { r, oficina } = await withTenant(tid, async (tx) => {
      const [t] = await tx`select name from tenants where id = ${tid}`
      const r = await pecasNosCarros(tx, tid, f)
      await audit(tx, tid, req.user.sub, 'stock.parts_export', 'tenant', tid, { periodo: f.dias == null ? 'tudo' : `${f.dias} dias`, origem: f.origem || 'todas', comProcura: f.pat.length > 0, linhas: r.rows.length })
      return { r, oficina: t?.name || 'Oficina' }
    })
    const SIT: Record<string, string> = { pago: 'Paga', por_cobrar: 'Por cobrar', oferta: 'Oferta', nao_cobrada: 'Não cobrada' }
    const VER: Record<string, string> = { sem_preco: 'Para ver: sem preço no orçamento', nao_feito: 'Para ver: o serviço foi dado como não feito', depois_de_pago: 'Para ver: junta depois do pagamento', arquivado: 'Para ver: o carro foi arquivado' }
    const cols = [
      { t: 'Dia', tipo: 'data', x: 11 }, { t: 'Hora', tipo: 'texto', x: 6 }, { t: 'Peça', tipo: 'texto', x: 34 }, { t: 'Referência', tipo: 'texto', x: 16 },
      { t: 'Quantidade', tipo: 'valor', x: 11 }, { t: 'Unidade', tipo: 'texto', x: 8 }, { t: 'Origem', tipo: 'texto', x: 14 },
      { t: 'Matrícula', tipo: 'texto', x: 12 }, { t: 'Carro', tipo: 'texto', x: 20 }, { t: 'Entrada', tipo: 'texto', x: 13 }, { t: 'Serviço', tipo: 'texto', x: 24 },
      { t: 'Quem pôs', tipo: 'texto', x: 18 }, { t: 'Preço unitário', tipo: 'valor', x: 13 }, { t: 'Valor', tipo: 'valor', x: 13 }, { t: 'Situação', tipo: 'texto', x: 30 },
    ]
    const rows = r.rows.map((x: any) => {
      const h = naHora(x.at)
      return [h.slice(0, 10), h.slice(11, 16), x.label, x.sku || '', x.qty, x.unit || '', x.fromStock ? 'Do stock' : 'Fora do stock',
              x.car.plate || '', x.car.name || '', x.car.number || '', x.service || '', x.by || '',
              x.unitPrice, x.fromStock ? x.value : x.price,
              x.fromStock ? (x.attention ? VER[x.attention] : SIT[x.state] || '') : x.car.status === 'cancelled' ? 'O carro foi arquivado' : x.notDone ? 'O serviço foi dado como não feito' : '']
    })
    const periodo = f.dias == null ? 'desde sempre' : f.dias === 1 ? 'do último dia' : `dos últimos ${f.dias} dias`
    const notas = [
      '«Fora do stock» são as peças escritas à mão no carro (compradas para ele): não saíram do stock. A situação (paga, por cobrar) só se mostra nas peças do stock.',
      'Os valores são sem IVA. Numa peça do stock sem preço no orçamento, o valor é a quantidade pelo preço de venda de hoje.',
      ...(r.truncated ? ['Estão aqui as 5000 linhas mais recentes desta escolha. Para as restantes, encurta o período ou usa a procura.'] : []),
    ]
    return {
      meta: { workshop: { name: oficina }, at, by: String(req.user.name || 'o dono'), aviso: `Peças ${periodo}${f.pat.length ? `, com a procura «${String(qs.q || '').trim().slice(0, 80)}»` : ''}.`,
              fileBase: `pecas-nos-carros-${hoje}`, linhas: rows.length },
      folhas: [{ nome: 'Peças nos carros', titulo: 'Peças nos carros', cols, rows, total: null, notas }],
    }
  })

  // ── PEÇAS NO CARRO ──────────────────────────────────────────
  // Juntar uma peça a um serviço: do stock (sai do stock nesse momento, para este carro) ou escrita à mão (é para comprar).
  // Uma peça do stock leva logo o preço de venda do artigo como preço unitário; o dono pode mudá-lo no orçamento.
  // Pode tirar-se com o sistema a zero: a contagem pode estar atrasada. Fica negativo e o dono é avisado.
  app.post('/os/services/:sid/parts', { preHandler: [guard('os:manage')] }, async (req: any, reply) => {
    const b = z.object({
      stockItemId: z.string().uuid().optional(), qty: quantidade.nullable().optional(),
      label: z.string().trim().min(1).max(160).optional(), unit: txt(12), opId: z.string().uuid().optional(),
    }).safeParse(req.body)
    if (!b.success || (!b.data.stockItemId && !b.data.label)) return reply.code(400).send({ error: 'Escolhe um artigo do stock ou escreve o nome da peça. A quantidade tem de ser maior do que zero.' })
    const d = b.data, tid = req.user.tid, { sid } = req.params
    if (d.stockItemId && !can(req.user.perms, 'stock:use')) return reply.code(403).send({ error: 'Sem permissão', needed: 'stock:use' })
    return withTenant(tid, async (tx) => {
      const [svc] = await tx`select s.id, jo.id as jo_id, jo.number, jo.status from job_services s join job_orders jo on jo.id = s.job_order_id
                             where s.id = ${sid} and s.tenant_id = ${tid}`
      if (!svc) return reply.code(404).send({ error: 'Serviço não encontrado' })
      const fechado = carroFechadoParaPecas(svc.status)
      if (fechado) return reply.code(409).send({ error: fechado })
      if (!d.stockItemId) {
        const [l] = await tx`insert into job_service_items (tenant_id, job_service_id, kind, label, qty, unit, created_by)
                             values (${tid}, ${sid}, 'material', ${d.label!}, ${d.qty ?? null}, ${limpo(d.unit)}, ${req.user.sub}) returning id`
        await audit(tx, tid, req.user.sub, 'job_service.part_add', 'job_service', sid, { peca: d.label, quantidade: d.qty ?? null, carro: svc.number })
        return reply.code(201).send({ ok: true, itemId: l.id })
      }
      const [it] = await tx`select id, sku, name, unit, sale_price, cost, active from stock_items where id = ${d.stockItemId} and tenant_id = ${tid} for update`
      if (!it) return reply.code(404).send({ error: 'Artigo não encontrado' })
      if (d.opId) {
        const [ja] = await tx`select job_service_item_id from stock_moves where tenant_id = ${tid} and op_id = ${d.opId}`
        if (ja) { const h = await quantoHa(tx, tid, it.id); return reply.send({ ok: true, repeated: true, itemId: ja.job_service_item_id, onHand: h, negative: h < 0 }) }
      }
      if (!it.active) return reply.code(409).send({ error: 'Este artigo está desactivado.' })
      const q = n3(d.qty ?? 1), preco = it.sale_price == null ? null : Number(it.sale_price)
      // o mesmo artigo no mesmo serviço fica numa linha só
      const [ex] = await tx`select id, qty, unit_price from job_service_items where tenant_id = ${tid} and job_service_id = ${sid} and stock_item_id = ${it.id} for update`
      let linhaId: string
      if (ex) {
        const total = n3(n3(ex.qty) + q), un = ex.unit_price == null ? preco : Number(ex.unit_price)
        await tx`update job_service_items set qty = ${total}, unit_price = ${un}, price = ${un == null ? null : n2(total * un)} where id = ${ex.id} and tenant_id = ${tid}`
        linhaId = ex.id
      } else {
        const [l] = await tx`insert into job_service_items (tenant_id, job_service_id, kind, label, qty, unit, stock_item_id, unit_price, price, created_by)
                             values (${tid}, ${sid}, 'material', ${it.name}, ${q}, ${it.unit}, ${it.id}, ${preco}, ${preco == null ? null : n2(q * preco)}, ${req.user.sub}) returning id`
        linhaId = l.id
      }
      await tx`insert into stock_moves (tenant_id, item_id, kind, qty, job_order_id, job_service_item_id, unit_cost, unit_price, op_id, created_by)
               values (${tid}, ${it.id}, 'out_car', ${-q}, ${svc.jo_id}, ${linhaId}, ${it.cost ?? null}, ${preco}, ${d.opId ?? null}, ${req.user.sub})`
      const ha = await quantoHa(tx, tid, it.id)
      await audit(tx, tid, req.user.sub, 'stock.out_car', 'stock_item', it.id, { sku: it.sku, quantidade: q, carro: svc.number, ficam: ha })
      return reply.code(201).send({ ok: true, itemId: linhaId, onHand: ha, negative: ha < 0, unit: it.unit, name: it.name })
    })
  })

  // Mudar a quantidade de uma peça do carro. Se veio do stock, a diferença sai ou volta ao stock.
  app.patch('/os/items/:iid', { preHandler: [guard('os:manage')] }, async (req: any, reply) => {
    const b = z.object({ qty: quantidade }).safeParse(req.body)
    if (!b.success) return reply.code(400).send({ error: 'A quantidade tem de ser maior do que zero. Para tirar a peça, usa «Tirar».' })
    const tid = req.user.tid
    return withTenant(tid, async (tx) => {
      const [l] = await tx`
        select i.id, i.qty, i.unit_price, i.price, i.stock_item_id, i.label, jo.id as jo_id, jo.number, jo.status
        from job_service_items i join job_services s on s.id = i.job_service_id join job_orders jo on jo.id = s.job_order_id
        where i.id = ${req.params.iid} and i.tenant_id = ${tid} for update of i`
      if (!l) return reply.code(404).send({ error: 'Peça não encontrada' })
      const fechado = carroFechadoParaPecas(l.status)
      if (fechado) return reply.code(409).send({ error: fechado })
      const nova = n3(b.data.qty), antes = n3(l.qty ?? 1), dif = n3(nova - antes)
      let ha: number | null = null
      if (l.stock_item_id) {
        if (!can(req.user.perms, 'stock:use')) return reply.code(403).send({ error: 'Sem permissão', needed: 'stock:use' })
        const [it] = await tx`select id, sku, cost from stock_items where id = ${l.stock_item_id} and tenant_id = ${tid} for update`
        if (it && dif !== 0) {
          await tx`insert into stock_moves (tenant_id, item_id, kind, qty, job_order_id, job_service_item_id, unit_cost, unit_price, created_by)
                   values (${tid}, ${it.id}, ${dif > 0 ? 'out_car' : 'return_car'}, ${-dif}, ${l.jo_id}, ${l.id}, ${it.cost ?? null}, ${l.unit_price ?? null}, ${req.user.sub})`
          await audit(tx, tid, req.user.sub, dif > 0 ? 'stock.out_car' : 'stock.return_car', 'stock_item', it.id, { sku: it.sku, quantidade: Math.abs(dif), carro: l.number })
        }
        if (it) ha = await quantoHa(tx, tid, it.id)
      }
      const un = l.unit_price == null ? null : Number(l.unit_price)
      await tx`update job_service_items set qty = ${nova}, price = ${un == null ? l.price : n2(nova * un)} where id = ${l.id} and tenant_id = ${tid}`
      if (!l.stock_item_id) await audit(tx, tid, req.user.sub, 'job_service.part_qty', 'job_service_item', l.id, { peca: l.label, de: antes, para: nova, carro: l.number })
      return reply.send({ ok: true, qty: nova, ...(ha != null ? { onHand: ha, negative: ha < 0 } : {}) })
    })
  })

  // Tirar uma peça do carro. Se veio do stock, volta ao stock.
  app.delete('/os/items/:iid', { preHandler: [guard('os:manage')] }, async (req: any, reply) => {
    const tid = req.user.tid
    return withTenant(tid, async (tx) => {
      const [l] = await tx`
        select i.id, i.qty, i.unit_price, i.stock_item_id, i.label, jo.id as jo_id, jo.number, jo.status
        from job_service_items i join job_services s on s.id = i.job_service_id join job_orders jo on jo.id = s.job_order_id
        where i.id = ${req.params.iid} and i.tenant_id = ${tid} for update of i`
      if (!l) return reply.code(404).send({ error: 'Peça não encontrada' })
      const fechado = carroFechadoParaPecas(l.status)
      if (fechado) return reply.code(409).send({ error: fechado })
      let ha: number | null = null
      if (l.stock_item_id) {
        if (!can(req.user.perms, 'stock:use')) return reply.code(403).send({ error: 'Sem permissão', needed: 'stock:use' })
        const [it] = await tx`select id, sku, cost from stock_items where id = ${l.stock_item_id} and tenant_id = ${tid} for update`
        const q = n3(l.qty)
        if (it && q > 0) {
          await tx`insert into stock_moves (tenant_id, item_id, kind, qty, job_order_id, job_service_item_id, unit_cost, unit_price, note, created_by)
                   values (${tid}, ${it.id}, 'return_car', ${q}, ${l.jo_id}, ${l.id}, ${it.cost ?? null}, ${l.unit_price ?? null}, 'Tirada do carro', ${req.user.sub})`
          await audit(tx, tid, req.user.sub, 'stock.return_car', 'stock_item', it.id, { sku: it.sku, quantidade: q, carro: l.number })
          ha = await quantoHa(tx, tid, it.id)
        }
      } else await audit(tx, tid, req.user.sub, 'job_service.part_remove', 'job_service_item', l.id, { peca: l.label, carro: l.number })
      await tx`delete from job_service_items where id = ${l.id} and tenant_id = ${tid}`
      return reply.send({ ok: true, ...(ha != null ? { onHand: ha, returned: true } : {}) })
    })
  })

  // ══ FOTOGRAFIAS DOS ARTIGOS (v128) ══════════════════════════
  // Quem gere o stock junta, ordena e tira fotografias. Os ficheiros são PÚBLICOS (vão aparecer na loja online) e vivem
  // num espaço próprio, separado do das fotografias dos carros. A fotografia chega já reduzida e em JPEG (é a aplicação
  // que a prepara), com uma miniatura para as listas. A primeira fotografia de um artigo é a principal.
  app.post('/stock/items/:id/photos', { bodyLimit: 6 * 1024 * 1024, preHandler: [guard('stock:manage')] }, async (req: any, reply) => {
    const b = z.object({
      imageBase64: z.string().min(100).max(4_200_000), thumbBase64: z.string().min(100).max(400_000).nullable().optional(),
      width: z.number().int().min(1).max(20000).nullable().optional(), height: z.number().int().min(1).max(20000).nullable().optional(),
    }).safeParse(req.body)
    if (!b.success) return reply.code(400).send({ error: 'Fotografia em falta ou grande demais.' })
    const tid = req.user.tid
    const img = Buffer.from(b.data.imageBase64, 'base64'), mini = b.data.thumbBase64 ? Buffer.from(b.data.thumbBase64, 'base64') : null
    if (!eJpeg(img) || (mini && !eJpeg(mini))) return reply.code(400).send({ error: 'A fotografia tem de ser uma imagem JPEG.' })
    const it: any = await withTenant(tid, async (tx) => {
      const [r] = await tx`select id, sku, name from stock_items where id = ${req.params.id} and tenant_id = ${tid}`
      if (!r) return null
      const [c] = await tx`select count(*)::int as n from stock_item_photos where tenant_id = ${tid} and item_id = ${r.id}`
      return { ...r, n: c?.n || 0 }
    })
    if (!it) return reply.code(404).send({ error: 'Artigo não encontrado' })
    const cheio = `Este artigo já tem ${FOTOS_POR_ARTIGO} fotografias, que é o máximo. Tira uma para juntar outra.`
    if (it.n >= FOTOS_POR_ARTIGO) return reply.code(409).send({ error: cheio })
    const falta = await garantirEspacoDaLoja()
    if (falta) return reply.code(503).send({ error: falta })
    const pid = randomUUID()
    const path = `${tid}/${it.id}/${pid}.jpg`
    let tpath: string | null = mini ? `${tid}/${it.id}/${pid}_m.jpg` : null
    const up = await supabase.storage.from(SHOP_BUCKET).upload(path, img, { contentType: 'image/jpeg', cacheControl: '31536000' })
    if (up.error) return reply.code(500).send({ error: 'Não foi possível guardar a fotografia. Tenta outra vez.' })
    if (mini && tpath) {
      const t = await supabase.storage.from(SHOP_BUCKET).upload(tpath, mini, { contentType: 'image/jpeg', cacheControl: '31536000' })
      if (t.error) tpath = null                                   // sem miniatura mostra-se a fotografia inteira
    }
    const fim: any = await withTenant(tid, async (tx) => {
      const [r] = await tx`select id from stock_items where id = ${it.id} and tenant_id = ${tid} for update`     // um pedido de cada vez por artigo
      if (!r) return { code: 404, error: 'Artigo não encontrado' }
      const [c] = await tx`select count(*)::int as n, coalesce(max(position), -1) as p from stock_item_photos where tenant_id = ${tid} and item_id = ${it.id}`
      if ((c?.n || 0) >= FOTOS_POR_ARTIGO) return { code: 409, error: cheio }
      await tx`insert into stock_item_photos (id, tenant_id, item_id, path, thumb_path, width, height, bytes, position, created_by)
               values (${pid}, ${tid}, ${it.id}, ${path}, ${tpath}, ${b.data.width ?? null}, ${b.data.height ?? null}, ${img.length}, ${Number(c?.p ?? -1) + 1}, ${req.user.sub})`
      await tx`update stock_items set updated_at = now() where id = ${it.id} and tenant_id = ${tid}`               // a loja fica a saber que o artigo mudou
      await audit(tx, tid, req.user.sub, 'stock.photo_add', 'stock_item', it.id, { sku: it.sku })
      return { code: 201, n: (c?.n || 0) + 1 }
    })
    if (fim.code !== 201) { await apagarFicheirosDeFotos([{ path, thumb_path: tpath }]); return reply.code(fim.code).send({ error: fim.error }) }
    const url = urlPublico(path) as string
    return reply.code(201).send({ ok: true, photo: { id: pid, url, thumbUrl: urlPublico(tpath) || url, width: b.data.width ?? null, height: b.data.height ?? null }, photos: fim.n })
  })

  // Pôr uma fotografia como a principal (a primeira).
  app.post('/stock/photos/:pid/main', { preHandler: [guard('stock:manage')] }, async (req: any, reply) => {
    const tid = req.user.tid
    return withTenant(tid, async (tx) => {
      const [f] = await tx`select p.id, p.item_id, i.sku from stock_item_photos p join stock_items i on i.id = p.item_id where p.id = ${req.params.pid} and p.tenant_id = ${tid}`
      if (!f) return reply.code(404).send({ error: 'Fotografia não encontrada' })
      await tx`select id from stock_items where id = ${f.item_id} and tenant_id = ${tid} for update`
      await tx`update stock_item_photos set position = (select coalesce(min(position), 0) - 1 from stock_item_photos where tenant_id = ${tid} and item_id = ${f.item_id})
               where id = ${f.id} and tenant_id = ${tid}`
      await tx`update stock_items set updated_at = now() where id = ${f.item_id} and tenant_id = ${tid}`
      await audit(tx, tid, req.user.sub, 'stock.photo_main', 'stock_item', f.item_id, { sku: f.sku })
      return reply.send({ ok: true, photos: (await fotosDosArtigos(tx, tid, [f.item_id])).get(f.item_id) || [] })
    })
  })

  // Tirar uma fotografia de um artigo.
  app.delete('/stock/photos/:pid', { preHandler: [guard('stock:manage')] }, async (req: any, reply) => {
    const tid = req.user.tid
    let fora: any[] = []
    const fim = await withTenant(tid, async (tx) => {
      const [f] = await tx`select p.id, p.item_id, p.path, p.thumb_path, i.sku from stock_item_photos p join stock_items i on i.id = p.item_id where p.id = ${req.params.pid} and p.tenant_id = ${tid}`
      if (!f) return reply.code(404).send({ error: 'Fotografia não encontrada' })
      await tx`delete from stock_item_photos where id = ${f.id} and tenant_id = ${tid}`
      await tx`update stock_items set updated_at = now() where id = ${f.item_id} and tenant_id = ${tid}`
      await audit(tx, tid, req.user.sub, 'stock.photo_remove', 'stock_item', f.item_id, { sku: f.sku })
      fora = [f]
      return reply.send({ ok: true, photos: (await fotosDosArtigos(tx, tid, [f.item_id])).get(f.item_id) || [] })
    })
    await apagarFicheirosDeFotos(fora)
    return fim
  })

  // Fotografias em lote: a aplicação manda os NOMES dos ficheiros e o servidor diz de que artigo é cada um
  // (o nome do ficheiro é a referência; ver referenciasDoFicheiro). Não grava nada: é só para a pessoa conferir
  // antes de enviar. Depois cada fotografia sobe pelo caminho normal, uma a uma.
  app.post('/stock/photos/match', { preHandler: [guard('stock:manage')] }, async (req: any, reply) => {
    const b = z.object({ names: z.array(z.string().max(200)).min(1).max(300) }).safeParse(req.body)
    if (!b.success) return reply.code(400).send({ error: 'Escolhe até 300 fotografias de cada vez.' })
    const tid = req.user.tid
    const cands = b.data.names.map(n => referenciasDoFicheiro(n))
    const norms = [...new Set(cands.flat().map(c => c.norm))]
    return withTenant(tid, async (tx) => {
      const rows = norms.length ? await tx`
        select i.id, i.sku, i.sku_norm, i.name, i.active,
               (select count(*)::int from stock_item_photos p where p.tenant_id = ${tid} and p.item_id = i.id) as n
        from stock_items i where i.tenant_id = ${tid} and i.sku_norm = any(${norms})` : []
      const porRef = new Map<string, any>((rows as any[]).map((r: any) => [r.sku_norm, r] as [string, any]))
      const matches = b.data.names.map((name, k) => {
        const c = cands[k].find(x => porRef.has(x.norm))
        const r = c ? porRef.get(c.norm) : null
        return { name, order: c ? c.ordem : 0, item: r ? { id: r.id, sku: r.sku, name: r.name, active: r.active, photos: r.n } : null }
      })
      return reply.send({ matches, maxPhotos: FOTOS_POR_ARTIGO })
    })
  })
}
