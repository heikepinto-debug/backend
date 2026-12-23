// ============================================================
// Encomendas da loja online, do lado da OFICINA (v133)
//
// O site da loja regista as encomendas pela API (modules/shop.ts). Aqui está
// o que a oficina faz com elas: prepará-las, entregá-las ao balcão a quem as
// levanta (e receber), receber de volta as que o motorista não conseguiu
// entregar, e cancelá-las enquanto a peça cá está.
//
// QUEM VÊ O QUÊ
//   stock:use      ver as encomendas e tratar delas (é quem já tira peças do
//                  stock: o gerente). Vê o cliente e o valor da encomenda
//                  (preço de venda), nunca o custo.
//   shop:manage    o dono: além disso, fecha à mão uma encomenda de entrega
//                  (se a loja não o fizer) e apaga as encomendas de teste.
// O nome, o telefone e a morada do cliente não vão para o registo de quem mexeu.
//
// O DINHEIRO: quando uma encomenda fica paga, nasce o recebimento nas contas
// (só o valor das peças; a taxa de entrega é da loja), por confirmar pelo dono,
// como os pagamentos dos carros.
// ============================================================
import { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { withTenant, audit, can } from '../lib/core.js'
import { n2, n3 } from '../lib/stock.js'
import { donoConfirma } from './ledger.js'
import { ABERTAS, NA_OFICINA, METODOS, DIAS_PARADA, METODO_NAS_CONTAS, reporStock, seHouverEncomendas } from '../lib/encomendas.js'

function guard(perm: string) {
  return async (req: any, reply: any) => {
    try { await req.jwtVerify() } catch { return reply.code(401).send({ error: 'Não autenticado' }) }
    if (!can(req.user.perms, perm)) return reply.code(403).send({ error: 'Sem permissão', needed: perm })
  }
}

// ── O que é comum à oficina e à API da loja ─────────────────
// Cada uma destas mexe numa encomenda que quem chama já trancou (select … for update), na mesma transacção.

// A encomenda fica paga e, se não for de teste, o recebimento entra nas contas da oficina: só o valor das PEÇAS.
// Fica por confirmar pelo dono, como os pagamentos dos carros; se for o próprio dono a receber, fica logo
// confirmado quando a oficina assim o quer.
export async function pagarEncomenda(tx: any, tid: string, o: any,
  p: { metodo: string; quando: Date; onde: 'shop' | 'counter' | 'driver'; quem: string | null; by: string | null; dono?: boolean }) {
  let lancamento: string | null = null
  const valor = n2(o.amount)
  if (!o.is_test && valor > 0) {
    const depts = await tx`select id, slug from departments where tenant_id = ${tid} and active = true order by sort_order, name`
    const dept = depts.find((d: any) => d.slug === 'loja') || depts[0] || null
    const cats = await tx`select id, name, system_key from ledger_categories where tenant_id = ${tid} and flow = 'revenue' and active = true order by sort_order`
    const cat = cats.find((c: any) => c.system_key === 'rev_parts') || cats.find((c: any) => c.name === 'Venda de peças') || cats[0] || null
    const taxa = Number(o.vat_rate || 0)
    const jaConf = !!p.dono && !!p.by && await donoConfirma(tx, tid)
    const [e] = await tx`
      insert into ledger_entries (tenant_id, entry_date, department_id, is_transversal, category_id, category,
        payment_method, description, counterparty, cost, revenue, source, created_by,
        vat_included, vat_rate, validated, validated_at, validated_by)
      values (${tid}, ${p.quando.toISOString().slice(0, 10)}::date, ${dept?.id ?? null}, ${!dept}, ${cat?.id ?? null}, ${cat?.name ?? null},
        ${METODO_NAS_CONTAS[p.metodo] || null}, ${'Encomenda da loja ' + o.reference}, ${o.customer_name ?? null}, 0, ${valor}, 'shop', ${p.by},
        ${taxa > 0}, ${taxa > 0 ? taxa : null},
        ${jaConf}, case when ${jaConf} then now() else null end, ${jaConf ? p.by : null})
      returning id`
    lancamento = e.id
  }
  const [u] = await tx`
    update shop_orders set payment_status = 'paid', payment_method = ${p.metodo}, paid_at = ${p.quando}, paid_where = ${p.onde},
           collected_by = ${p.quem}, ledger_entry_id = ${lancamento}, updated_at = now()
    where id = ${o.id} and tenant_id = ${tid} returning *`
  return u
}

// Uma encomenda paga que afinal não se vende (cancelada, ou devolvida): o recebimento sai das contas — a não ser
// que o dono já o tenha confirmado; esse fica, e a oficina é avisada para lançar a devolução.
async function desfazerRecebimento(tx: any, tid: string, o: any): Promise<void> {
  if (!o.ledger_entry_id) return
  try {
    await tx.savepoint((sp: any) => sp`delete from ledger_entries where id = ${o.ledger_entry_id} and tenant_id = ${tid} and source = 'shop' and validated = false and reconciled = false`)
  } catch { /* está preso a outra coisa (um extracto, por exemplo): fica, e a encomenda diz que ficou */ }
}

// Cancelar: só enquanto a peça está na oficina. O stock volta.
export async function cancelarEncomenda(tx: any, tid: string, o: any, p: { by: string | null; onde: 'shop' | 'workshop'; motivo: string | null }) {
  if (!o.is_test) await reporStock(tx, tid, o, p.by, `Encomenda ${o.reference} cancelada`)
  await desfazerRecebimento(tx, tid, o)
  const [u] = await tx`
    update shop_orders set status = 'cancelled', cancelled_at = now(), cancelled_by = ${p.by}, cancelled_where = ${p.onde},
           cancel_reason = ${p.motivo}, updated_at = now()
    where id = ${o.id} and tenant_id = ${tid} returning *`
  return u
}

// O que há agora de cada artigo de uma encomenda (para a loja acertar a montra depois de um passo que mexe no stock).
export async function disponivelDaEncomenda(tx: any, tid: string, orderId: string): Promise<{ sku: string; available: number }[]> {
  const rows = await tx`
    select i.sku, coalesce((select sum(m.qty) from stock_moves m where m.tenant_id = ${tid} and m.item_id = i.id), 0) as q
    from shop_order_lines l join stock_items i on i.id = l.item_id
    where l.tenant_id = ${tid} and l.order_id = ${orderId} order by l.position`
  return rows.map((r: any) => ({ sku: r.sku, available: Math.max(0, n3(r.q)) }))
}

// ── Uma encomenda como a oficina a vê ───────────────────────
function paraOficina(o: any, linhas: any[]) {
  const dias = Math.max(0, Math.floor((Date.now() - new Date(o.created_at).getTime()) / 86400000))
  return {
    id: o.id, reference: o.reference, test: !!o.is_test, status: o.status, createdAt: o.created_at, updatedAt: o.updated_at,
    days: dias, stale: NA_OFICINA.includes(o.status) && dias >= DIAS_PARADA,
    customer: { name: o.customer_name, phone: o.customer_phone ?? null, email: o.customer_email ?? null },
    delivery: { type: o.delivery_type, zone: o.delivery_zone ?? null, address: o.delivery_address ?? null, notes: o.delivery_notes ?? null, fee: n2(o.delivery_fee) },
    payment: { status: o.payment_status, method: o.payment_method ?? null, amount: n2(o.amount), vatRate: Number(o.vat_rate || 0),
               paidAt: o.paid_at ?? null, where: o.paid_where ?? null, by: o.collected_by ?? null },
    lines: linhas.map((l: any) => ({ itemId: l.item_id, sku: l.sku, name: l.name, unit: l.unit, qty: n3(l.qty), unitPrice: n2(l.unit_price) })),
    ready: o.ready_at ? { at: o.ready_at, by: o.ready_name ?? null } : null,
    shipped: o.shipped_at ? { at: o.shipped_at, by: o.shipped_by ?? null } : null,
    delivered: o.delivered_at ? { at: o.delivered_at, by: o.delivered_name ?? null } : null,
    returning: o.returning_at ? { at: o.returning_at, reason: o.return_reason ?? null, note: o.return_note ?? null } : null,
    returned: o.returned_at ? { at: o.returned_at, by: o.returned_name ?? null, restocked: o.restocked ?? null } : null,
    cancelled: o.cancelled_at ? { at: o.cancelled_at, by: o.cancelled_name ?? null, where: o.cancelled_where ?? null, reason: o.cancel_reason ?? null } : null,
    // estava paga e afinal não se vendeu: o dinheiro tem de voltar ao cliente
    refundDue: o.payment_status === 'paid' && ['cancelled', 'returning', 'returned'].includes(o.status),
    // …e o recebimento já estava confirmado nas contas: é preciso lançar a devolução
    ledgerKept: ['cancelled', 'returned'].includes(o.status) && !!o.ledger_entry_id,
  }
}

const COM_NOMES = (tx: any) => tx`
  select o.*, ur.full_name as ready_name, ud.full_name as delivered_name, ub.full_name as returned_name, uc.full_name as cancelled_name
  from shop_orders o
  left join users ur on ur.id = o.ready_by left join users ud on ud.id = o.delivered_by
  left join users ub on ub.id = o.returned_by left join users uc on uc.id = o.cancelled_by`

async function umaParaOficina(tx: any, tid: string, id: string) {
  const [o] = await tx`${COM_NOMES(tx)} where o.id = ${id} and o.tenant_id = ${tid}`
  if (!o) return null
  const linhas = await tx`select * from shop_order_lines where tenant_id = ${tid} and order_id = ${id} order by position`
  return paraOficina(o, linhas)
}

// Porque é que um passo já não se pode dar, em palavras para quem está ao balcão.
const JA_NAO: Record<string, string> = {
  ready: 'Esta encomenda já está dada como pronta.',
  shipped: 'Esta encomenda já saiu da oficina com o motorista.',
  delivered: 'Esta encomenda já foi entregue.',
  returning: 'Esta encomenda está a voltar: a entrega falhou.',
  returned: 'Esta encomenda foi devolvida.',
  cancelled: 'Esta encomenda foi cancelada.',
  to_ship: 'Esta encomenda ainda está por preparar.',
}

export async function shopOrderRoutes(app: FastifyInstance) {

  // ── A lista: as que estão em aberto, e as fechadas dos últimos 45 dias ──
  app.get('/shop-orders', { preHandler: [guard('stock:use')] }, async (req: any, reply) => {
    const tid = req.user.tid
    return withTenant(tid, async (tx) => {
      // o servidor novo numa base onde a migration das encomendas ainda não correu: diz-se isso, em vez de um erro sem explicação
      const ha = await seHouverEncomendas(tx, (sp) => sp`select 1 as ok from shop_orders where false`, null as any)
      if (ha === null) return reply.code(503).send({ error: 'As encomendas ainda não estão disponíveis: falta aplicar a migration 0105 na base de dados.' })
      const rows = await tx`${COM_NOMES(tx)}
        where o.tenant_id = ${tid} and (o.status = any(${ABERTAS}) or o.updated_at >= now() - interval '45 days')
        order by o.created_at desc, o.id limit 400`
      const ids = rows.map((r: any) => r.id)
      const linhas = ids.length ? await tx`select * from shop_order_lines where tenant_id = ${tid} and order_id = any(${ids}) order by order_id, position` : []
      const porEnc = new Map<string, any[]>()
      for (const l of linhas) { if (porEnc.has(l.order_id)) porEnc.get(l.order_id)!.push(l); else porEnc.set(l.order_id, [l]) }
      const todas = rows.map((r: any) => paraOficina(r, porEnc.get(r.id) || []))
      const reais = todas.filter((o: any) => !o.test)
      const conta = (s: string) => reais.filter((o: any) => o.status === s).length
      return {
        orders: todas,
        counts: { toShip: conta('to_ship'), ready: conta('ready'), shipped: conta('shipped'), returning: conta('returning'),
                  late: reais.filter((o: any) => o.stale).length, tests: todas.length - reais.length },
        staleDays: DIAS_PARADA, canManage: can(req.user.perms, 'shop:manage'),
      }
    })
  })

  // Um passo dado na oficina: tranca a encomenda, confere o estado e devolve-a como ficou.
  const passo = (caminho: string, fn: (tx: any, tid: string, o: any, req: any, reply: any) => Promise<any>) =>
    app.post(`/shop-orders/:id/${caminho}`, { preHandler: [guard('stock:use')] }, async (req: any, reply) => {
      const tid = req.user.tid
      if (!z.string().uuid().safeParse(req.params.id).success) return reply.code(404).send({ error: 'Encomenda não encontrada' })
      return withTenant(tid, async (tx) => {
        const [o] = await tx`select * from shop_orders where id = ${req.params.id} and tenant_id = ${tid} for update`
        if (!o) return reply.code(404).send({ error: 'Encomenda não encontrada' })
        const fim = await fn(tx, tid, o, req, reply)
        if (fim !== true) return fim                                      // já respondeu (uma recusa)
        return reply.send({ ok: true, order: await umaParaOficina(tx, tid, o.id) })
      })
    })

  // «Está pronta»: separada e embalada, à espera do cliente ou do motorista.
  passo('ready', async (tx, tid, o, req, reply) => {
    if (o.status === 'ready') return true
    if (o.status !== 'to_ship') return reply.code(409).send({ error: JA_NAO[o.status] || 'Esta encomenda já não está por preparar.' })
    await tx`update shop_orders set status = 'ready', ready_at = now(), ready_by = ${req.user.sub}, updated_at = now() where id = ${o.id} and tenant_id = ${tid}`
    await audit(tx, tid, req.user.sub, 'shop_order.ready', 'shop_order', o.id, { referencia: o.reference })
    return true
  })

  // «Entregue»: o cliente levantou a encomenda na oficina. Se se paga na entrega, diz-se como pagou e fica paga.
  // Uma encomenda de entrega é a loja que a fecha (o motorista entrega e recebe); o dono pode fechá-la à mão.
  passo('deliver', async (tx, tid, o, req, reply) => {
    const b = z.object({ method: z.enum(METODOS).optional() }).safeParse(req.body || {})
    if (!b.success) return reply.code(400).send({ error: 'Escolhe como o cliente pagou.' })
    if (o.status === 'delivered') return true
    const dono = can(req.user.perms, 'shop:manage')
    if (!['to_ship', 'ready', 'shipped'].includes(o.status)) return reply.code(409).send({ error: JA_NAO[o.status] || 'Esta encomenda já não se pode entregar.' })
    if (!dono && (o.delivery_type !== 'pickup' || o.status === 'shipped'))
      return reply.code(409).send({ error: 'Esta encomenda é para o motorista entregar. Quando ele a entregar e receber, a loja dá-a como entregue.' })
    let cur = o
    if (o.payment_status !== 'paid') {
      if (!b.data.method) return reply.code(400).send({ error: 'Esta encomenda paga-se na entrega: escolhe como o cliente pagou.' })
      cur = await pagarEncomenda(tx, tid, o, { metodo: b.data.method, quando: new Date(), onde: 'counter', quem: req.user.name || null,
                                               by: req.user.sub, dono: can(req.user.perms, 'pricing:manage') })
    }
    await tx`update shop_orders set status = 'delivered', delivered_at = now(), delivered_by = ${req.user.sub}, updated_at = now() where id = ${cur.id} and tenant_id = ${tid}`
    await audit(tx, tid, req.user.sub, 'shop_order.deliver', 'shop_order', o.id, { referencia: o.reference, ...(o.payment_status !== 'paid' ? { recebeu: true } : {}) })
    return true
  })

  // «Recebi a peça»: a entrega falhou e o motorista trouxe-a. Diz-se se volta ao stock (se veio estragada, não volta).
  passo('returned', async (tx, tid, o, req, reply) => {
    const b = z.object({ restock: z.boolean() }).safeParse(req.body || {})
    if (!b.success) return reply.code(400).send({ error: 'Diz se a peça volta ao stock.' })
    if (o.status === 'returned') return true
    if (o.status !== 'returning') return reply.code(409).send({ error: o.status === 'shipped' ? 'A loja ainda não disse que a entrega falhou.' : (JA_NAO[o.status] || 'Esta encomenda não está a voltar.') })
    const volta = b.data.restock && !o.is_test
    if (volta) await reporStock(tx, tid, o, req.user.sub, `Encomenda ${o.reference} devolvida`)
    await desfazerRecebimento(tx, tid, o)
    await tx`update shop_orders set status = 'returned', returned_at = now(), returned_by = ${req.user.sub}, restocked = ${b.data.restock}, updated_at = now()
             where id = ${o.id} and tenant_id = ${tid}`
    await audit(tx, tid, req.user.sub, 'shop_order.returned', 'shop_order', o.id, { referencia: o.reference, voltouAoStock: b.data.restock })
    return true
  })

  // Cancelar na oficina (o cliente desistiu, a peça afinal não está boa): pede sempre o motivo, e o stock volta.
  passo('cancel', async (tx, tid, o, req, reply) => {
    const b = z.object({ reason: z.string().trim().min(2).max(200) }).safeParse(req.body || {})
    if (!b.success) return reply.code(400).send({ error: 'Escreve o motivo do cancelamento.' })
    if (o.status === 'cancelled') return true
    if (!NA_OFICINA.includes(o.status)) return reply.code(409).send({ error: o.status === 'shipped' ? 'Esta encomenda já saiu da oficina: já não se cancela aqui. Se a entrega falhar, a loja diz que vem de volta.' : (JA_NAO[o.status] || 'Esta encomenda já não se pode cancelar.') })
    await cancelarEncomenda(tx, tid, o, { by: req.user.sub, onde: 'workshop', motivo: b.data.reason })
    await audit(tx, tid, req.user.sub, 'shop_order.cancel', 'shop_order', o.id, { referencia: o.reference, onde: 'oficina' })
    return true
  })

  // Apagar as encomendas de teste (só o dono). Não mexeram no stock nem nas contas: saem sem deixar rasto nos números.
  app.delete('/shop-orders/tests', { preHandler: [guard('shop:manage')] }, async (req: any, reply) => {
    const tid = req.user.tid
    return withTenant(tid, async (tx) => {
      const fora = await tx`delete from shop_orders where tenant_id = ${tid} and is_test = true returning id`
      if (fora.length) await audit(tx, tid, req.user.sub, 'shop_order.tests_delete', 'tenant', tid, { quantas: fora.length })
      return reply.send({ ok: true, deleted: fora.length })
    })
  })
}
