// ============================================================
// "Hoje" — o ecrã de entrada (v105).
//
// Em vez de um painel igual para todos, responde a uma pergunta:
// «o que está à minha espera?». Cada bloco só aparece a quem o pode
// resolver (pelas permissões do papel, nunca pelo nome do papel —
// cada oficina configura os seus papéis).
// ============================================================
import { FastifyInstance } from 'fastify'
import { withTenant, can } from '../lib/core.js'
import { pagamentoDoCarro } from './os.js'
import { expirarMarcacoes } from '../lib/marcacoes.js'
import { stockPorVer } from '../lib/stock.js'
import { seHouverIdas } from './handover.js'
import { seHouverEncomendas, DIAS_PARADA } from '../lib/encomendas.js'
import { porLembrar } from './reminders.js'

export async function todayRoutes(app: FastifyInstance) {
  app.get('/today', async (req: any, reply) => {
    try { await req.jwtVerify() } catch { return reply.code(401).send({ error: 'Não autenticado' }) }
    const perms = req.user.perms
    // (v134) Quem só trata do stock e das encomendas da loja (o perfil «Vendedor») também tem um «Hoje»: sem carros
    // nenhuns, só com o que é dele. Até aqui recebia «sem permissão» e o ecrã de entrada ficava a carregar para sempre.
    const veCarros = can(perms, 'reception:read')
    if (!veCarros && !can(perms, 'stock:read')) return reply.code(403).send({ error: 'Sem permissão', needed: 'reception:read' })
    const tid = req.user.tid, me = req.user.sub
    const dono = can(perms, 'pricing:manage')

    return withTenant(tid, async (tx) => {
      // As marcações que passaram o prazo sem serem tratadas saem das listas (v122).
      if (veCarros) await expirarMarcacoes(tx, tid)
      // Carros na oficina, já com a fase "humana" calculada.
      const cars = !veCarros ? [] : await tx`
        select jo.id, jo.number, jo.status, jo.payment_status, jo.diag_submitted_by,
               v.plate, v.brand, v.model, c.full_name as customer,
               (qc.status = 'approved') as qc_ok,
               greatest(jo.updated_at,
                 coalesce((select max(l.changed_at) from jo_state_log l where l.job_order_id = jo.id), jo.updated_at),
                 coalesce((select max(t.changed_at) from job_service_transitions t
                           join job_services s on s.id = t.job_service_id where s.job_order_id = jo.id), jo.updated_at)
               ) as last_move
        from job_orders jo
        left join vehicles v on v.id = jo.vehicle_id
        left join customers c on c.id = jo.customer_id
        left join qc_checks qc on qc.job_order_id = jo.id and qc.tenant_id = jo.tenant_id
        where jo.tenant_id = ${tid} and jo.status not in ('draft','delivered','cancelled')
        order by jo.received_at`

      const fase = (r: any) =>
        ['awaiting_diagnosis', 'in_diagnosis', 'diagnosis_review', 'reception'].includes(r.status) ? 'diagnosis'
        : ['awaiting_quote', 'quote_sent'].includes(r.status) ? 'quote'
        : ['approved', 'in_progress'].includes(r.status) ? 'working'
        : r.status === 'quality_check' || (r.status === 'ready' && !r.qc_ok) ? 'qc'
        : 'ready'
      const pipeline: Record<string, number> = { diagnosis: 0, quote: 0, working: 0, qc: 0, ready: 0 }
      for (const r of cars) pipeline[fase(r)]++

      const mini = (r: any) => ({ id: r.id, plate: r.plate, brand: r.brand, model: r.model })
      const needs: any[] = []
      const add = (key: string, lista: any[], extra: any = {}) => {
        if (lista.length) needs.push({ key, count: lista.length, cars: lista.slice(0, 3).map(mini), ...extra })
      }

      // Dar preço ao orçamento — só quem define preços.
      if (dono) add('price', cars.filter((r: any) => r.status === 'awaiting_quote'))

      // Autorizar diagnósticos submetidos por outra pessoa.
      if (can(perms, 'os:manage'))
        add('authorize', cars.filter((r: any) => r.status === 'diagnosis_review' && r.diag_submitted_by !== me))

      // Controlo de qualidade por fazer.
      if (can(perms, 'qc:approve')) add('qc', cars.filter((r: any) => fase(r) === 'qc'))

      // Prontos e por cobrar.
      if (can(perms, 'payment:register')) {
        const candidatos = cars.filter((r: any) => fase(r) === 'ready' && r.payment_status !== 'paid')
        // o total de cada carro como o orçamento o dá: com IVA só nos que levam IVA (v123)
        // (v126) Um carro cujos recebimentos lançados já cobrem o total não está «por cobrar»: sai desta lista.
        let total: number | null = null
        const lista: any[] = []
        for (const r of candidatos) {
          const p = await pagamentoDoCarro(tx, tid, r.id)
          if (p?.quitado) continue
          lista.push(r); total = (total || 0) + (p?.total || 0)
        }
        if (total != null) total = Math.round(total * 100) / 100
        add('collect', lista, { total })
      }

      // Lançamentos da equipa por validar — só o dono.
      if (dono) {
        const [p] = await tx`select count(*)::int as n from ledger_entries where tenant_id = ${tid} and pending_review = true`
        if (p?.n) needs.push({ key: 'ledger', count: p.n, cars: [] })
      }

      // (v127) Stock — só o dono: artigos com a quantidade abaixo de zero (é preciso contar) e peças do stock, em carros
      // que ainda cá estão, sem preço, de um serviço dado como não feito ou juntas depois de o pagamento estar confirmado.
      if (dono) {
        const sv = await stockPorVer(tx, tid)
        if (sv.negativos + sv.pecas > 0) needs.push({ key: 'stock', count: sv.negativos + sv.pecas, cars: [], negatives: sv.negativos, parts: sv.pecas })
      }

      // (v133) Encomendas da loja online — quem trata do stock: as que estão por preparar, as peças que vêm de volta
      // (a entrega falhou) e as que estão prontas há uma semana ou mais sem ninguém as vir buscar.
      // «late» conta as que estão por sair da oficina há esse tempo. As de teste não contam.
      if (can(perms, 'stock:use')) {
        const [e] = await seHouverEncomendas(tx, (sp) => sp`
          select count(*) filter (where status in ('to_ship', 'returning') or created_at <= now() - make_interval(days => ${DIAS_PARADA}))::int as tratar,
                 count(*) filter (where status = 'to_ship')::int as preparar,
                 count(*) filter (where status = 'returning')::int as voltar,
                 count(*) filter (where status in ('to_ship', 'ready') and created_at <= now() - make_interval(days => ${DIAS_PARADA}))::int as paradas
          from shop_orders where tenant_id = ${tid} and is_test = false and status in ('to_ship', 'ready', 'returning')`, [] as any[])
        if (e?.tratar) needs.push({ key: 'shop_orders', count: e.tratar, cars: [], toShip: e.preparar, returning: e.voltar, late: e.paradas, staleDays: DIAS_PARADA })
      }

      // (v129) Carros que estão num fornecedor — quem gere os carros: para nenhum ficar esquecido lá fora.
      // «late» conta os que lá estão há mais dias do que o prazo de «parado» da oficina.
      if (can(perms, 'os:manage')) {
        const fora: any[] = await seHouverIdas(tx, (sp) => sp`
          select jo.id, v.plate, v.brand, v.model, h.provider_name, h.out_at
          from car_handovers h join job_orders jo on jo.id = h.job_order_id left join vehicles v on v.id = jo.vehicle_id
          where h.tenant_id = ${tid} and h.status = 'out' and jo.status not in ('draft', 'delivered', 'cancelled')
          order by h.out_at`, [])
        if (fora.length) {
          const [{ stale_days: prazoFora }] = await tx`select stale_days from tenants where id = ${tid}`
          const diasFora = (d: any) => Math.max(0, Math.floor((Date.now() - new Date(d).getTime()) / 86400000))
          needs.push({ key: 'outside', count: fora.length, late: fora.filter((r: any) => diasFora(r.out_at) >= prazoFora).length,
                       cars: fora.slice(0, 3).map((r: any) => ({ ...mini(r), provider: r.provider_name, days: diasFora(r.out_at), since: r.out_at })) })
        }
      }
      // (v129) Levantamentos em que alguma coisa não bateu, ainda por ver — só o dono.
      if (dono) {
        const mal: any[] = await seHouverIdas(tx, (sp) => sp`
          select jo.id, v.plate, v.brand, v.model, h.provider_name
          from car_handovers h join job_orders jo on jo.id = h.job_order_id left join vehicles v on v.id = jo.vehicle_id
          where h.tenant_id = ${tid} and h.status = 'back' and h.back_result = 'problems' and h.seen_at is null and jo.status <> 'cancelled'
          order by h.back_at desc`, [])
        if (mal.length) needs.push({ key: 'handover_problems', count: mal.length, cars: mal.slice(0, 3).map((r: any) => ({ ...mini(r), provider: r.provider_name })) })
      }

      // Recepção: marcações de hoje (ou em atraso) e entradas por acabar.
      if (can(perms, 'reception:create')) {
        const [b] = await tx`
          select count(*) filter (where booking_date is not null and coalesce(booking_status,'') <> 'cancelled'
                                    and booking_date::date <= current_date)::int as bookings,
                 count(*) filter (where booking_date is null)::int as drafts
          from job_orders where tenant_id = ${tid} and status = 'draft'`
        // + as marcações simples (sem ficha ainda) de hoje, em atraso ou sem data
        const [l] = await tx`select count(*)::int as n from quick_bookings
          where tenant_id = ${tid} and status = 'pending' and (booking_date is null or booking_date::date <= current_date)`
        const nMarc = (b?.bookings || 0) + (l?.n || 0)
        if (nMarc) needs.push({ key: 'bookings', count: nMarc, cars: [] })
        if (b?.drafts) needs.push({ key: 'drafts', count: b.drafts, cars: [] })
        // (v137) revisões a chegar, por lembrar ao cliente. Se a conta falhar, o «Hoje» abre na mesma, sem este aviso.
        // (corre num ponto de salvaguarda: um erro aqui não estraga o resto da transacção)
        try { const n = await (tx as any).savepoint((sp: any) => porLembrar(sp, tid)); if (n) needs.push({ key: 'service_reminders', count: n, cars: [] }) } catch { /* fica sem o aviso */ }
      }

      // Os meus serviços por fazer (quem está atribuído ao trabalho).
      const meus = !veCarros ? [] : await tx`
        select distinct jo.id, v.plate, v.brand, v.model
        from job_service_workers w
        join job_services s on s.id = w.job_service_id
        join job_orders jo on jo.id = s.job_order_id
        left join vehicles v on v.id = jo.vehicle_id
        where w.tenant_id = ${tid} and w.user_id = ${me}
          and s.status not in ('done','not_done')
          and jo.status not in ('draft','delivered','cancelled','ready')`
      if (meus.length) needs.push({ key: 'mine', count: meus.length, cars: meus.slice(0, 3).map(mini) })

      // ── PENDENTES PARADOS ──────────────────────────────────────
      // Carros, marcações e entradas por acabar sem movimento há mais dias
      // do que o prazo da oficina. Cada um precisa de tratamento: avançar
      // ou ser justificado (a justificação caduca). Só para quem gere.
      let stale: any = null
      if (can(perms, 'os:manage')) {
        const [{ stale_days: prazo }] = await tx`select stale_days from tenants where id = ${tid}`
        const agora = Date.now()
        const dias = (d: any) => Math.floor((agora - new Date(d).getTime()) / 86400000)
        const drafts = await tx`
          select jo.id, jo.number, jo.booking_date, jo.updated_at, v.plate, v.brand, v.model, c.full_name as customer
          from job_orders jo left join vehicles v on v.id = jo.vehicle_id left join customers c on c.id = jo.customer_id
          where jo.tenant_id = ${tid} and jo.status = 'draft' and coalesce(jo.booking_status, '') <> 'cancelled'`
        const todos = [
          ...cars.map((r: any) => ({ ...mini(r), number: r.number, customer: r.customer, status: r.status, kind: 'car', days: dias(r.last_move), since: r.last_move })),
          ...drafts.map((r: any) => r.booking_date
            ? { ...mini(r), number: r.number, customer: r.customer, status: 'draft', kind: 'booking', days: dias(r.booking_date), since: r.booking_date }
            : { ...mini(r), number: r.number, customer: r.customer, status: 'draft', kind: 'draft', days: dias(r.updated_at), since: r.updated_at }),
        ].filter((r: any) => r.days >= prazo)
        // marcações simples cuja data já passou há mais dias do que o prazo: têm de
        // ser tratadas na própria marcação (chegou, remarcar ou cancelar) — não se justificam.
        const leads = await tx`
          select id, customer_name, customer_phone, make, model, plate, booking_date from quick_bookings
          where tenant_id = ${tid} and status = 'pending' and booking_date is not null`
        const leadsParados = leads.map((r: any) => ({ id: r.id, plate: r.plate, brand: r.make, model: r.model, number: null,
            customer: r.customer_name || r.customer_phone, status: 'draft', kind: 'lead', days: dias(r.booking_date), since: r.booking_date }))
          .filter((r: any) => r.days >= prazo)
        const acks = todos.length ? await tx`
          select distinct on (a.job_order_id) a.job_order_id, a.reason, a.note, a.snooze_until, a.created_at, u.full_name as by_name
          from stale_acks a left join users u on u.id = a.user_id
          where a.tenant_id = ${tid} and a.job_order_id = any(${todos.map((r: any) => r.id)}) and a.snooze_until > now()
          order by a.job_order_id, a.created_at desc` : []
        const porId = new Map<string, any>(acks.map((a: any) => [a.job_order_id, a] as [string, any]))
        const untreated: any[] = [], treated: any[] = []
        for (const r of todos.sort((a: any, b: any) => b.days - a.days)) {
          const a: any = porId.get(r.id)
          // só vale a justificação dada DEPOIS do último movimento
          if (a && new Date(a.created_at).getTime() >= new Date(r.since).getTime())
            treated.push({ ...r, reason: a.reason, note: a.note, until: a.snooze_until, by: a.by_name })
          else untreated.push(r)
        }
        untreated.push(...leadsParados)
        untreated.sort((a: any, b: any) => b.days - a.days)
        stale = { days: prazo, untreated, treated }
      }

      // ── NO PARQUE (v111) ───────────────────────────────────────
      // A lista dos carros que estão na oficina, para abrir qualquer um
      // com um toque. Sem valores: é visível a toda a equipa.
      const [{ stale_days: prazoParado }] = await tx`select stale_days from tenants where id = ${tid}`
      const meusIds = new Set(meus.map((r: any) => r.id))
      const hojeMs = Date.now()
      const carsOut = cars.map((r: any) => {
        const days = Math.floor((hojeMs - new Date(r.last_move).getTime()) / 86400000)
        return { ...mini(r), number: r.number, customer: r.customer, status: r.status, phase: fase(r),
                 days, stale: days >= prazoParado, mine: meusIds.has(r.id) }
      })

      // ── MARCAÇÕES (v111) ───────────────────────────────────────
      // As que já passaram e continuam por tratar, as de hoje e as dos
      // próximos 7 dias — com ficha (rascunho) ou simples. Só para a recepção.
      let bookings: any[] | null = null
      if (can(perms, 'reception:create')) {
        const fichas = await tx`
          select jo.id, jo.booking_date, v.plate, v.brand, v.model, c.full_name as customer, c.phone
          from job_orders jo left join vehicles v on v.id = jo.vehicle_id left join customers c on c.id = jo.customer_id
          where jo.tenant_id = ${tid} and jo.status = 'draft' and jo.booking_date is not null
            and coalesce(jo.booking_status, '') <> 'cancelled' and jo.booking_date < now() + interval '8 days'`
        const simples = await tx`
          select id, booking_date, plate, make as brand, model, customer_name as customer, customer_phone as phone
          from quick_bookings
          where tenant_id = ${tid} and status = 'pending' and (booking_date is null or booking_date < now() + interval '8 days')`
        bookings = [
          ...fichas.map((r: any) => ({ ...r, simple: false })),
          ...simples.map((r: any) => ({ ...r, simple: true })),
        ].sort((a: any, b: any) => (a.booking_date ? new Date(a.booking_date).getTime() : Infinity) - (b.booking_date ? new Date(b.booking_date).getTime() : Infinity))
      }

      return { inShop: cars.length, pipeline, needs, stale, cars: carsOut, bookings, ...(veCarros ? {} : { noCars: true }) }
    })
  })
}
