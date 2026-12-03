// ============================================================
// Lançamentos financeiros (painel de gestão do dono)
//
// Um lançamento é um movimento: despesa, receita ou movimento
// interno (transferência/reforço — não conta no resultado). Tem uma
// CATEGORIA (plano configurável por oficina, com grupo e natureza
// fixo/variável), um DEPARTAMENTO (Oficina/Remaps/Loja) ou é
// TRANSVERSAL, o MEIO de pagamento (banco/caixa/M-Pesa/...) e,
// quando o departamento trabalha em carros, o carro.
//
// Nasce na app (menu "Lançar") ou do extrato (pedaço futuro).
// Tudo financeiro sensível: só pricing:manage (o dono).
//
// Contas do mês (v113) — três ideias, pedidas pelo dono:
//   • POR PAGAR / POR RECEBER (is_open): o lançamento existe mas o dinheiro
//     ainda não mexeu. Fica nos pendentes e não entra nas contas de nenhum
//     mês. Quando é saldado (settled_on), conta no mês desse dia. É assim
//     que o que não foi pago «passa para o mês seguinte».
//   • CONFIRMADO (validated): conferido com a factura ou com o extracto, no
//     fecho do mês. Tudo nasce por confirmar. O que a equipa lança só entra
//     nas contas depois de o dono confirmar (pending_review).
//   • A DATA DE CONTA de um lançamento é coalesce(settled_on, entry_date).
//
// IVA (v114) — cada lançamento pode levar o visto «IVA incluído»
// (vat_included, com a taxa gravada em vat_rate). Só esses entram na conta
// do IVA: o IVA de um recebimento é do Estado, o de uma compra recupera-se.
// A receita, os custos e o lucro contam SEM esse IVA. Um lançamento sem o
// visto conta por inteiro na receita ou nos custos e fica fora do IVA.
// As contas são pelo dinheiro que entrou e saiu no mês (caixa).
// ============================================================
import { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { withTenant, audit, can, supabase, BUCKET } from '../lib/core.js'
import { quoteLinesTotal } from './quote.js'

function guard(perm: string) {
  return async (req: any, reply: any) => {
    try { await req.jwtVerify() } catch { return reply.code(401).send({ error: 'Não autenticado' }) }
    if (!can(req.user.perms, perm)) return reply.code(403).send({ error: 'Sem permissão', needed: perm })
  }
}

// Lançar: o dono (pricing:manage) vê e mexe em tudo; quem tem só
// ledger:own lança e vê APENAS os seus lançamentos, que ficam por
// validar. Sem totais nem painel.
function guardLedger() {
  return async (req: any, reply: any) => {
    try { await req.jwtVerify() } catch { return reply.code(401).send({ error: 'Não autenticado' }) }
    if (!can(req.user.perms, 'pricing:manage') && !can(req.user.perms, 'ledger:own'))
      return reply.code(403).send({ error: 'Sem permissão', needed: 'ledger:own' })
  }
}
const eDono = (req: any) => can(req.user.perms, 'pricing:manage')

const METHODS = ['bank', 'cash', 'mpesa', 'emola', 'card'] as const

const entrySchema = z.object({
  entryDate: z.string().optional(),
  categoryId: z.string().uuid(),
  departmentId: z.string().uuid().nullable().optional(),
  isTransversal: z.boolean().optional(),
  paymentMethod: z.enum(METHODS).nullable().optional(),
  description: z.string().max(400).nullable().optional(),
  counterparty: z.string().max(200).nullable().optional(),
  jobOrderId: z.string().uuid().nullable().optional(),
  plate: z.string().max(40).nullable().optional(),
  make: z.string().max(80).nullable().optional(),
  model: z.string().max(80).nullable().optional(),
  engine: z.string().max(60).nullable().optional(),
  cost: z.number().nonnegative().optional(),
  revenue: z.number().nonnegative().optional(),
  isOpen: z.boolean().optional(),                                             // por pagar / por receber
  dueDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),    // pagar/receber até
  vatIncluded: z.boolean().optional(),                                        // o valor já inclui IVA
})

// Taxa de IVA da oficina (0 = não cobra IVA).
export async function taxaIva(tx: any, tid: string): Promise<number> {
  const [t] = await tx`select vat_rate from tenants where id = ${tid}`
  return Number(t?.vat_rate || 0)
}
// O IVA que está dentro de um valor «com IVA incluído».
export const ivaDentro = (valor: number, taxa: number) => taxa > 0 ? Math.round(valor * taxa / (100 + taxa) * 100) / 100 : 0

// Regras de coerência entre categoria, departamento e valores.
function validar(cat: any, d: any): string | null {
  const cost = d.cost ?? 0, revenue = d.revenue ?? 0
  if (cost === 0 && revenue === 0) return 'Escreve o valor.'
  if (cost > 0 && revenue > 0) return 'Um lançamento é uma entrada OU uma saída, não as duas.'
  if (cat.flow === 'cost' && revenue > 0) return 'Esta categoria é de despesa.'
  if (cat.flow === 'revenue' && cost > 0) return 'Esta categoria é de receita.'
  if (cat.flow !== 'neutral' && !d.isTransversal && !d.departmentId) return 'Escolhe o departamento (ou marca como transversal).'
  if (cat.flow === 'neutral' && d.isOpen) return 'Um movimento interno não fica por pagar nem por receber.'
  return null
}

// ── Pagamento de um carro → lançamento automático ────────────
// Chamado pelo pagar/desmarcar da OS (mesma transação). Apaga os
// lançamentos 'os' do carro e, se há valor, recria-os repartidos pelos
// departamentos dos serviços (proporcional ao preço). Assim o painel
// tem uma só fonte de verdade e nada se conta duas vezes.
const METHOD_FROM_OS: Record<string, string> = { mpesa: 'mpesa', emola: 'emola', transfer: 'bank', cash: 'cash', pos: 'card' }
// opts.paidOn: o dia em que o cliente pagou (por defeito, hoje) — é o que decide o mês das contas.
// opts.vatIncluded: o valor pago inclui IVA (por defeito sim, se a oficina cobra IVA: o orçamento é + IVA).
export async function syncCarPaymentToLedger(tx: any, tid: string, joId: string, by: string, amount: number | null, method: string | null,
  opts: { paidOn?: string | null; vatIncluded?: boolean } = {}) {
  await tx`delete from ledger_entries where tenant_id = ${tid} and job_order_id = ${joId} and source = 'os'`
  if (!amount || amount <= 0) return
  const taxa = await taxaIva(tx, tid)
  const comIvaInc = taxa > 0 && opts.vatIncluded !== false
  const dia = opts.paidOn || null
  const [jo] = await tx`
    select jo.number, v.plate, v.brand, v.model, c.full_name as customer
    from job_orders jo left join vehicles v on v.id = jo.vehicle_id left join customers c on c.id = jo.customer_id
    where jo.id = ${joId} and jo.tenant_id = ${tid}`
  if (!jo) return
  const svcs = await tx`
    select s.department_id,
      coalesce(s.price,0) + coalesce((select sum(coalesce(i.price,0)) from job_service_items i where i.job_service_id = s.id),0) as w
    from job_services s where s.job_order_id = ${joId} and s.tenant_id = ${tid} and s.status <> 'not_done'`
  const depts = await tx`select id, slug from departments where tenant_id = ${tid} and active = true order by sort_order, name`
  if (!depts.length) return
  const fallback = (svcs.find((x: any) => x.department_id)?.department_id) || depts[0].id
  const pesos = new Map<string, number>()
  for (const x of svcs) { const d = x.department_id || fallback; pesos.set(d, (pesos.get(d) || 0) + Number(x.w || 0)) }
  const totalW = [...pesos.values()].reduce((a, b) => a + b, 0)
  const partes: [string, number][] = totalW > 0 ? [...pesos.entries()].filter(([, w]) => w > 0) : [[fallback, 1]]
  const somaW = partes.reduce((a, [, w]) => a + w, 0)
  const cats = await tx`select id, name from ledger_categories where tenant_id = ${tid} and flow = 'revenue' and active = true order by sort_order`
  let resto = Math.round(amount * 100)
  for (let k = 0; k < partes.length; k++) {
    const [deptId, w] = partes[k]
    const cent = k === partes.length - 1 ? resto : Math.round(amount * 100 * w / somaW)
    resto -= cent
    const slug = depts.find((d: any) => d.id === deptId)?.slug
    const cat = cats.find((c: any) => c.name === (slug === 'remaps' ? 'Programação e tuning' : 'Mão de obra e serviços')) || cats[0]
    await tx`
      insert into ledger_entries (tenant_id, entry_date, department_id, is_transversal, category_id, category,
        payment_method, description, counterparty, job_order_id, plate, make, model, cost, revenue, source, created_by,
        vat_included, vat_rate)
      values (${tid}, coalesce(${dia}::date, current_date), ${deptId}, false, ${cat?.id ?? null}, ${cat?.name ?? null},
        ${method ? (METHOD_FROM_OS[method] || null) : null}, ${'Pagamento ' + jo.number}, ${jo.customer ?? null},
        ${joId}, ${jo.plate ?? null}, ${jo.brand ?? null}, ${jo.model ?? null}, 0, ${cent / 100}, 'os', ${by},
        ${comIvaInc}, ${comIvaInc ? taxa : null})`
  }
}

export async function ledgerRoutes(app: FastifyInstance) {

  // ── Resumo do mês (o painel) ────────────────────────────────
  app.get('/ledger/summary', { preHandler: [guard('pricing:manage')] }, async (req: any, reply) => {
    const q = req.query as any
    const month = /^\d{4}-\d{2}$/.test(q.month || '') ? q.month : new Date().toISOString().slice(0, 7)
    const from = month + '-01'
    return withTenant(req.user.tid, async (tx) => {
      const tid = req.user.tid
      const [{ to }] = await tx`select (${from}::date + interval '1 month')::date::text as to`
      const depts = await tx`select id, name, slug, overhead_share from departments where tenant_id = ${tid} and active = true order by sort_order, name`
      const rows = await tx`
        select le.department_id, le.is_transversal, le.cost, le.revenue, le.payment_method, le.validated,
               c.nature, c.group_name, coalesce(c.counts_in_result, true) as counts
        from ledger_entries le left join ledger_categories c on c.id = le.category_id
        where le.tenant_id = ${tid} and le.ignored = false and le.pending_review = false and le.is_open = false
          and coalesce(le.settled_on, le.entry_date) >= ${from}::date and coalesce(le.settled_on, le.entry_date) < ${to}::date`

      let receitas = 0, despesas = 0, transv = 0, fixos = 0, variaveis = 0, semNatureza = 0, internos = 0
      let caixaN = 0, caixaV = 0
      const porDept = new Map<string, { receitas: number; despesas: number }>()
      const porGrupo = new Map<string, number>()
      for (const r of rows) {
        const rev = Number(r.revenue) || 0, cost = Number(r.cost) || 0
        if (r.payment_method === 'cash' && !r.validated) { caixaN++; caixaV += rev + cost }
        if (!r.counts) { internos += rev + cost; continue }
        receitas += rev; despesas += cost
        if (cost > 0) {
          if (r.nature === 'fixed') fixos += cost; else if (r.nature === 'variable') variaveis += cost; else semNatureza += cost
          const g = r.group_name || 'Sem categoria'; porGrupo.set(g, (porGrupo.get(g) || 0) + cost)
        }
        if (r.is_transversal || !r.department_id) { transv += cost - rev; continue }
        const d = porDept.get(r.department_id) || { receitas: 0, despesas: 0 }
        d.receitas += rev; d.despesas += cost; porDept.set(r.department_id, d)
      }
      const shares = depts.map((d: any) => d.overhead_share)
      const somaShares = shares.reduce((a: number, x: any) => a + (x == null ? 0 : Number(x)), 0)
      const divisaoDefinida = shares.every((x: any) => x != null) && Math.abs(somaShares - 100) < 0.01
      const departamentos = depts.map((d: any) => {
        const v = porDept.get(d.id) || { receitas: 0, despesas: 0 }
        const parteTransv = divisaoDefinida ? transv * Number(d.overhead_share) / 100 : 0
        return { id: d.id, name: d.name, share: d.overhead_share == null ? null : Number(d.overhead_share),
          receitas: v.receitas, despesas: v.despesas, margemDireta: v.receitas - v.despesas,
          transversal: parteTransv, resultado: v.receitas - v.despesas - parteTransv }
      })

      // Últimos 6 meses (resultado)
      const hist = await tx`
        select to_char(le.entry_date, 'YYYY-MM') as m, sum(le.revenue) as rev, sum(le.cost) as cost
        from ledger_entries le left join ledger_categories c on c.id = le.category_id
        where le.tenant_id = ${tid} and le.ignored = false and le.pending_review = false and coalesce(c.counts_in_result, true)
          and le.entry_date >= (${from}::date - interval '5 months') and le.entry_date < ${to}::date
        group by 1`
      const meses: any[] = []
      const [yy, mm] = month.split('-').map(Number)
      for (let k = 5; k >= 0; k--) {
        const dt = new Date(Date.UTC(yy, mm - 1 - k, 1)); const key = dt.toISOString().slice(0, 7)
        const h = hist.find((x: any) => x.m === key)
        meses.push({ month: key, resultado: h ? Number(h.rev) - Number(h.cost) : 0, temDados: !!h })
      }

      // Por receber: prontos / em QC / entregues com valor e sem pagamento
      const porReceber = await tx`
        select * from (
          select jo.id, jo.number, jo.status, v.plate, v.brand, v.model,
            coalesce((select sum(coalesce(s.price,0)) from job_services s where s.job_order_id = jo.id and s.status <> 'not_done'),0)
            + coalesce((select sum(coalesce(i.price,0)) from job_service_items i join job_services s on s.id = i.job_service_id
                        where s.job_order_id = jo.id and s.status <> 'not_done'),0) as total
          from job_orders jo left join vehicles v on v.id = jo.vehicle_id
          where jo.tenant_id = ${tid} and jo.status in ('ready','quality_check','delivered')
            and coalesce(jo.payment_status, 'unpaid') <> 'paid'
        ) x where total > 0 order by total desc`
      const [{ n: naOficina }] = await tx`select count(*)::int as n from job_orders where tenant_id = ${tid}
        and status not in ('delivered','cancelled','draft')`

      // Carros com mais margem (pagos neste mês): cobrado = valor pago;
      // gasto = tudo o que se lançou para o carro (em qualquer mês).
      const carros = await tx`
        select jo.id, jo.number, v.plate, coalesce(jo.paid_amount, 0) as cobrado,
          coalesce((select sum(le.cost) from ledger_entries le left join ledger_categories c on c.id = le.category_id
                    where le.job_order_id = jo.id and le.tenant_id = ${tid} and le.ignored = false
                      and coalesce(c.counts_in_result, true)), 0) as gasto
        from job_orders jo left join vehicles v on v.id = jo.vehicle_id
        where jo.tenant_id = ${tid} and jo.payment_status = 'paid'
          and jo.paid_at >= ${from}::date and jo.paid_at < ${to}::date`
      const topCarros = carros.map((x: any) => ({ id: x.id, number: x.number, plate: x.plate,
          cobrado: Number(x.cobrado), gasto: Number(x.gasto), margem: Number(x.cobrado) - Number(x.gasto) }))
        .sort((a: any, b: any) => b.margem - a.margem).slice(0, 8)

      return {
        month, receitas, despesas, resultado: receitas - despesas,
        fixos, variaveis, semNatureza, internos,
        transversais: transv, divisaoDefinida, departamentos,
        grupos: [...porGrupo.entries()].map(([nome, v]) => ({ nome, valor: v })).sort((a, b) => b.valor - a.valor),
        caixaPorValidar: { n: caixaN, valor: caixaV },
        meses, porReceber: porReceber.map((x: any) => ({ ...x, total: Number(x.total) })),
        totalPorReceber: porReceber.reduce((a: number, x: any) => a + Number(x.total), 0),
        naOficina, topCarros,
      }
    })
  })

  // ── Carros para ligar um lançamento (os que estão na oficina,
  //    mais os entregues nos últimos 30 dias). Procura por matrícula,
  //    número ou cliente, ignorando acentos e hífens.
  app.get('/ledger/cars', { preHandler: [guardLedger()] }, async (req: any) => {
    const q = String((req.query as any).q || '').trim()
    const like = q ? `%${q}%` : null
    const likeNorm = q ? `%${q.toUpperCase().replace(/[^A-Z0-9]/g, '')}%` : null
    return withTenant(req.user.tid, async (tx) => {
      const rows = await tx`
        select jo.id, jo.number, jo.status, v.plate, v.brand, v.model, c.full_name as customer
        from job_orders jo
        left join vehicles v on v.id = jo.vehicle_id
        left join customers c on c.id = jo.customer_id
        where jo.tenant_id = ${req.user.tid}
          and jo.status not in ('cancelled','draft')
          and (jo.status <> 'delivered' or jo.updated_at > now() - interval '30 days')
          and (${like}::text is null
               or v.plate ilike ${like} or v.plate_norm like ${likeNorm}
               or jo.number ilike ${like}
               or unaccent(coalesce(c.full_name,'')) ilike unaccent(${like}))
        order by (jo.status = 'delivered'), jo.received_at desc
        limit 30`
      return { cars: rows }
    })
  })

  // ── Gastos de um carro (para a OS): o que lancei para ele, o que
  //    recebi e o valor a cobrar. É o único sítio dos gastos do carro.
  app.get('/ledger/car/:joId', { preHandler: [guard('pricing:manage')] }, async (req: any, reply) => {
    const { joId } = req.params
    return withTenant(req.user.tid, async (tx) => {
      const [jo] = await tx`select id from job_orders where id = ${joId} and tenant_id = ${req.user.tid}`
      if (!jo) return reply.code(404).send({ error: 'Carro não encontrado' })
      const entries = await tx`
        select le.id, le.entry_date, le.cost, le.revenue, le.description, le.counterparty, le.payment_method, le.source,
               le.category_id, c.name as category_name, c.flow, coalesce(c.counts_in_result, true) as counts_in_result,
               le.department_id, d.name as department, le.is_transversal, le.validated,
               le.pending_review, (le.receipt_path is not null) as has_receipt, u.full_name as created_by_name,
               le.job_order_id, le.plate, le.make, le.model, le.engine,
               le.is_open, le.due_date, le.settled_on, le.vat_included, le.vat_rate
        from ledger_entries le
        left join ledger_categories c on c.id = le.category_id
        left join departments d on d.id = le.department_id
        left join users u on u.id = le.created_by
        where le.tenant_id = ${req.user.tid} and le.job_order_id = ${joId} and le.ignored = false
        order by le.entry_date, le.created_at`
      const taxa = await taxaIva(tx, req.user.tid)
      const ivaDoGasto = (e: any) => e.vat_included ? ivaDentro(Number(e.cost || 0), Number(e.vat_rate ?? taxa)) : 0
      // O gasto do carro conta mesmo que ainda esteja por pagar (é custo dele);
      // o recebido só conta quando o dinheiro entrou. A margem compara-se sem IVA:
      // o preço a cobrar é sem IVA e o IVA das compras recupera-se.
      const contam = entries.filter((e: any) => e.counts_in_result)
      const gastoBruto = contam.reduce((a: number, e: any) => a + Number(e.cost || 0), 0)
      const ivaGastos = contam.reduce((a: number, e: any) => a + ivaDoGasto(e), 0)
      const recebido = contam.filter((e: any) => !e.is_open).reduce((a: number, e: any) => a + Number(e.revenue || 0), 0)
      const [{ base }] = await tx`
        select coalesce((select sum(coalesce(s.price,0)) from job_services s where s.job_order_id = ${joId} and s.status <> 'not_done'),0)
             + coalesce((select sum(coalesce(i.price,0)) from job_service_items i join job_services s on s.id = i.job_service_id
                         where s.job_order_id = ${joId} and s.status <> 'not_done'),0) as base`
      // + as outras linhas do orçamento (consumíveis, diagnóstico…), como no total do carro.
      const preco = Number(base) + await quoteLinesTotal(tx, req.user.tid, [joId])
      const n2 = (x: number) => Math.round(x * 100) / 100
      return { entries: entries.map((e: any) => ({ ...e, vat: ivaDoGasto(e) })), gasto: n2(gastoBruto - ivaGastos), gastoBruto: n2(gastoBruto),
               ivaGastos: n2(ivaGastos), recebido, preco: n2(preco), vatRate: taxa }
    })
  })

  // ── Divisão dos custos transversais por departamento (%) ────
  app.put('/ledger/overhead-shares', { preHandler: [guard('pricing:manage')] }, async (req: any, reply) => {
    const p = z.object({ shares: z.array(z.object({ departmentId: z.string().uuid(), share: z.number().min(0).max(100).nullable() })) }).safeParse(req.body)
    if (!p.success) return reply.code(400).send({ error: 'Dados inválidos' })
    const lista = p.data.shares
    const todosVazios = lista.every(x => x.share == null)
    const soma = lista.reduce((a, x) => a + (x.share ?? 0), 0)
    if (!todosVazios && (lista.some(x => x.share == null) || Math.abs(soma - 100) > 0.01))
      return reply.code(400).send({ error: `As percentagens têm de somar 100% (estão a somar ${soma.toLocaleString('pt-PT')}%).` })
    return withTenant(req.user.tid, async (tx) => {
      for (const x of lista) await tx`update departments set overhead_share = ${x.share} where id = ${x.departmentId} and tenant_id = ${req.user.tid}`
      await audit(tx, req.user.tid, req.user.sub, 'ledger.overhead_shares', 'tenant', req.user.tid, { shares: lista })
      return reply.send({ ok: true })
    })
  })

  // Departamentos (Oficina/Remaps/Loja) — os mesmos da margem.
  app.get('/ledger/departments', { preHandler: [guardLedger()] }, async (req: any) => {
    return withTenant(req.user.tid, async (tx) => {
      const rows = await tx`select id, name, slug, tracks_vehicles, overhead_share from departments
                            where tenant_id = ${req.user.tid} and active = true order by sort_order, name`
      return { departments: rows }
    })
  })

  // Plano de categorias da oficina.
  app.get('/ledger/categories', { preHandler: [guardLedger()] }, async (req: any) => {
    return withTenant(req.user.tid, async (tx) => {
      const rows = await tx`select id, flow, group_name, name, nature, counts_in_result, team_visible, system_key from ledger_categories
                            where tenant_id = ${req.user.tid} and active = true order by flow, sort_order, name`
      // A taxa de IVA vai junto: quem lança precisa dela para o visto «IVA incluído».
      const vatRate = await taxaIva(tx, req.user.tid)
      if (eDono(req)) return { categories: rows, vatRate }
      // A equipa vê só as categorias que o dono abriu para ela (por defeito,
      // as do dia-a-dia). Se nenhuma estiver marcada, vê todas menos as internas.
      const abertas = rows.filter((c: any) => c.team_visible && c.flow !== 'neutral')
      return { categories: abertas.length ? abertas : rows.filter((c: any) => c.flow !== 'neutral'), vatRate }
    })
  })

  // Lançar (Ponta A — no dia-a-dia).
  app.post('/ledger', { preHandler: [guardLedger()] }, async (req: any, reply) => {
    const p = entrySchema.safeParse(req.body)
    if (!p.success) return reply.code(400).send({ error: 'Escolhe a categoria e escreve o valor.' })
    const d = p.data
    return withTenant(req.user.tid, async (tx) => {
      const [cat] = await tx`select id, flow, name, team_visible from ledger_categories where id = ${d.categoryId} and tenant_id = ${req.user.tid}`
      if (!cat) return reply.code(400).send({ error: 'Categoria inválida.' })
      const erro = validar(cat, d)
      if (erro) return reply.code(400).send({ error: erro })
      const dono = eDono(req)
      if (!dono && !cat.team_visible) {
        const [{ n }] = await tx`select count(*)::int as n from ledger_categories where tenant_id = ${req.user.tid} and active = true and team_visible = true`
        if (n > 0) return reply.code(403).send({ error: 'Essa categoria é lançada pelo dono.' })
      }
      if (!dono && cat.flow === 'neutral') return reply.code(403).send({ error: 'Movimentos internos são lançados pelo dono.' })
      if (d.jobOrderId) {
        const [car] = await tx`select v.plate, v.brand, v.model from job_orders jo left join vehicles v on v.id = jo.vehicle_id
                               where jo.id = ${d.jobOrderId} and jo.tenant_id = ${req.user.tid}`
        if (!car) return reply.code(400).send({ error: 'Esse carro não existe nesta oficina.' })
        d.plate = d.plate || car.plate; d.make = d.make || car.brand; d.model = d.model || car.model
      }
      const neutral = cat.flow === 'neutral'
      const transv = !neutral && !!d.isTransversal
      // «IVA incluído»: só em gastos e recebimentos, e só se a oficina tem taxa de IVA.
      const taxa = d.vatIncluded ? await taxaIva(tx, req.user.tid) : 0
      const comIvaInc = !neutral && !!d.vatIncluded && taxa > 0
      const [e] = await tx`
        insert into ledger_entries (tenant_id, entry_date, department_id, is_transversal, category_id, category,
          payment_method, description, counterparty, job_order_id, plate, make, model, engine,
          cost, revenue, source, created_by, pending_review, is_open, due_date, vat_included, vat_rate)
        values (${req.user.tid}, ${d.entryDate || new Date().toISOString().slice(0, 10)},
          ${neutral || transv ? null : d.departmentId}, ${transv}, ${cat.id}, ${cat.name},
          ${d.paymentMethod ?? null}, ${d.description?.trim() || null}, ${d.counterparty?.trim() || null},
          ${d.jobOrderId ?? null}, ${d.plate?.trim() || null}, ${d.make?.trim() || null}, ${d.model?.trim() || null}, ${d.engine?.trim() || null},
          ${d.cost ?? 0}, ${d.revenue ?? 0}, 'app', ${req.user.sub}, ${!dono}, ${!neutral && !!d.isOpen}, ${!neutral && d.isOpen ? (d.dueDate ?? null) : null},
          ${comIvaInc}, ${comIvaInc ? taxa : null})
        returning id`
      await audit(tx, req.user.tid, req.user.sub, 'ledger.create', 'ledger_entry', e.id, { categoria: cat.name, cost: d.cost, revenue: d.revenue })
      return reply.send({ ok: true, id: e.id, pendingReview: !dono })
    })
  })

  // Listar (por período e departamento). Base do painel e da conciliação.
  app.get('/ledger', { preHandler: [guardLedger()] }, async (req: any) => {
    const q = req.query as any
    const from = q.from || null, to = q.to || null, dept = q.departmentId || null, jo = q.jobOrderId || null
    const dono = eDono(req)
    // Quem não é dono vê só o que lançou (e nunca os pagamentos automáticos dos carros).
    const meu = dono ? null : req.user.sub
    const soPendentes = dono && q.pending === '1'
    return withTenant(req.user.tid, async (tx) => {
      const rows = await tx`
        select le.id, le.entry_date, le.department_id, d.name as department, le.is_transversal,
               le.category_id, c.name as category_name, c.group_name, c.flow, c.nature, c.counts_in_result,
               le.payment_method, le.description, le.counterparty,
               le.job_order_id, le.plate, le.make, le.model, le.engine,
               le.cost, le.revenue, le.source, le.reconciled, le.validated, le.ignored, le.created_at,
               le.is_open, le.due_date, le.settled_on, le.vat_included, le.vat_rate,
               le.pending_review, (le.receipt_path is not null) as has_receipt, le.created_by, u.full_name as created_by_name
        from ledger_entries le
        left join users u on u.id = le.created_by
        left join departments d on d.id = le.department_id
        left join ledger_categories c on c.id = le.category_id
        where le.tenant_id = ${req.user.tid}
          and (${from}::date is null or le.entry_date >= ${from}::date)
          and (${to}::date is null or le.entry_date <= ${to}::date)
          and (${dept}::uuid is null or le.department_id = ${dept}::uuid)
          and (${jo}::uuid is null or le.job_order_id = ${jo}::uuid)
          and (${meu}::uuid is null or (le.created_by = ${meu}::uuid and le.source = 'app'))
          and (${soPendentes} = false or le.pending_review = true)
        order by le.entry_date desc, le.created_at desc
        limit ${dono ? 2000 : 60}`
      return { entries: rows }
    })
  })

  // Editar (detalhar, reclassificar, conciliar, validar, ignorar).
  app.patch('/ledger/:id', { preHandler: [guardLedger()] }, async (req: any, reply) => {
    const p = entrySchema.partial().extend({
      reconciled: z.boolean().optional(), validated: z.boolean().optional(), ignored: z.boolean().optional(),
    }).safeParse(req.body)
    if (!p.success) return reply.code(400).send({ error: 'Dados inválidos' })
    const d: any = p.data
    return withTenant(req.user.tid, async (tx) => {
      const [ex] = await tx`select * from ledger_entries where id = ${req.params.id} and tenant_id = ${req.user.tid}`
      if (!ex) return reply.code(404).send({ error: 'Lançamento não encontrado' })
      if (!eDono(req)) {
        if (ex.created_by !== req.user.sub || ex.source !== 'app') return reply.code(404).send({ error: 'Lançamento não encontrado' })
        if (!ex.pending_review) return reply.code(409).send({ error: 'Este lançamento já foi confirmado. Só o dono o pode alterar.' })
        delete d.reconciled; delete d.validated; delete d.ignored
      }
      const v = (key: string, col: string) => d[key] !== undefined ? d[key] : ex[col]
      const catId = v('categoryId', 'category_id')
      const [cat] = catId ? await tx`select id, flow, name from ledger_categories where id = ${catId} and tenant_id = ${req.user.tid}` : [null]
      const merged = {
        cost: Number(v('cost', 'cost')), revenue: Number(v('revenue', 'revenue')),
        departmentId: v('departmentId', 'department_id'), isTransversal: v('isTransversal', 'is_transversal'),
        isOpen: !!v('isOpen', 'is_open'),
      }
      if (cat) { const erro = validar(cat, merged); if (erro) return reply.code(400).send({ error: erro }) }
      if (d.jobOrderId) {
        const [car] = await tx`select v.plate, v.brand, v.model from job_orders jo left join vehicles v on v.id = jo.vehicle_id
                               where jo.id = ${d.jobOrderId} and jo.tenant_id = ${req.user.tid}`
        if (!car) return reply.code(400).send({ error: 'Esse carro não existe nesta oficina.' })
        if (d.plate === undefined || d.plate === null) d.plate = car.plate
        if (d.make === undefined || d.make === null) d.make = car.brand
        if (d.model === undefined || d.model === null) d.model = car.model
      }
      const neutral = cat?.flow === 'neutral'
      const transv = !neutral && !!merged.isTransversal
      // Passar de «por pagar» para «pago» ao editar: fica saldado hoje. O contrário limpa a data.
      const aberto = !neutral && merged.isOpen
      // IVA incluído: ao ligar, grava a taxa de hoje; se já estava ligado, mantém a taxa com que nasceu.
      const querIva = !neutral && !!v('vatIncluded', 'vat_included')
      const taxaLanc = !querIva ? null : (ex.vat_included && ex.vat_rate != null ? Number(ex.vat_rate) : await taxaIva(tx, req.user.tid))
      const comIvaInc = querIva && !!taxaLanc && taxaLanc > 0
      await tx`update ledger_entries set
        entry_date = ${v('entryDate', 'entry_date')},
        category_id = ${cat?.id ?? null}, category = ${cat?.name ?? ex.category},
        department_id = ${neutral || transv ? null : merged.departmentId}, is_transversal = ${transv},
        payment_method = ${v('paymentMethod', 'payment_method')},
        description = ${v('description', 'description')}, counterparty = ${v('counterparty', 'counterparty')},
        job_order_id = ${v('jobOrderId', 'job_order_id')},
        plate = ${v('plate', 'plate')}, make = ${v('make', 'make')}, model = ${v('model', 'model')}, engine = ${v('engine', 'engine')},
        cost = ${merged.cost}, revenue = ${merged.revenue},
        reconciled = ${v('reconciled', 'reconciled')}, validated = ${v('validated', 'validated')}, ignored = ${v('ignored', 'ignored')},
        is_open = ${aberto}, due_date = ${aberto ? (d.dueDate !== undefined ? d.dueDate : ex.due_date) : null},
        settled_on = ${aberto ? null : (ex.is_open ? new Date().toISOString().slice(0, 10) : ex.settled_on)},
        vat_included = ${comIvaInc}, vat_rate = ${comIvaInc ? taxaLanc : null},
        updated_at = now()
        where id = ${req.params.id} and tenant_id = ${req.user.tid}`
      await audit(tx, req.user.tid, req.user.sub, 'ledger.update', 'ledger_entry', req.params.id, {})
      return reply.send({ ok: true })
    })
  })

  // Apagar (engano).
  app.delete('/ledger/:id', { preHandler: [guardLedger()] }, async (req: any, reply) => {
    return withTenant(req.user.tid, async (tx) => {
      const [ex] = await tx`select created_by, source, pending_review, receipt_path from ledger_entries where id = ${req.params.id} and tenant_id = ${req.user.tid}`
      if (!ex) return reply.code(404).send({ error: 'Lançamento não encontrado' })
      if (!eDono(req)) {
        if (ex.created_by !== req.user.sub || ex.source !== 'app') return reply.code(404).send({ error: 'Lançamento não encontrado' })
        if (!ex.pending_review) return reply.code(409).send({ error: 'Este lançamento já foi confirmado. Só o dono o pode apagar.' })
      }
      if (ex.receipt_path) { try { await supabase.storage.from(BUCKET).remove([ex.receipt_path]) } catch {} }
      await tx`delete from ledger_entries where id = ${req.params.id} and tenant_id = ${req.user.tid}`
      await audit(tx, req.user.tid, req.user.sub, 'ledger.delete', 'ledger_entry', req.params.id, {})
      return reply.send({ ok: true })
    })
  })

  // ── Confirmar (só o dono) ───────────────────────────────────
  // «Confirmado» = conferido com a factura ou com o extracto. Para o que a
  // equipa lançou, é também o que o faz entrar nas contas. Um lançamento
  // ainda por pagar/receber não se confirma: primeiro salda-se.
  const confirmar = async (tx: any, tid: string, by: string, ids: string[], confirmed: boolean) => {
    if (!ids.length) return 0
    const r = confirmed
      ? await tx`update ledger_entries set validated = true, validated_at = now(), validated_by = ${by},
                   reviewed_by = case when pending_review then ${by}::uuid else reviewed_by end,
                   reviewed_at = case when pending_review then now() else reviewed_at end,
                   pending_review = false, updated_at = now()
                 where tenant_id = ${tid} and id = any(${ids}::uuid[]) and is_open = false and ignored = false returning id`
      : await tx`update ledger_entries set validated = false, validated_at = null, validated_by = null, updated_at = now()
                 where tenant_id = ${tid} and id = any(${ids}::uuid[]) returning id`
    return r.length
  }

  app.post('/ledger/:id/confirm', { preHandler: [guard('pricing:manage')] }, async (req: any, reply) => {
    const b = z.object({ confirmed: z.boolean().optional() }).safeParse(req.body || {})
    if (!b.success) return reply.code(400).send({ error: 'Dados inválidos' })
    const confirmed = b.data.confirmed !== false
    return withTenant(req.user.tid, async (tx) => {
      const [ex] = await tx`select is_open from ledger_entries where id = ${req.params.id} and tenant_id = ${req.user.tid}`
      if (!ex) return reply.code(404).send({ error: 'Lançamento não encontrado' })
      if (confirmed && ex.is_open) return reply.code(409).send({ error: 'Este lançamento ainda está por pagar ou por receber. Primeiro marca-o como saldado.' })
      await confirmar(tx, req.user.tid, req.user.sub, [req.params.id], confirmed)
      await audit(tx, req.user.tid, req.user.sub, confirmed ? 'ledger.confirm' : 'ledger.unconfirm', 'ledger_entry', req.params.id, {})
      return reply.send({ ok: true })
    })
  })
  // Compatibilidade: o «validar» antigo é o confirmar de agora.
  app.post('/ledger/:id/approve', { preHandler: [guard('pricing:manage')] }, async (req: any, reply) => {
    return withTenant(req.user.tid, async (tx) => {
      const [ex] = await tx`select is_open from ledger_entries where id = ${req.params.id} and tenant_id = ${req.user.tid}`
      if (!ex) return reply.code(404).send({ error: 'Lançamento não encontrado' })
      if (ex.is_open) return reply.code(409).send({ error: 'Este lançamento ainda está por pagar ou por receber. Primeiro marca-o como saldado.' })
      await confirmar(tx, req.user.tid, req.user.sub, [req.params.id], true)
      await audit(tx, req.user.tid, req.user.sub, 'ledger.confirm', 'ledger_entry', req.params.id, {})
      return reply.send({ ok: true })
    })
  })
  app.post('/ledger/confirm-many', { preHandler: [guard('pricing:manage')] }, async (req: any, reply) => {
    const b = z.object({ ids: z.array(z.string().uuid()).min(1).max(1000) }).safeParse(req.body)
    if (!b.success) return reply.code(400).send({ error: 'Escolhe os lançamentos a confirmar.' })
    return withTenant(req.user.tid, async (tx) => {
      const n = await confirmar(tx, req.user.tid, req.user.sub, b.data.ids, true)
      await audit(tx, req.user.tid, req.user.sub, 'ledger.confirm_many', 'tenant', req.user.tid, { pedidos: b.data.ids.length, confirmados: n })
      return reply.send({ ok: true, confirmed: n })
    })
  })

  // ── Saldar: marcar como pago / recebido (só o dono) ─────────
  // Passa a contar no mês do dia em que foi saldado.
  app.post('/ledger/:id/settle', { preHandler: [guard('pricing:manage')] }, async (req: any, reply) => {
    const b = z.object({
      date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
      paymentMethod: z.enum(METHODS).nullable().optional(),
    }).safeParse(req.body || {})
    if (!b.success) return reply.code(400).send({ error: 'Data ou meio de pagamento inválidos.' })
    const hoje = new Date().toISOString().slice(0, 10)
    const dia = b.data.date || hoje
    // Tolerância de um dia: o servidor conta em UTC e a oficina pode estar umas horas à frente.
    if (dia > new Date(Date.now() + 86400000).toISOString().slice(0, 10)) return reply.code(400).send({ error: 'A data de pagamento não pode ser no futuro.' })
    return withTenant(req.user.tid, async (tx) => {
      const [ex] = await tx`select is_open, entry_date::text as entry_date from ledger_entries where id = ${req.params.id} and tenant_id = ${req.user.tid}`
      if (!ex) return reply.code(404).send({ error: 'Lançamento não encontrado' })
      if (!ex.is_open) return reply.code(409).send({ error: 'Este lançamento já estava saldado.' })
      await tx`update ledger_entries set is_open = false, settled_on = ${dia},
                 payment_method = coalesce(${b.data.paymentMethod ?? null}, payment_method),
                 reviewed_by = case when pending_review then ${req.user.sub}::uuid else reviewed_by end,
                 reviewed_at = case when pending_review then now() else reviewed_at end,
                 pending_review = false, updated_at = now()
               where id = ${req.params.id} and tenant_id = ${req.user.tid}`
      await audit(tx, req.user.tid, req.user.sub, 'ledger.settle', 'ledger_entry', req.params.id, { date: dia })
      return reply.send({ ok: true })
    })
  })

  // ── A quem se paga / de quem se recebe (sugestões ao escrever) ──
  app.get('/ledger/counterparties', { preHandler: [guardLedger()] }, async (req: any) => {
    return withTenant(req.user.tid, async (tx) => {
      const rows = await tx`
        select nome from (
          select name as nome, 0 as ord from suppliers where tenant_id = ${req.user.tid} and active = true
          union
          select counterparty as nome, 1 as ord from ledger_entries
          where tenant_id = ${req.user.tid} and counterparty is not null and counterparty <> '' and source = 'app'
        ) x group by nome order by min(ord), nome limit 300`
      return { names: rows.map((r: any) => r.nome) }
    })
  })

  // ── CONTAS DO MÊS (só o dono) ───────────────────────────────
  // Uma só chamada devolve: os lançamentos do mês (com o que falta
  // confirmar), o resultado, o que ficou por confirmar de meses antigos,
  // por onde passou o dinheiro, e os pendentes a receber e a pagar.
  // O resultado é pelo dinheiro que entrou e saiu no mês, sem o IVA dos
  // lançamentos marcados «IVA incluído»; esse IVA vai para a conta do IVA.
  app.get('/ledger/month', { preHandler: [guard('pricing:manage')] }, async (req: any) => {
    const q = req.query as any
    const month = /^\d{4}-(0[1-9]|1[0-2])$/.test(q.month || '') ? q.month : new Date().toISOString().slice(0, 7)
    const from = month + '-01'
    const tid = req.user.tid
    return withTenant(tid, async (tx) => {
      const [{ to }] = await tx`select (${from}::date + interval '1 month')::date::text as to`
      const [{ vat }] = await tx`select vat_rate as vat from tenants where id = ${tid}`
      const iva = 1 + Number(vat || 0) / 100
      const n2 = (x: number) => Math.round(x * 100) / 100
      const rows = await tx`
        select le.id, le.entry_date::text as entry_date, le.settled_on::text as settled_on, le.due_date::text as due_date, le.is_open,
               le.cost, le.revenue, le.payment_method, le.description, le.counterparty,
               le.job_order_id, le.plate, le.make, le.model, le.engine, le.source,
               le.validated, le.pending_review, (le.receipt_path is not null) as has_receipt,
               le.created_by, u.full_name as created_by_name,
               le.category_id, c.name as category_name, c.flow, c.group_name, coalesce(c.counts_in_result, true) as counts_in_result,
               c.system_key, le.vat_included, le.vat_rate,
               le.department_id, d.name as department, le.is_transversal,
               coalesce(le.settled_on, le.entry_date)::text as acct_date
        from ledger_entries le
        left join ledger_categories c on c.id = le.category_id
        left join departments d on d.id = le.department_id
        left join users u on u.id = le.created_by
        where le.tenant_id = ${tid} and le.ignored = false
          and ( le.is_open = true
             or (coalesce(le.settled_on, le.entry_date) >= ${from}::date and coalesce(le.settled_on, le.entry_date) < ${to}::date) )
        order by coalesce(le.settled_on, le.entry_date), le.created_at`
      // vat = o IVA que está dentro do valor (0 se o lançamento não tem o visto).
      const taxaOficina = Number(vat || 0)
      const num = (r: any) => {
        const cost = Number(r.cost) || 0, revenue = Number(r.revenue) || 0
        const t = r.vat_included && r.counts_in_result ? Number(r.vat_rate ?? taxaOficina) : 0
        return { ...r, cost, revenue, vat_included: t > 0, vat_rate: t > 0 ? t : null, vat: ivaDentro(cost + revenue, t) }
      }
      const todos = rows.map(num)
      const doMes = todos.filter((r: any) => !r.is_open && r.acct_date >= from && r.acct_date < to)
      const temCarro = (r: any) => !!(r.job_order_id || r.plate)

      // Resultado — só o que foi pago/recebido no mês e já conta.
      let entrou = 0, saiu = 0, receita = 0, custosCarros = 0, despesasOficina = 0, internos = 0, equipaN = 0, equipaV = 0
      let ivaCobrado = 0, ivaSuportado = 0, ivaEntregue = 0, comIvaN = 0
      const meios = new Map<string, { entrou: number; saiu: number; n: number; porConfirmar: number }>()
      const porDept = new Map<string, { receita: number; custos: number }>()   // '' = toda a oficina
      for (const r of doMes) {
        if (r.pending_review) { equipaN++; equipaV += r.cost + r.revenue; continue }
        const m = meios.get(r.payment_method || 'none') || { entrou: 0, saiu: 0, n: 0, porConfirmar: 0 }
        m.entrou += r.revenue; m.saiu += r.cost; m.n++; if (!r.validated) m.porConfirmar++
        meios.set(r.payment_method || 'none', m)
        if (!r.counts_in_result) {
          internos += r.cost + r.revenue
          if (r.system_key === 'vat_payment') ivaEntregue += r.cost - r.revenue
          continue
        }
        entrou += r.revenue; saiu += r.cost
        // Sem o IVA: o de um recebimento é do Estado, o de uma compra recupera-se.
        const recLiq = r.revenue > 0 ? r.revenue - r.vat : 0
        const custoLiq = r.cost > 0 ? r.cost - r.vat : 0
        if (r.vat > 0) { comIvaN++; if (r.revenue > 0) ivaCobrado += r.vat; else ivaSuportado += r.vat }
        receita += recLiq
        if (r.cost > 0) { if (temCarro(r)) custosCarros += custoLiq; else despesasOficina += custoLiq }
        const chave = r.is_transversal || !r.department_id ? '' : r.department_id
        const dp = porDept.get(chave) || { receita: 0, custos: 0 }
        dp.receita += recLiq; dp.custos += custoLiq; porDept.set(chave, dp)
      }
      // Por departamento (sem IVA): a receita e os custos directos de cada um.
      // As despesas de toda a oficina ficam numa linha à parte — não se repartem.
      const depts = await tx`select id, name from departments where tenant_id = ${tid} and active = true order by sort_order, name`
      const linhaDept = (id: string, name: string) => {
        const v = porDept.get(id) || { receita: 0, custos: 0 }
        return { id: id || null, name, receita: n2(v.receita), custos: n2(v.custos), lucro: n2(v.receita - v.custos) }
      }
      const departamentos = depts.map((d: any) => linhaDept(d.id, d.name))
      // Lançamentos de departamentos entretanto desactivados não podem desaparecer da soma.
      for (const [id] of porDept) {
        if (id && !depts.some((d: any) => d.id === id)) {
          const nome = doMes.find((r: any) => r.department_id === id)?.department || 'Outro departamento'
          departamentos.push(linhaDept(id, nome))
        }
      }
      const geral = linhaDept('', 'Toda a oficina')

      // Facturação — o que se facturou no mês, pago ou não: os carros entregues
      // (valor com IVA) e as outras receitas lançadas com data deste mês.
      const entregues = await tx`
        select coalesce(sum(
            coalesce((select sum(coalesce(s.price,0)) from job_services s where s.job_order_id = jo.id and s.tenant_id = ${tid} and s.status <> 'not_done'),0)
          + coalesce((select sum(coalesce(i.price,0)) from job_service_items i join job_services s on s.id = i.job_service_id
                      where s.job_order_id = jo.id and s.tenant_id = ${tid} and s.status <> 'not_done'),0)
          + coalesce((select sum(l.amount) from job_quote_lines l where l.job_order_id = jo.id and l.tenant_id = ${tid} and l.skipped = false),0)
        ), 0) as net, count(*)::int as n
        from job_orders jo
        where jo.tenant_id = ${tid} and jo.status = 'delivered' and jo.delivered_at >= ${from}::date and jo.delivered_at < ${to}::date`
      const [outras] = await tx`
        select coalesce(sum(le.revenue), 0) as v from ledger_entries le left join ledger_categories c on c.id = le.category_id
        where le.tenant_id = ${tid} and le.ignored = false and le.pending_review = false and le.source <> 'os' and le.job_order_id is null
          and le.revenue > 0 and coalesce(c.counts_in_result, true)
          and le.entry_date >= ${from}::date and le.entry_date < ${to}::date`
      const facturadoCarros = n2(Number(entregues[0]?.net || 0) * iva)
      const facturacao = n2(facturadoCarros + Number(outras?.v || 0))

      // Por confirmar de meses anteriores (para não ficar nada esquecido).
      const antigos = await tx`
        select to_char(coalesce(le.settled_on, le.entry_date), 'YYYY-MM') as m, count(*)::int as n, coalesce(sum(le.cost + le.revenue), 0) as valor
        from ledger_entries le
        where le.tenant_id = ${tid} and le.ignored = false and le.is_open = false and le.validated = false
          and coalesce(le.settled_on, le.entry_date) < ${from}::date
        group by 1 order by 1`

      // A receber: carros prontos ou entregues por pagar (falta = total com IVA − o que já entrou)…
      const carros = await tx`
        select jo.id, jo.number, jo.status, jo.delivered_at, v.plate, v.brand, v.model, c.full_name as customer,
            coalesce((select sum(coalesce(s.price,0)) from job_services s where s.job_order_id = jo.id and s.tenant_id = ${tid} and s.status <> 'not_done'),0)
          + coalesce((select sum(coalesce(i.price,0)) from job_service_items i join job_services s on s.id = i.job_service_id
                      where s.job_order_id = jo.id and s.tenant_id = ${tid} and s.status <> 'not_done'),0)
          + coalesce((select sum(l.amount) from job_quote_lines l where l.job_order_id = jo.id and l.tenant_id = ${tid} and l.skipped = false),0) as net,
            coalesce((select sum(le.revenue) from ledger_entries le where le.job_order_id = jo.id and le.tenant_id = ${tid}
                      and le.ignored = false and le.is_open = false and le.pending_review = false),0) as recebido
        from job_orders jo
        left join vehicles v on v.id = jo.vehicle_id
        left join customers c on c.id = jo.customer_id
        where jo.tenant_id = ${tid} and jo.status in ('ready','delivered') and coalesce(jo.payment_status, 'unpaid') <> 'paid'
        order by jo.delivered_at nulls last, jo.received_at`
      const comFalta = carros.map((x: any) => {
        const total = n2(Number(x.net) * iva), recebido = Number(x.recebido) || 0
        return { id: x.id, number: x.number, status: x.status, deliveredAt: x.delivered_at, plate: x.plate, brand: x.brand, model: x.model,
                 customer: x.customer, total, recebido, falta: n2(total - recebido) }
      }).filter((x: any) => x.falta > 0.009)
      // Um carro fechado em massa (sem registo de entrega) foi arrumação, não uma entrega:
      // não se assume que é dívida. Fica à parte, para o dono decidir caso a caso.
      const aReceberCarros = comFalta.filter((x: any) => x.status !== 'delivered' || x.deliveredAt)
      const semRegisto = comFalta.filter((x: any) => x.status === 'delivered' && !x.deliveredAt)
      // …e o que foi lançado como «por receber» / «por pagar».
      const aReceberOutros = todos.filter((r: any) => r.is_open && r.revenue > 0)
      const aPagar = todos.filter((r: any) => r.is_open && r.cost > 0)

      return {
        month, vatRate: Number(vat || 0),
        results: { facturacao, facturadoCarros, carrosEntregues: entregues[0]?.n || 0,
                   entrou: n2(entrou), saiu: n2(saiu),
                   receita: n2(receita), custosCarros: n2(custosCarros),
                   lucro: n2(receita - custosCarros), despesasOficina: n2(despesasOficina),
                   lucroLiquido: n2(receita - custosCarros - despesasOficina), internos: n2(internos) },
        // IVA do mês: só dos lançamentos com o visto «IVA incluído» que já contam.
        iva: { cobrado: n2(ivaCobrado), suportado: n2(ivaSuportado), saldo: n2(ivaCobrado - ivaSuportado),
               entregue: n2(ivaEntregue), lancamentos: comIvaN },
        departamentos, geral,
        equipa: { n: equipaN, valor: n2(equipaV) },
        entries: doMes,
        porConfirmar: doMes.filter((r: any) => !r.validated).length,
        anteriores: antigos.map((a: any) => ({ month: a.m, n: a.n, valor: n2(Number(a.valor)) })),
        meios: [...meios.entries()].map(([method, m]) => ({ method, entrou: n2(m.entrou), saiu: n2(m.saiu), n: m.n, porConfirmar: m.porConfirmar })),
        aReceber: { carros: aReceberCarros, outros: aReceberOutros, semRegisto,
                    total: n2(aReceberCarros.reduce((a: number, x: any) => a + x.falta, 0) + aReceberOutros.reduce((a: number, r: any) => a + r.revenue, 0)) },
        aPagar: { entries: aPagar, total: n2(aPagar.reduce((a: number, r: any) => a + r.cost, 0)) },
      }
    })
  })

  // ── Factura / recibo (foto) ─────────────────────────────────
  // A imagem vem já reduzida pelo telemóvel. Quem não é dono só
  // anexa aos seus lançamentos.
  app.post('/ledger/:id/receipt', { preHandler: [guardLedger()] }, async (req: any, reply) => {
    const b = z.object({ imageBase64: z.string().min(100).max(1_300_000) }).safeParse(req.body)
    if (!b.success) return reply.code(400).send({ error: 'Fotografia em falta ou demasiado grande.' })
    const ex = await withTenant(req.user.tid, async (tx) => {
      const [e] = await tx`select id, created_by, source, receipt_path from ledger_entries where id = ${req.params.id} and tenant_id = ${req.user.tid}`
      return e
    })
    if (!ex || (!eDono(req) && (ex.created_by !== req.user.sub || ex.source !== 'app')))
      return reply.code(404).send({ error: 'Lançamento não encontrado' })
    const path = `${req.user.tid}/ledger/${ex.id}-${Date.now()}.jpg`
    const { error } = await supabase.storage.from(BUCKET).upload(path, Buffer.from(b.data.imageBase64, 'base64'), { contentType: 'image/jpeg' })
    if (error) return reply.code(500).send({ error: 'Não foi possível guardar a factura.' })
    if (ex.receipt_path) { try { await supabase.storage.from(BUCKET).remove([ex.receipt_path]) } catch {} }
    return withTenant(req.user.tid, async (tx) => {
      await tx`update ledger_entries set receipt_path = ${path}, updated_at = now() where id = ${ex.id} and tenant_id = ${req.user.tid}`
      return reply.send({ ok: true })
    })
  })

  app.get('/ledger/:id/receipt', { preHandler: [guardLedger()] }, async (req: any, reply) => {
    const ex = await withTenant(req.user.tid, async (tx) => {
      const [e] = await tx`select created_by, source, receipt_path from ledger_entries where id = ${req.params.id} and tenant_id = ${req.user.tid}`
      return e
    })
    if (!ex || !ex.receipt_path || (!eDono(req) && (ex.created_by !== req.user.sub || ex.source !== 'app')))
      return reply.code(404).send({ error: 'Sem factura' })
    const { data, error } = await supabase.storage.from(BUCKET).createSignedUrl(ex.receipt_path, 3600)
    if (error || !data?.signedUrl) return reply.code(500).send({ error: 'Não foi possível abrir a factura.' })
    return { url: data.signedUrl }
  })
}
