// ============================================================
// Salários (v119) — só o dono
//
// As pessoas a quem a oficina paga, as regras e a folha de cada mês.
// A folha de um mês em rascunho não está guardada em lado nenhum: calcula-se
// na hora (lib/folha.ts) a partir de
//   • o que cada pessoa ganha (staff, staff_extras),
//   • o horário e os dias fechados (tenants.work_rules, closed_days),
//   • o que o dono escreveu para esse mês (payroll_inputs: faltas, dias dados,
//     horas em falta, acertos, valor à mão),
//   • e a comissão, que vem das Contas do mês (a percentagem do departamento
//     sobre a linha «antes dos salários»).
// Fechar a folha guarda o cálculo como ficou (payroll_runs.snapshot) e lança
// os salários nas contas (ledger_entries com source = 'payroll'): já pagos,
// por pagar, ou nada (quando o dono já os lançou à mão). Reabrir apaga esses
// lançamentos e volta ao rascunho.
//
// (v131, v132) COMISSÕES SÓ COM O QUE SOBRA DO MÊS — pedido do dono a 21 Dez 2026: «se a saúde da empresa estiver mal,
// ou quase no negativo, cortamos os bónus […] nesse mês, porque o bónus é somente enquanto houver dinheiro». A comissão
// calcula-se sobre o departamento, que não vê a empresa toda: com a regra ligada (Regras; vem desligada), só se paga
// se o que sobra do mês — depois do resto da folha e da reserva que o dono escrever — chegar para ela. Quando não
// chega, não se paga nenhuma («prefiro o corta tudo», disse o dono no mesmo dia) ou, se a oficina assim escolher,
// paga-se o que houver. A conta está em lib/folha.ts (repartirComissoes); a folha mostra-a linha a linha e guarda-a
// quando fecha.
// ============================================================
import { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { withTenant, audit, can, supabase, BUCKET } from '../lib/core.js'
import { contasDoMes, donoConfirma, erroDeData, chaveNome } from './ledger.js'
import { n2, diasDoMes, lerRegras, calcularPessoa, repartirComissoes, horasDoMes, SEM_ENTRADAS, type Pessoa, type Entradas, type Contexto } from '../lib/folha.js'

function guard(perm: string) {
  return async (req: any, reply: any) => {
    try { await req.jwtVerify() } catch { return reply.code(401).send({ error: 'Não autenticado' }) }
    if (!can(req.user.perms, perm)) return reply.code(403).send({ error: 'Sem permissão', needed: perm })
  }
}

const MES = /^\d{4}-(0[1-9]|1[0-2])$/
const DIA = /^\d{4}-\d{2}-\d{2}$/
const HORA = /^([01]\d|2[0-3]):[0-5]\d$/
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const METODOS = ['bank', 'cash', 'mpesa', 'emola', 'card'] as const
const MESES_PT = ['Janeiro', 'Fevereiro', 'Março', 'Abril', 'Maio', 'Junho', 'Julho', 'Agosto', 'Setembro', 'Outubro', 'Novembro', 'Dezembro']
export const nomeDoMes = (m: string) => `${MESES_PT[Number(m.slice(5, 7)) - 1]} de ${m.slice(0, 4)}`
const mesMin = (m: string) => nomeDoMes(m).toLowerCase()
const hojeIso = () => new Date().toISOString().slice(0, 10)
const mesSeguinte = (m: string) => { const [y, mm] = m.split('-').map(Number); const i = y * 12 + mm; return `${Math.floor(i / 12)}-${String(i % 12 + 1).padStart(2, '0')}` }
const dataExiste = (d: string) => { const r = new Date(d + 'T00:00:00Z'); return !isNaN(r.getTime()) && r.toISOString().slice(0, 10) === d }
const lista = (ids: string[]) => '{' + ids.join(',') + '}'
const json = (v: any) => typeof v === 'string' ? (() => { try { return JSON.parse(v) } catch { return null } })() : v

// ── Ler da base de dados o que a conta precisa ──────────────
type PessoaBD = Pessoa & { active: boolean; sort_order: number; department: string | null }
async function pessoas(tx: any, tid: string): Promise<PessoaBD[]> {
  const rows = await tx`
    select s.id, s.name, s.role_title, s.department_id, d.name as department, s.base_salary, s.attendance_applies, s.commission_department_id, s.commission_share,
           s.started_on::text as started_on, s.ended_on::text as ended_on, s.active, s.sort_order
    from staff s left join departments d on d.id = s.department_id and d.active = true
    where s.tenant_id = ${tid} order by s.active desc, s.sort_order, s.name`
  const ex = await tx`select id, staff_id, name, amount, on_payslip, category_id from staff_extras where tenant_id = ${tid} order by sort_order, created_at`
  return rows.map((s: any) => ({ ...s, base_salary: Number(s.base_salary), commission_share: s.commission_share == null ? null : Number(s.commission_share),
    department_id: s.department ? s.department_id : null,      // de um departamento entretanto desligado: passa a ser de toda a oficina
    extras: ex.filter((x: any) => x.staff_id === s.id).map((x: any) => ({ id: x.id, name: x.name, amount: Number(x.amount), on_payslip: !!x.on_payslip, category_id: x.category_id })) }))
}
// O que a folha vai buscar às Contas do mês: a comissão de cada departamento e (v131) o que a oficina fez no mês
// antes de pagar ao pessoal.
async function contasParaFolha(tx: any, tid: string, mes: string) {
  const contas = await contasDoMes(tx, tid, mes, { semFolha: true })      // só o resultado: sem a previsão da folha (que precisa desta conta)
  const m = new Map<string, { nome: string; percent: number; valor: number; base: number }>()
  for (const d of (contas.departamentos || []) as any[]) {
    if (d.id && d.comissao) m.set(d.id, { nome: d.name, percent: Number(d.comissao.percent), valor: Number(d.comissao.valor), base: Number(d.antes ?? d.lucro ?? 0) })
  }
  // «Antes dos salários» para a regra das comissões: a linha das Contas do mês, sem o que lá está de pessoal em
  // categorias que a oficina NÃO marcou como de pessoal — o que as folhas pagaram «à parte» numa categoria própria
  // (um aluguer, por exemplo) e o que foi lançado nas categorias de salários e de bónus do sistema sem a marca.
  // A folha conta-se inteira do outro lado da conta, no «resto da folha»: assim nada pesa duas vezes.
  const [fp] = await tx`
    select coalesce(sum(le.cost), 0) as v
    from ledger_entries le left join ledger_categories c on c.id = le.category_id
    where le.tenant_id = ${tid} and le.ignored = false and le.is_open = false and le.pending_review = false and le.cost > 0
      and coalesce(c.staff_cost, false) = false and coalesce(c.counts_in_result, true) = true
      and (le.source = 'payroll' or c.system_key in ('staff_salary', 'staff_bonus'))
      and coalesce(le.settled_on, le.entry_date) >= ${mes + '-01'}::date and coalesce(le.settled_on, le.entry_date) < (${mes + '-01'}::date + interval '1 month')::date`
  const ajuste = n2(Number(fp?.v || 0))
  return { comissoes: m, antes: n2(Number((contas.results as any)?.antesSalarios || 0) + ajuste), ajuste, equipaPorConfirmar: Number((contas as any).equipa?.n || 0) }
}
async function contexto(tx: any, tid: string, mes: string): Promise<Contexto & { fechadosDoMes: { day: string; name: string | null }[]; semFeriados: boolean; antes: number; ajuste: number; equipaPorConfirmar: number }> {
  const [t] = await tx`select work_rules from tenants where id = ${tid}`
  const dias = diasDoMes(mes), ano = mes.slice(0, 4)
  const f = await tx`select day::text as day, name from closed_days where tenant_id = ${tid} and day >= ${dias[0]}::date and day <= ${dias[dias.length - 1]}::date order by day`
  const [{ n }] = await tx`select count(*)::int as n from closed_days where tenant_id = ${tid} and day >= ${ano + '-01-01'}::date and day <= ${ano + '-12-31'}::date`
  const contas = await contasParaFolha(tx, tid, mes)
  return { mes, regras: lerRegras(json(t?.work_rules)), fechados: new Set(f.map((x: any) => x.day as string)), comissoes: contas.comissoes, antes: contas.antes, ajuste: contas.ajuste, equipaPorConfirmar: contas.equipaPorConfirmar,
           fechadosDoMes: f.map((x: any) => ({ day: x.day, name: x.name })), semFeriados: n === 0 }
}
// A conta-corrente de cada pessoa: o que lhe foi entregue, o que as folhas fechadas já abateram e o que falta.
async function contaCorrente(tx: any, tid: string) {
  const rows = await tx`
    select a.id, a.staff_id, a.kind, a.amount, a.given_on::text as given_on, a.installment, a.note, a.ledger_entry_id,
           coalesce((select sum(m.amount) from staff_advance_moves m where m.advance_id = a.id and m.tenant_id = ${tid}), 0) as abatido
    from staff_advances a where a.tenant_id = ${tid} order by a.given_on, a.created_at`
  return rows.map((a: any) => { const amount = Number(a.amount), abatido = Number(a.abatido)
    return { id: a.id as string, staffId: a.staff_id as string, kind: a.kind as 'advance' | 'loan', amount, givenOn: a.given_on as string, installment: a.installment == null ? null : Number(a.installment),
             note: a.note as string | null, launched: !!a.ledger_entry_id, repaid: n2(abatido), balance: n2(amount - abatido) } })
}
const rotuloConta = (a: { kind: string; givenOn: string; note: string | null }) => `${a.kind === 'loan' ? 'Empréstimo' : 'Adiantamento'} de ${a.givenOn.slice(8, 10)}/${a.givenOn.slice(5, 7)}${a.note ? ` (${a.note})` : ''}`
function lerEntradas(r: any): Entradas {
  if (!r) return SEM_ENTRADAS
  const datas = (v: any) => (Array.isArray(v) ? v : []).map((d: any) => d instanceof Date ? d.toISOString().slice(0, 10) : String(d).slice(0, 10))
  const items = json(r.items)
  return { absences: datas(r.absences), granted: datas(r.granted), deficit_hours: Number(r.deficit_hours) || 0,
    items: (Array.isArray(items) ? items : []).filter((i: any) => i && ['bonus', 'deduction', 'advance'].includes(i.kind)),
    override_net: r.override_net == null ? null : Number(r.override_net), note: r.note || null }
}
// A folha de um mês em rascunho: quem está cá nesse mês (ou tem alguma coisa escrita para ele).
async function folhaRascunho(tx: any, tid: string, mes: string) {
  const ctx = await contexto(tx, tid, mes)
  const todas = await pessoas(tx, tid)
  const ent = await tx`select staff_id, absences::text[] as absences, granted::text[] as granted, deficit_hours, items, override_net, note, advance_amounts
                       from payroll_inputs where tenant_id = ${tid} and month = ${mes}`
  const cc = await contaCorrente(tx, tid)
  const porPessoa = new Map<string, any>(ent.map((r: any) => [r.staff_id, r]))
  const dias = diasDoMes(mes), primeiro = dias[0], ultimo = dias[dias.length - 1]
  const naFolha = todas.filter(p => (p.active || porPessoa.has(p.id)) && (!p.started_on || p.started_on <= ultimo) && (!p.ended_on || p.ended_on >= primeiro))
  // entra na folha de um mês o que foi entregue até ao fim desse mês e ainda não está pago
  const calcular = (c: Contexto) => naFolha.map(p => {
    const bruta = porPessoa.get(p.id), e0 = lerEntradas(bruta), escritos = (json(bruta?.advance_amounts) || {}) as Record<string, number>
    const conta = cc.filter((a: any) => a.staffId === p.id && a.givenOn <= ultimo && a.balance > 0).map((a: any) => ({ id: a.id, kind: a.kind, label: rotuloConta(a), saldo: a.balance,
      pedido: escritos[a.id] != null ? Number(escritos[a.id]) : (a.kind === 'loan' ? Math.min(a.installment ?? a.balance, a.balance) : a.balance) }))
    const e = { ...e0, conta }
    return { ...calcularPessoa(p, e, c), department: p.department, entradas: { ...e0, advanceAmounts: escritos } }
  })
  let people = calcular(ctx)
  // (v131) Comissões só com o que sobra do mês. A primeira passagem (acima) dá as comissões calculadas e o resto da
  // folha; se a sobra não chegar, a segunda refaz a conta de cada pessoa com o que se lhe paga (os descontos e os
  // adiantamentos dependem do que ela ganha, por isso refaz-se tudo e não só a linha da comissão).
  // (ajuste = quanto do «antes» vem de tirar pessoal lançado fora das categorias de pessoal: a folha di-lo, para o número bater com o das Contas do mês)
  // modo = o que se faz quando a sobra não chega: 'all' não se paga nenhuma, 'upto' paga-se o que houver
  let regra: null | { on: true; modo: 'all' | 'upto'; reserva: number; antes: number; ajuste: number; resto: number; sobra: number; comissoes: number; paga: number; cortado: number } = null
  const gate = ctx.regras.bonusGate
  if (gate.on) {
    const r = repartirComissoes(people, ctx.antes, gate.reserve, gate.mode)
    if (r.cortado > 0) {
      people = calcular({ ...ctx, comissaoPaga: r.porPessoa })
      // um bónus escrito à mão não é cortado pela regra (pode ser um acerto ou horas a mais): quem decide é o dono
      for (const p of people) if (p.bonus.length && p.overrideNet == null) p.avisos.push(p.bonus.length === 1
        ? 'O mês não chega para as comissões todas. O bónus desta pessoa foi escrito à mão e paga-se na mesma: vê se é para manter.'
        : 'O mês não chega para as comissões todas. Os bónus desta pessoa foram escritos à mão e pagam-se na mesma: vê se são para manter.')
    }
    regra = { on: true, modo: gate.mode, reserva: gate.reserve, antes: ctx.antes, ajuste: ctx.ajuste, resto: r.resto, sobra: r.sobra, comissoes: r.comissoes, paga: r.paga, cortado: r.cortado }
  }
  // as partes da comissão de um departamento não podem somar mais de 100%
  const avisos: string[] = []
  const partes = new Map<string, number>()
  for (const p of people) if (p.comissao) partes.set(p.comissao.departmentId, (partes.get(p.comissao.departmentId) || 0) + p.comissao.share)
  for (const [dep, soma] of partes) if (soma > 100.001) avisos.push(`As partes da comissão de ${ctx.comissoes.get(dep)?.nome || 'um departamento'} somam ${String(n2(soma)).replace('.', ',')}%: está a pagar-se mais do que a comissão. Acerta-as em Pessoas.`)
  return { ctx, people, horasMes: horasDoMes(ctx), avisos, regra }
}
const totais = (people: { aPagar: number; aParte: number }[]) => {
  const aPagar = n2(people.reduce((a, p) => a + p.aPagar, 0)), aParte = n2(people.reduce((a, p) => a + p.aParte, 0))
  return { aPagar, aParte, total: n2(aPagar + aParte) }
}

// ── A folha que ainda não está nas contas (v123) ─────────────
// O pessoal é um custo de todos os meses, e a projecção dos custos fixos tem de o ver antes de a folha ser
// lançada. Num mês que ainda corre (ou que vem), se nenhum salário lá caiu ainda, entra a previsão da folha
// que lá vai cair: a do mês anterior, enquanto não estiver fechada (é o costume: paga-se no princípio do
// mês seguinte); senão a do próprio mês. É a folha em rascunho tal como está hoje — com os bónus de hoje.
const mesAnterior = (m: string) => { const [y, mm] = m.split('-').map(Number); const i = y * 12 + mm - 2; return `${Math.floor(i / 12)}-${String(i % 12 + 1).padStart(2, '0')}` }
export async function folhaPrevista(tx: any, tid: string, month: string): Promise<{ mes: string; total: number; pessoas: number } | null> {
  if (!MES.test(month) || month < hojeIso().slice(0, 7)) return null       // um mês que já passou só tem o que lá foi lançado
  const [ja] = await tx`
    select 1 from ledger_entries where tenant_id = ${tid} and source = 'payroll' and ignored = false
      and to_char(case when is_open then entry_date else coalesce(settled_on, entry_date) end, 'YYYY-MM') = ${month} limit 1`
  if (ja) return null
  const anterior = mesAnterior(month)
  const fechadas = new Set((await tx`select month from payroll_runs where tenant_id = ${tid} and month in (${anterior}, ${month})`).map((r: any) => r.month as string))
  // a primeira folha por fechar que tenha alguma coisa a pagar (uma oficina que começou agora a usar a folha
  // não tem ninguém na do mês anterior)
  for (const mes of [anterior, month]) {
    if (fechadas.has(mes)) continue
    const { people } = await folhaRascunho(tx, tid, mes)
    const total = totais(people).total
    if (total > 0) return { mes, total, pessoas: people.filter(p => p.aPagar > 0 || p.aParte > 0).length }
  }
  return null
}

export async function payrollRoutes(app: FastifyInstance) {
  const dono = guard('pricing:manage')

  // ── PESSOAS ─────────────────────────────────────────────────
  app.get('/payroll/staff', { preHandler: [dono] }, async (req: any) => {
    const tid = req.user.tid
    return withTenant(tid, async (tx) => {
      const todas = await pessoas(tx, tid)
      const cc = await contaCorrente(tx, tid)
      const deps = await tx`select id, name, commission_percent from departments where tenant_id = ${tid} and active = true order by sort_order, name`
      const cats = await tx`select id, name, group_name, coalesce(staff_cost, false) as staff_cost from ledger_categories
                            where tenant_id = ${tid} and flow = 'cost' and active = true order by sort_order, name`
      return {
        staff: todas.map(p => ({ id: p.id, name: p.name, roleTitle: p.role_title, departmentId: p.department_id, department: p.department, baseSalary: p.base_salary,
          attendanceApplies: p.attendance_applies, commissionDepartmentId: p.commission_department_id, commissionShare: p.commission_share,
          startedOn: p.started_on, endedOn: p.ended_on, active: p.active,
          extras: p.extras.map(x => ({ id: x.id, name: x.name, amount: x.amount, onPayslip: x.on_payslip, categoryId: x.category_id })),
          advances: cc.filter((a: any) => a.staffId === p.id), owes: n2(cc.filter((a: any) => a.staffId === p.id).reduce((s: number, a: any) => s + a.balance, 0)) })),
        departments: deps.map((d: any) => ({ id: d.id, name: d.name, commissionPercent: d.commission_percent == null ? null : Number(d.commission_percent) })),
        categories: cats.map((c: any) => ({ id: c.id, name: c.name, group: c.group_name, staffCost: !!c.staff_cost })),
      }
    })
  })

  const dinheiro = z.number().finite().min(0).max(1_000_000_000)
  const extraIn = z.object({ name: z.string().trim().min(2).max(60), amount: z.number().finite().positive().max(1_000_000_000), onPayslip: z.boolean().optional(), categoryId: z.string().uuid().nullable().optional() })
  const pessoaIn = z.object({
    name: z.string().trim().min(2).max(80), roleTitle: z.string().trim().max(80).nullable().optional(),
    departmentId: z.string().uuid().nullable().optional(), baseSalary: dinheiro.optional(), attendanceApplies: z.boolean().optional(),
    commissionDepartmentId: z.string().uuid().nullable().optional(), commissionShare: z.number().finite().positive().max(100).nullable().optional(),
    startedOn: z.string().regex(DIA).nullable().optional(), endedOn: z.string().regex(DIA).nullable().optional(),
    active: z.boolean().optional(), extras: z.array(extraIn).max(10).optional(),
  })
  // Confere o que não cabe no esquema: departamentos e categorias da oficina, datas que existem e pela ordem.
  async function conferePessoa(tx: any, tid: string, d: any): Promise<string | null> {
    for (const k of ['departmentId', 'commissionDepartmentId'] as const) {
      if (d[k]) { const [x] = await tx`select 1 from departments where id = ${d[k]} and tenant_id = ${tid} and active = true`; if (!x) return 'Esse departamento não existe nesta oficina (ou está desligado).' }
    }
    for (const k of ['startedOn', 'endedOn'] as const) if (d[k] && !dataExiste(d[k])) return 'Essa data não existe.'
    if (d.startedOn && d.endedOn && d.endedOn < d.startedOn) return 'A data de saída é antes da de entrada.'
    for (const x of d.extras || []) {
      if (x.categoryId) { const [c] = await tx`select 1 from ledger_categories where id = ${x.categoryId} and tenant_id = ${tid} and flow = 'cost' and active = true`; if (!c) return 'A categoria de um dos pagamentos fixos não existe nesta oficina.' }
    }
    return null
  }
  async function gravarExtras(tx: any, tid: string, staffId: string, extras: any[]) {
    await tx`delete from staff_extras where tenant_id = ${tid} and staff_id = ${staffId}`
    let i = 0
    for (const x of extras) {
      await tx`insert into staff_extras (tenant_id, staff_id, name, amount, on_payslip, category_id, sort_order)
               values (${tid}, ${staffId}, ${x.name}, ${n2(x.amount)}, ${!!x.onPayslip}, ${x.onPayslip ? null : (x.categoryId ?? null)}, ${i++})`
    }
  }
  app.post('/payroll/staff', { preHandler: [dono] }, async (req: any, reply) => {
    const p = pessoaIn.safeParse(req.body)
    if (!p.success) return reply.code(400).send({ error: 'Escreve o nome da pessoa. Os valores não podem ser negativos.' })
    const d = p.data, tid = req.user.tid
    return withTenant(tid, async (tx) => {
      const erro = await conferePessoa(tx, tid, d)
      if (erro) return reply.code(400).send({ error: erro })
      const [dup] = await tx`select 1 from staff where tenant_id = ${tid} and lower(name) = ${d.name.toLowerCase()}`
      if (dup) return reply.code(409).send({ error: 'Já há uma pessoa com esse nome.' })
      const [{ n }] = await tx`select coalesce(max(sort_order), 0) + 1 as n from staff where tenant_id = ${tid}`
      const [s] = await tx`
        insert into staff (tenant_id, name, role_title, department_id, base_salary, attendance_applies, commission_department_id, commission_share, started_on, ended_on, sort_order)
        values (${tid}, ${d.name}, ${d.roleTitle?.trim() || null}, ${d.departmentId ?? null}, ${n2(d.baseSalary ?? 0)}, ${d.attendanceApplies ?? true},
                ${d.commissionDepartmentId ?? null}, ${d.commissionDepartmentId ? (d.commissionShare ?? 100) : null}, ${d.startedOn ?? null}, ${d.endedOn ?? null}, ${n})
        returning id`
      if (d.extras?.length) await gravarExtras(tx, tid, s.id, d.extras)
      await audit(tx, tid, req.user.sub, 'payroll.staff_create', 'staff', s.id, { nome: d.name })      // os valores não vão para o histórico
      return reply.code(201).send({ ok: true, id: s.id })
    })
  })
  app.patch('/payroll/staff/:id', { preHandler: [dono] }, async (req: any, reply) => {
    const p = pessoaIn.partial().safeParse(req.body)
    if (!p.success || !UUID.test(req.params.id)) return reply.code(400).send({ error: 'Confirma o nome e os valores. Não podem ser negativos.' })
    const d = p.data, tid = req.user.tid
    const tem = (k: string) => Object.prototype.hasOwnProperty.call(d, k)
    return withTenant(tid, async (tx) => {
      const [s] = await tx`select *, started_on::text as de, ended_on::text as ate from staff where id = ${req.params.id} and tenant_id = ${tid}`
      if (!s) return reply.code(404).send({ error: 'Pessoa não encontrada' })
      const erro = await conferePessoa(tx, tid, { ...d, startedOn: tem('startedOn') ? d.startedOn : s.de, endedOn: tem('endedOn') ? d.endedOn : s.ate })
      if (erro) return reply.code(400).send({ error: erro })
      if (d.name && d.name.toLowerCase() !== String(s.name).toLowerCase()) {
        const [dup] = await tx`select 1 from staff where tenant_id = ${tid} and id <> ${s.id} and lower(name) = ${d.name.toLowerCase()}`
        if (dup) return reply.code(409).send({ error: 'Já há uma pessoa com esse nome.' })
      }
      const comDep = tem('commissionDepartmentId') ? (d.commissionDepartmentId ?? null) : s.commission_department_id
      const comParte = !comDep ? null : tem('commissionShare') ? (d.commissionShare ?? 100) : (s.commission_share ?? 100)
      await tx`
        update staff set name = ${d.name ?? s.name}, role_title = ${tem('roleTitle') ? (d.roleTitle?.trim() || null) : s.role_title},
          department_id = ${tem('departmentId') ? (d.departmentId ?? null) : s.department_id},
          base_salary = ${tem('baseSalary') ? n2(d.baseSalary ?? 0) : s.base_salary}, attendance_applies = ${d.attendanceApplies ?? s.attendance_applies},
          commission_department_id = ${comDep}, commission_share = ${comParte},
          started_on = ${tem('startedOn') ? (d.startedOn ?? null) : s.de}, ended_on = ${tem('endedOn') ? (d.endedOn ?? null) : s.ate},
          active = ${d.active ?? s.active}
        where id = ${s.id} and tenant_id = ${tid}`
      if (d.extras) await gravarExtras(tx, tid, s.id, d.extras)
      // os dados de pagamento encontram-se pelo nome: se o nome mudou, seguem-no (se o nome novo ainda não tiver os seus)
      if (d.name && chaveNome(d.name) !== chaveNome(s.name)) {
        await tx`update payees set name_key = ${chaveNome(d.name)}, name = ${d.name}, updated_at = now()
                 where tenant_id = ${tid} and name_key = ${chaveNome(s.name)}
                   and not exists (select 1 from payees p2 where p2.tenant_id = ${tid} and p2.name_key = ${chaveNome(d.name)})`
      }
      await audit(tx, tid, req.user.sub, 'payroll.staff_update', 'staff', s.id, { campos: Object.keys(d) })
      return reply.send({ ok: true })
    })
  })

  // ── ADIANTAMENTOS E EMPRÉSTIMOS (v120) ──────────────────────
  // Regista-se quando o dinheiro é entregue. launch = true lança-o já nas contas (em Salários, no dia e pelo meio
  // da entrega): assim o custo com a pessoa fica inteiro, porque a folha depois paga-lhe menos. A folha de cada mês
  // abate sozinha: o adiantamento por inteiro; o empréstimo à prestação, dentro do terço dos descontos.
  const adiantIn = z.object({ staffId: z.string().uuid(), kind: z.enum(['advance', 'loan']), amount: z.number().finite().positive().max(1_000_000_000), date: z.string().regex(DIA),
    method: z.enum(METODOS).optional(), installment: z.number().finite().positive().max(1_000_000_000).nullable().optional(), note: z.string().trim().max(120).nullable().optional(), launch: z.boolean().optional() })
  app.post('/payroll/advances', { preHandler: [dono] }, async (req: any, reply) => {
    const p = adiantIn.safeParse(req.body)
    if (!p.success) return reply.code(400).send({ error: 'Escreve o valor e o dia em que entregaste o dinheiro.' })
    const d = p.data, tid = req.user.tid
    const e = erroDeData(d.date); if (e) return reply.code(400).send({ error: e })
    if (d.launch !== false && !d.method) return reply.code(400).send({ error: 'Diz por onde saiu o dinheiro.' })
    if (d.kind === 'loan' && d.installment && d.installment > d.amount) return reply.code(400).send({ error: 'A prestação não pode ser maior do que o empréstimo.' })
    return withTenant(tid, async (tx) => {
      const [s] = await tx`select s.id, s.name, s.department_id, (select active from departments dd where dd.id = s.department_id) as dep_on from staff s where s.id = ${d.staffId} and s.tenant_id = ${tid}`
      if (!s) return reply.code(404).send({ error: 'Pessoa não encontrada' })
      let lancId: string | null = null
      if (d.launch !== false) {
        const cats = await tx`select id, name, system_key, nature, coalesce(staff_cost, false) as staff_cost from ledger_categories where tenant_id = ${tid} and flow = 'cost' and active = true order by sort_order, name`
        const cat = cats.find((c: any) => c.system_key === 'staff_salary') || cats.find((c: any) => c.staff_cost && c.nature === 'fixed') || cats.find((c: any) => c.staff_cost)
        if (!cat) return reply.code(409).send({ error: 'Não encontro a categoria dos salários. Em Definições, marca qual é a categoria de «Salários e bónus».' })
        const dep = s.department_id && s.dep_on ? s.department_id : null
        const conf = await donoConfirma(tx, tid)
        const [l] = await tx`
          insert into ledger_entries (tenant_id, entry_date, department_id, is_transversal, category_id, category, payment_method, description, counterparty,
            cost, revenue, source, created_by, pending_review, is_open, vat_included, validated, validated_at, validated_by, staff_id)
          values (${tid}, ${d.date}, ${dep}, ${!dep}, ${cat.id}, ${cat.name}, ${d.method!}, ${d.kind === 'loan' ? 'Empréstimo' : 'Adiantamento de salário'}, ${s.name},
            ${n2(d.amount)}, 0, 'advance', ${req.user.sub}, false, false, false, ${conf}, case when ${conf} then now() else null end, ${conf ? req.user.sub : null}, ${s.id}) returning id`
        lancId = l.id
      }
      const [a] = await tx`insert into staff_advances (tenant_id, staff_id, kind, amount, given_on, installment, note, ledger_entry_id, created_by)
        values (${tid}, ${s.id}, ${d.kind}, ${n2(d.amount)}, ${d.date}, ${d.kind === 'loan' ? (d.installment ?? null) : null}, ${d.note?.trim() || null}, ${lancId}, ${req.user.sub}) returning id`
      await audit(tx, tid, req.user.sub, 'payroll.advance_create', 'staff', s.id, { tipo: d.kind, lancado: !!lancId })      // sem valores
      return reply.code(201).send({ ok: true, id: a.id, entryId: lancId })
    })
  })
  app.patch('/payroll/advances/:id', { preHandler: [dono] }, async (req: any, reply) => {
    const p = z.object({ installment: z.number().finite().positive().max(1_000_000_000).nullable().optional(), note: z.string().trim().max(120).nullable().optional() }).safeParse(req.body)
    if (!p.success || !UUID.test(req.params.id)) return reply.code(400).send({ error: 'Confirma o valor da prestação.' })
    const d = p.data, tid = req.user.tid
    return withTenant(tid, async (tx) => {
      const [a] = await tx`select * from staff_advances where id = ${req.params.id} and tenant_id = ${tid}`
      if (!a) return reply.code(404).send({ error: 'Não encontrado' })
      if (a.kind !== 'loan' && d.installment != null) return reply.code(400).send({ error: 'Só um empréstimo tem prestação.' })
      await tx`update staff_advances set installment = ${d.installment !== undefined ? d.installment : a.installment}, note = ${d.note !== undefined ? (d.note?.trim() || null) : a.note} where id = ${a.id} and tenant_id = ${tid}`
      return reply.send({ ok: true })
    })
  })
  // Apagar (engano): só enquanto nenhuma folha fechada lhe abateu nada. Leva consigo o lançamento que fez nas contas.
  app.delete('/payroll/advances/:id', { preHandler: [dono] }, async (req: any, reply) => {
    if (!UUID.test(req.params.id)) return reply.code(404).send({ error: 'Não encontrado' })
    const tid = req.user.tid
    return withTenant(tid, async (tx) => {
      const [a] = await tx`select id, staff_id, ledger_entry_id from staff_advances where id = ${req.params.id} and tenant_id = ${tid}`
      if (!a) return reply.code(404).send({ error: 'Não encontrado' })
      const [{ n }] = await tx`select count(*)::int as n from staff_advance_moves where advance_id = ${a.id} and tenant_id = ${tid}`
      if (n) return reply.code(409).send({ error: 'Uma folha fechada já abateu a este valor. Para o apagar, reabre primeiro essa folha.' })
      if (a.ledger_entry_id) {
        const [l] = await tx`select statement_line_id, receipt_path from ledger_entries where id = ${a.ledger_entry_id} and tenant_id = ${tid}`
        if (l?.statement_line_id) return reply.code(409).send({ error: 'O lançamento desta entrega está conferido com o extracto. Desliga-o primeiro nos Extractos.' })
        if (l?.receipt_path) { try { await supabase.storage.from(BUCKET).remove([l.receipt_path]) } catch {} }
        await tx`delete from ledger_entries where id = ${a.ledger_entry_id} and tenant_id = ${tid}`
      }
      await tx`delete from staff_advances where id = ${a.id} and tenant_id = ${tid}`
      await audit(tx, tid, req.user.sub, 'payroll.advance_delete', 'staff', a.staff_id, {})
      return reply.send({ ok: true })
    })
  })

  // ── REGRAS: horário, tolerância e dias fechados ─────────────
  app.get('/payroll/rules', { preHandler: [dono] }, async (req: any) => {
    const tid = req.user.tid
    return withTenant(tid, async (tx) => {
      const [t] = await tx`select work_rules from tenants where id = ${tid}`
      const dias = await tx`select id, day::text as day, name from closed_days where tenant_id = ${tid} and day >= (date_trunc('year', now()) - interval '1 year')::date order by day`
      const wr = json(t?.work_rules)
      return { rules: lerRegras(wr), custom: !!(wr && (wr.week || wr.deficitTolerance != null)), closedDays: dias }
    })
  })
  app.put('/payroll/rules', { preHandler: [dono] }, async (req: any, reply) => {
    const dia = z.object({ in: z.string().regex(HORA), out: z.string().regex(HORA), hours: z.number().finite().positive().max(24) }).nullable()
    const p = z.object({ week: z.object({ '0': dia, '1': dia, '2': dia, '3': dia, '4': dia, '5': dia, '6': dia }), deficitTolerance: z.number().finite().min(0).max(100) }).safeParse(req.body)
    if (!p.success) return reply.code(400).send({ error: 'Confirma as horas de cada dia e a tolerância (de 0 a 100%).' })
    const r = p.data
    for (const d of Object.values(r.week)) {
      if (!d) continue
      if (d.out <= d.in) return reply.code(400).send({ error: 'A hora de saída tem de ser depois da de entrada.' })
      const [h1, m1] = d.in.split(':').map(Number), [h2, m2] = d.out.split(':').map(Number)
      if (d.hours > (h2 * 60 + m2 - h1 * 60 - m1) / 60 + 0.001) return reply.code(400).send({ error: 'As horas de trabalho de um dia não podem ser mais do que o tempo entre a entrada e a saída.' })
    }
    if (!Object.values(r.week).some(Boolean)) return reply.code(400).send({ error: 'A oficina tem de trabalhar pelo menos um dia por semana.' })
    const tid = req.user.tid
    return withTenant(tid, async (tx) => {
      // (v131) guardar o horário não mexe na opção das comissões, que tem a sua rota (uma aplicação antiga não a manda)
      const [t] = await tx`select work_rules from tenants where id = ${tid}`
      const novo = { ...r, bonusGate: lerRegras(json(t?.work_rules)).bonusGate }
      await tx`update tenants set work_rules = ${JSON.stringify(novo)}::text::jsonb where id = ${tid}`
      await audit(tx, tid, req.user.sub, 'payroll.rules', 'tenant', tid, { tolerancia: r.deficitTolerance })
      return reply.send({ ok: true, rules: lerRegras(novo) })
    })
  })
  // (v131) COMISSÕES SÓ COM O QUE SOBRA DO MÊS: ligar ou desligar, e a reserva que a oficina guarda antes de as pagar.
  // (v132) e o que se faz quando a sobra não chega: mode 'all' = não se paga nenhuma; 'upto' = paga-se o que houver.
  // Vale para as folhas por fechar; as fechadas ficam como fecharam. O que não vier fica como estava guardado.
  app.put('/payroll/bonus-rule', { preHandler: [dono] }, async (req: any, reply) => {
    const p = z.object({ on: z.boolean(), reserve: z.number().finite().min(0).max(1_000_000_000).optional(), mode: z.enum(['all', 'upto']).optional() }).safeParse(req.body)
    if (!p.success) return reply.code(400).send({ error: 'Diz se a regra fica ligada, escreve a reserva (0 ou mais) e escolhe o que acontece quando não chega.' })
    const tid = req.user.tid
    return withTenant(tid, async (tx) => {
      const [t] = await tx`select work_rules from tenants where id = ${tid}`
      const wr = json(t?.work_rules) || {}
      const antes = lerRegras(wr).bonusGate
      const gate = { on: p.data.on, reserve: n2(p.data.reserve ?? antes.reserve), mode: p.data.mode ?? antes.mode }
      await tx`update tenants set work_rules = ${JSON.stringify({ ...wr, bonusGate: gate })}::text::jsonb where id = ${tid}`
      await audit(tx, tid, req.user.sub, 'payroll.bonus_rule', 'tenant', tid, { ligada: gate.on, modo: gate.mode })      // sem a reserva: é um número da empresa
      return reply.send({ ok: true, rules: lerRegras({ ...wr, bonusGate: gate }) })
    })
  })
  app.post('/payroll/closed-days', { preHandler: [dono] }, async (req: any, reply) => {
    const p = z.union([z.object({ day: z.string().regex(DIA), name: z.string().trim().max(80).nullable().optional() }), z.object({ year: z.number().int().min(2020).max(2100) })]).safeParse(req.body)
    if (!p.success) return reply.code(400).send({ error: 'Escolhe o dia.' })
    const tid = req.user.tid, d: any = p.data
    return withTenant(tid, async (tx) => {
      if (d.year != null) {
        const [{ n }] = await tx`select seed_closed_days(${tid}::uuid, ${d.year}::int) as n`
        return reply.send({ ok: true, added: Number(n) })
      }
      if (!dataExiste(d.day)) return reply.code(400).send({ error: 'Essa data não existe.' })
      const ins = await tx`insert into closed_days (tenant_id, day, name) values (${tid}, ${d.day}, ${d.name?.trim() || null}) on conflict (tenant_id, day) do nothing returning id`
      if (!ins.length) return reply.code(409).send({ error: 'Esse dia já está na lista.' })
      return reply.code(201).send({ ok: true, id: ins[0].id })
    })
  })
  app.delete('/payroll/closed-days/:id', { preHandler: [dono] }, async (req: any, reply) => {
    if (!UUID.test(req.params.id)) return reply.code(404).send({ error: 'Dia não encontrado' })
    const tid = req.user.tid
    return withTenant(tid, async (tx) => {
      const r = await tx`delete from closed_days where id = ${req.params.id} and tenant_id = ${tid} returning id`
      if (!r.length) return reply.code(404).send({ error: 'Dia não encontrado' })
      return reply.send({ ok: true })
    })
  })

  // ── A FOLHA DE UM MÊS ───────────────────────────────────────
  app.get('/payroll/month', { preHandler: [dono] }, async (req: any, reply) => {
    const mes = String((req.query as any)?.month || '')
    if (!MES.test(mes)) return reply.code(400).send({ error: 'Mês inválido' })
    const tid = req.user.tid
    return withTenant(tid, async (tx) => {
      const [run] = await tx`select r.id, r.closed_at, r.paid_on::text as paid_on, r.payment_method, r.snapshot, u.full_name as closed_by_name
                             from payroll_runs r left join users u on u.id = r.closed_by where r.tenant_id = ${tid} and r.month = ${mes}`
      if (run) {
        const snap = json(run.snapshot) || {}
        const lanc = await tx`
          select le.id, le.staff_id, le.cost, le.is_open, coalesce(le.settled_on, le.entry_date)::text as acct_date, le.payment_method, le.description,
                 le.statement_line_id, c.name as category_name
          from ledger_entries le left join ledger_categories c on c.id = le.category_id
          where le.tenant_id = ${tid} and le.payroll_run_id = ${run.id} and le.ignored = false order by le.created_at, le.id`
        const soma = (aberto: boolean) => n2(lanc.filter((l: any) => !!l.is_open === aberto).reduce((a: number, l: any) => a + Number(l.cost), 0))
        // As contas do mês mexeram depois de a folha fechar? Então a comissão de agora já não é a que está na folha.
        const agora = await contasParaFolha(tx, tid, mes)
        const mudou: { departmentName: string; naFolha: number; agora: number }[] = []
        let sobraMudou: null | { naFolha: number; agora: number } = null
        const rg = snap.regra
        if (rg?.on) {
          // (v131) A folha fechou com a regra «só com o que sobra do mês»: o que interessa é o que se PAGARIA hoje.
          // As comissões calculam-se com as contas de agora; o resto da folha e a reserva são os de quando fechou
          // (as pessoas e os salários podem ter mudado depois, e isso não é desta folha).
          let calculadas = 0
          for (const p of (snap.people || []) as any[]) {
            const c = p.comissao
            if (!c || p.overrideNet != null) continue
            calculadas += n2((agora.comissoes.get(c.departmentId)?.valor ?? 0) * (Number(c.share) || 100) / 100)
          }
          const sobraHoje = n2(agora.antes - Number(rg.resto) - Number(rg.reserva))
          calculadas = n2(calculadas)
          // pelo modo com que a folha fechou
          const pagaHoje = sobraHoje >= calculadas ? calculadas : rg.modo === 'upto' ? n2(Math.max(0, sobraHoje)) : 0
          if (Math.abs(pagaHoje - Number(rg.paga)) > 0.05) sobraMudou = { naFolha: n2(Number(rg.paga)), agora: pagaHoje }
        } else {
          const vistos = new Set<string>()
          for (const p of (snap.people || []) as any[]) {
            const c = p.comissao
            if (!c || vistos.has(c.departmentId)) continue
            vistos.add(c.departmentId)
            const inteira = c.share > 0 ? n2(c.valor * 100 / c.share) : c.valor      // a comissão do departamento, antes de repartida
            const hoje = agora.comissoes.get(c.departmentId)?.valor ?? 0
            if (Math.abs(hoje - inteira) > 0.05) mudou.push({ departmentName: c.departmentName, naFolha: inteira, agora: n2(hoje) })
          }
        }
        return { month: mes, status: 'closed', ...snap,
          closed: { at: run.closed_at, by: run.closed_by_name, paidOn: run.paid_on, method: run.payment_method, mode: snap.mode || (run.paid_on ? 'paid' : 'open') },
          entries: lanc.map((l: any) => ({ id: l.id, staffId: l.staff_id, valor: Number(l.cost), open: !!l.is_open, date: l.acct_date, method: l.payment_method,
            category: l.category_name, description: l.description, inStatement: !!l.statement_line_id })),
          pago: soma(false), porPagar: soma(true), mudou, sobraMudou }
      }
      const { ctx, people, horasMes, avisos, regra } = await folhaRascunho(tx, tid, mes)
      const esteMes = hojeIso().slice(0, 7)
      if (people.length && ctx.semFeriados) avisos.push(`Ainda não há feriados de ${mes.slice(0, 4)} na lista dos dias fechados. Junta-os em Regras, para as horas previstas saírem certas.`)
      if (regra && regra.comissoes > 0 && ctx.equipaPorConfirmar > 0) avisos.push(ctx.equipaPorConfirmar === 1
        ? `Há 1 lançamento da equipa por confirmar em ${mesMin(mes)}. Enquanto não o confirmares, não entra na conta do que sobra para comissões.`
        : `Há ${ctx.equipaPorConfirmar} lançamentos da equipa por confirmar em ${mesMin(mes)}. Enquanto não os confirmares, não entram na conta do que sobra para comissões.`)
      if (people.some(p => p.comissao) && mes === esteMes) avisos.push(regra
        ? 'O mês ainda está a correr: a comissão, e o que sobra para a pagar, vão mudando com o que entrar e sair até ao fim do mês.'
        : 'O mês ainda está a correr: a comissão vai mudando com o que entrar e sair até ao fim do mês.')
      // Para não lançar a dobrar: o que já foi lançado à mão em salários e bónus desde o princípio do mês,
      // e os custos fixos de todos os meses que são de salários.
      const dias = diasDoMes(mes)
      const [man] = await tx`
        select count(*)::int as n, coalesce(sum(le.cost), 0) as valor
        from ledger_entries le join ledger_categories c on c.id = le.category_id
        where le.tenant_id = ${tid} and le.ignored = false and le.cost > 0 and coalesce(c.staff_cost, false) = true and le.source not in ('payroll', 'advance')
          and coalesce(le.settled_on, le.entry_date) >= ${dias[0]}::date
          and coalesce(le.settled_on, le.entry_date) < (${dias[0]}::date + interval '2 months')::date`
      const fixos = await tx`
        select f.id, f.name, f.amount from fixed_costs f join ledger_categories c on c.id = f.category_id
        where f.tenant_id = ${tid} and f.active = true and coalesce(c.staff_cost, false) = true order by f.sort_order, f.name`
      return { month: mes, status: 'draft', closed: null, horasMes, tolerancia: ctx.regras.deficitTolerance, fechados: ctx.fechadosDoMes, people, totals: totais(people), avisos, regra,
        manuais: { n: man.n, valor: n2(Number(man.valor)), desde: dias[0] },
        fixosDePessoal: fixos.map((f: any) => ({ id: f.id, name: f.name, amount: Number(f.amount) })) }
    })
  })

  // O que o dono escreve para uma pessoa num mês (só com a folha por fechar).
  const acertoIn = z.object({ kind: z.enum(['bonus', 'deduction', 'advance']), label: z.string().trim().min(1).max(80), amount: z.number().finite().positive().max(1_000_000_000), from: z.string().regex(MES).optional() })
  const entradasIn = z.object({
    absences: z.array(z.string().regex(DIA)).max(31).optional(), granted: z.array(z.string().regex(DIA)).max(31).optional(),
    deficitHours: z.number().finite().min(0).max(400).optional(), items: z.array(acertoIn).max(20).optional(),
    overrideNet: dinheiro.nullable().optional(), note: z.string().trim().max(300).nullable().optional(),
    advanceAmounts: z.record(z.string().uuid(), dinheiro).optional(),      // quanto abater neste mês de cada adiantamento ou empréstimo
  })
  app.put('/payroll/month/:month/staff/:staffId', { preHandler: [dono] }, async (req: any, reply) => {
    const mes = String(req.params.month || '')
    const p = entradasIn.safeParse(req.body)
    if (!MES.test(mes) || !UUID.test(req.params.staffId) || !p.success) return reply.code(400).send({ error: 'Confirma os dias e os valores: não podem ser negativos.' })
    const d = p.data, tid = req.user.tid
    const tem = (k: string) => Object.prototype.hasOwnProperty.call(d, k)
    for (const dia of [...(d.absences || []), ...(d.granted || [])]) {
      if (dia.slice(0, 7) !== mes || !dataExiste(dia)) return reply.code(400).send({ error: `O dia ${dia.split('-').reverse().join('/')} não é de ${mesMin(mes)}.` })
    }
    return withTenant(tid, async (tx) => {
      const [s] = await tx`select id from staff where id = ${req.params.staffId} and tenant_id = ${tid}`
      if (!s) return reply.code(404).send({ error: 'Pessoa não encontrada' })
      const [run] = await tx`select 1 from payroll_runs where tenant_id = ${tid} and month = ${mes}`
      if (run) return reply.code(409).send({ error: `A folha de ${mesMin(mes)} já está fechada. Reabre-a para mudar.` })
      const [ex] = await tx`select absences::text[] as absences, granted::text[] as granted, deficit_hours, items, override_net, note, advance_amounts
                            from payroll_inputs where tenant_id = ${tid} and month = ${mes} and staff_id = ${s.id}`
      const a = lerEntradas(ex)
      const faltas = [...new Set(tem('absences') ? d.absences! : a.absences)].sort()
      const dados = [...new Set(tem('granted') ? d.granted! : a.granted)].sort()
      if (faltas.some(x => dados.includes(x))) return reply.code(400).send({ error: 'Um dia não pode ser falta e dia dado ao mesmo tempo.' })
      const itens = tem('items') ? d.items!.map(i => ({ kind: i.kind, label: i.label, amount: n2(i.amount), ...(i.from ? { from: i.from } : {}) })) : a.items
      const v = { deficit: tem('deficitHours') ? n2(d.deficitHours!) : a.deficit_hours, over: tem('overrideNet') ? (d.overrideNet == null ? null : n2(d.overrideNet)) : a.override_net,
                  note: tem('note') ? (d.note?.trim() || null) : a.note }
      const abates = tem('advanceAmounts') ? d.advanceAmounts! : ((json(ex?.advance_amounts) || {}) as Record<string, number>)
      if (tem('advanceAmounts') && Object.keys(abates).length) {
        const [{ n }] = await tx`select count(*)::int as n from staff_advances where tenant_id = ${tid} and staff_id = ${s.id} and id = any(${lista(Object.keys(abates))}::uuid[])`
        if (n !== Object.keys(abates).length) return reply.code(400).send({ error: 'Esse adiantamento não é desta pessoa.' })
      }
      await tx`
        insert into payroll_inputs (tenant_id, month, staff_id, absences, granted, deficit_hours, items, override_net, note, advance_amounts, updated_at)
        values (${tid}, ${mes}, ${s.id}, ${lista(faltas)}::date[], ${lista(dados)}::date[], ${v.deficit}, ${JSON.stringify(itens)}::text::jsonb, ${v.over}, ${v.note}, ${JSON.stringify(abates)}::text::jsonb, now())
        on conflict (tenant_id, month, staff_id) do update set absences = excluded.absences, granted = excluded.granted, deficit_hours = excluded.deficit_hours,
          items = excluded.items, override_net = excluded.override_net, note = excluded.note, advance_amounts = excluded.advance_amounts, updated_at = now()`
      return reply.send({ ok: true })
    })
  })

  // ── FECHAR: guardar o cálculo e lançar os salários nas contas ──
  //   mode 'paid'  já pagos: lançados com o dia e o meio do pagamento
  //        'open'  por pagar: ficam nos pendentes e marcam-se como pagos um a um
  //        'none'  o dono já os lançou à mão: guarda-se a folha e não se lança nada
  app.post('/payroll/month/:month/close', { preHandler: [dono] }, async (req: any, reply) => {
    const mes = String(req.params.month || '')
    const b = z.object({ mode: z.enum(['paid', 'open', 'none']), date: z.string().regex(DIA).optional(), method: z.enum(METODOS).optional() }).safeParse(req.body)
    if (!MES.test(mes) || !b.success) return reply.code(400).send({ error: 'Diz se os salários já foram pagos.' })
    const d = b.data, tid = req.user.tid, pago = d.mode === 'paid'
    if (mes > hojeIso().slice(0, 7)) return reply.code(400).send({ error: 'Esse mês ainda não começou.' })
    if (pago) {
      if (!d.date || !d.method) return reply.code(400).send({ error: 'Escreve o dia em que pagaste e por onde.' })
      const e = erroDeData(d.date)
      if (e) return reply.code(400).send({ error: e })
    }
    return withTenant(tid, async (tx) => {
      const [ja] = await tx`select 1 from payroll_runs where tenant_id = ${tid} and month = ${mes}`
      if (ja) return reply.code(409).send({ error: `A folha de ${mesMin(mes)} já está fechada.` })
      const { ctx, people, horasMes, regra } = await folhaRascunho(tx, tid, mes)
      const comValor = people.filter(p => p.aPagar > 0 || p.aParte > 0 || p.contaAbatido > 0)
      if (!comValor.length) return reply.code(400).send({ error: 'Não há nada a pagar nesta folha. Escreve primeiro os salários em Pessoas.' })
      // as categorias dos salários e dos bónus: pela chave; senão, as que a oficina marcou como de pessoal
      const cats = await tx`select id, name, system_key, nature, coalesce(staff_cost, false) as staff_cost from ledger_categories
                            where tenant_id = ${tid} and flow = 'cost' and active = true order by sort_order, name`
      const catSal = cats.find((c: any) => c.system_key === 'staff_salary') || cats.find((c: any) => c.staff_cost && c.nature === 'fixed') || cats.find((c: any) => c.staff_cost)
      const catBon = cats.find((c: any) => c.system_key === 'staff_bonus') || cats.find((c: any) => c.staff_cost && c.id !== catSal?.id) || catSal
      if (d.mode !== 'none' && !catSal) return reply.code(409).send({ error: 'Não encontro a categoria dos salários. Em Definições, marca qual é a categoria de «Salários e bónus».' })
      const depsOn = new Set((await tx`select id from departments where tenant_id = ${tid} and active = true`).map((x: any) => x.id as string))
      const conf = pago && await donoConfirma(tx, tid)
      const snapshot = { mode: d.mode, horasMes, tolerancia: ctx.regras.deficitTolerance, fechados: ctx.fechadosDoMes, people, totals: totais(people), avisos: [] as string[], regra }
      const [run] = await tx`
        insert into payroll_runs (tenant_id, month, closed_by, paid_on, payment_method, snapshot)
        values (${tid}, ${mes}, ${req.user.sub}, ${pago ? d.date! : null}, ${pago ? d.method! : null}, ${JSON.stringify(snapshot)}::text::jsonb) returning id`
      let n = 0
      const lancar = async (p: typeof people[number], cat: any, valor: number, descricao: string) => {
        if (!(valor > 0)) return
        const dep = p.departmentId && depsOn.has(p.departmentId) ? p.departmentId : null
        await tx`
          insert into ledger_entries (tenant_id, entry_date, department_id, is_transversal, category_id, category, payment_method, description, counterparty,
            cost, revenue, source, created_by, pending_review, is_open, vat_included, validated, validated_at, validated_by, payroll_run_id, staff_id)
          values (${tid}, ${pago ? d.date! : hojeIso()}, ${dep}, ${!dep}, ${cat.id}, ${cat.name}, ${pago ? d.method! : null}, ${descricao}, ${p.name},
            ${n2(valor)}, 0, 'payroll', ${req.user.sub}, false, ${!pago}, false, ${conf}, case when ${conf} then now() else null end, ${conf ? req.user.sub : null}, ${run.id}, ${p.staffId})`
        n++
      }
      const m = nomeDoMes(mes)
      if (d.mode !== 'none') {
        for (const p of comValor) {
          await lancar(p, catSal, p.partes.salario, `Salário de ${m}`)
          await lancar(p, catBon, p.partes.bonus, `${p.partes.bonusNome} de ${m}`)
          for (const x of p.extrasAParte) await lancar(p, (x.categoryId && cats.find((k: any) => k.id === x.categoryId)) || catSal, x.amount, `${x.name}, ${m}`)
        }
      }
      // o que esta folha abate aos adiantamentos e empréstimos (reabrir a folha apaga-o)
      for (const p of people) for (const x of p.conta) {
        if (x.aplicado > 0) await tx`insert into staff_advance_moves (tenant_id, advance_id, payroll_run_id, month, amount) values (${tid}, ${x.id}, ${run.id}, ${mes}, ${x.aplicado})`
      }
      // o que não coube no terço dos descontos segue para o mês seguinte
      const seg = mesSeguinte(mes)
      for (const p of people) {
        if (!(p.descontos.porDescontar > 0)) continue
        const [ex] = await tx`select items from payroll_inputs where tenant_id = ${tid} and month = ${seg} and staff_id = ${p.staffId}`
        const itens = [...lerEntradas(ex).items.filter(i => i.from !== mes), { kind: 'deduction', label: `Resto dos descontos de ${m}`, amount: p.descontos.porDescontar, from: mes }]
        await tx`
          insert into payroll_inputs (tenant_id, month, staff_id, items) values (${tid}, ${seg}, ${p.staffId}, ${JSON.stringify(itens)}::text::jsonb)
          on conflict (tenant_id, month, staff_id) do update set items = excluded.items, updated_at = now()`
      }
      await audit(tx, tid, req.user.sub, 'payroll.close', 'payroll_run', run.id, { mes, pessoas: comValor.length, lancamentos: n, modo: d.mode })   // sem valores
      return reply.code(201).send({ ok: true, entries: n, total: snapshot.totals.total })
    })
  })

  // ── REABRIR: apaga os lançamentos que a folha fez e volta ao rascunho ──
  app.post('/payroll/month/:month/reopen', { preHandler: [dono] }, async (req: any, reply) => {
    const mes = String(req.params.month || '')
    if (!MES.test(mes)) return reply.code(400).send({ error: 'Mês inválido' })
    const tid = req.user.tid
    return withTenant(tid, async (tx) => {
      const [run] = await tx`select id from payroll_runs where tenant_id = ${tid} and month = ${mes}`
      if (!run) return reply.code(404).send({ error: 'Essa folha não está fechada.' })
      const [{ n: noBanco }] = await tx`select count(*)::int as n from ledger_entries where tenant_id = ${tid} and payroll_run_id = ${run.id} and statement_line_id is not null`
      if (noBanco) return reply.code(409).send({ error: noBanco === 1
        ? 'Um pagamento desta folha já está conferido com o extracto. Desliga-o primeiro nos Extractos.'
        : `${noBanco} pagamentos desta folha já estão conferidos com o extracto. Desliga-os primeiro nos Extractos.` })
      // um desconto que seguiu para o mês seguinte volta atrás — se essa folha ainda não foi fechada
      const seg = mesSeguinte(mes)
      const levados = (await tx`select id, items from payroll_inputs where tenant_id = ${tid} and month = ${seg}`)
        .map((r: any) => ({ id: r.id, items: (json(r.items) || []) as any[] })).filter((r: any) => r.items.some((i: any) => i?.from === mes))
      if (levados.length) {
        const [fechada] = await tx`select 1 from payroll_runs where tenant_id = ${tid} and month = ${seg}`
        if (fechada) return reply.code(409).send({ error: `A folha de ${mesMin(seg)} já foi fechada com um desconto que veio desta. Reabre essa primeiro.` })
        for (const r of levados) {
          await tx`update payroll_inputs set items = ${JSON.stringify(r.items.filter((i: any) => i?.from !== mes))}::text::jsonb, updated_at = now() where id = ${r.id} and tenant_id = ${tid}`
        }
      }
      const [depois] = await tx`
        select m2.month from staff_advance_moves m join staff_advance_moves m2 on m2.advance_id = m.advance_id and m2.tenant_id = ${tid} and m2.month > m.month
        where m.tenant_id = ${tid} and m.payroll_run_id = ${run.id} order by m2.month desc limit 1`
      if (depois) return reply.code(409).send({ error: `A folha de ${mesMin(depois.month)} já abateu ao mesmo adiantamento ou empréstimo. Reabre essa primeiro.` })
      const apagados = await tx`delete from ledger_entries where tenant_id = ${tid} and payroll_run_id = ${run.id} returning id, receipt_path`
      const recibos = apagados.map((x: any) => x.receipt_path).filter(Boolean)
      if (recibos.length) { try { await supabase.storage.from(BUCKET).remove(recibos) } catch {} }
      await tx`delete from payroll_runs where id = ${run.id} and tenant_id = ${tid}`
      await audit(tx, tid, req.user.sub, 'payroll.reopen', 'tenant', tid, { mes, lancamentosApagados: apagados.length })
      return reply.send({ ok: true, removed: apagados.length })
    })
  })
}
