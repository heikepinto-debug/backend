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
//
// Fecho do mês (v116) — os lançamentos feitos pelo dono ficam logo
// «confirmados» (tenants.owner_entries_confirmed; cada oficina decide); os
// da equipa continuam à espera. O dono pode confirmar ou mudar a data a
// vários de uma vez (/ledger/confirm-many, /ledger/date-many).
//
// Várias categorias num recebimento (v116) — um recebimento pode levar
// categorias a mais (extra_category_ids), porque uma receita de um carro
// costuma ter peças, mão de obra e o resto. São etiquetas: category_id
// continua a ser a principal e nenhuma conta olha para as outras. Nos
// gastos não há: aí a categoria decide se o custo é fixo ou variável.
//
// A conta de cada departamento (v117) — as despesas de «Toda a oficina» repartem-se pelos
// departamentos activos (por igual, ou com as percentagens do dono; cada oficina decide se
// reparte). Os custos com pessoal (categorias marcadas staff_cost: salários e bónus) ficam
// numa linha à parte: a comissão e a parte que um departamento passa a outro calculam-se
// «antes dos salários», já depois de todas as outras despesas.
//
// Custos fixos e repartidos (v115) — «fixed_costs» é a lista do que a
// oficina paga todos os meses (lança-se com um toque; o que falta lançar
// entra na previsão). Um custo «repartido por N meses» (spread_months, para
// contas anuais) pesa 1/N no resultado de cada mês, a começar no mês em que
// é pago; o dinheiro e o IVA contam no mês do pagamento.
// ============================================================
import { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { withTenant, audit, can, supabase, BUCKET } from '../lib/core.js'
import { relatorioDoMes, pdfDoRelatorio } from '../lib/relatorio.js'
import { ivaDoCarro } from './quote.js'
import { folhaPrevista } from './payroll.js'
import { carroDaMatricula, type CarroLigado } from '../lib/placa.js'

// (v126) Os meses de antes da app, de um ano: o total que o dono juntou para cada mês (ver as rotas /ledger/prior-months).
type MesDeAntes = { month: string; revenue: number; costs: number; staff: number }
const MESES_PT = ['Janeiro', 'Fevereiro', 'Março', 'Abril', 'Maio', 'Junho', 'Julho', 'Agosto', 'Setembro', 'Outubro', 'Novembro', 'Dezembro']
async function mesesDeAntes(tx: any, tid: string, ano: number): Promise<MesDeAntes[]> {
  const rows = await tx`select month, revenue, costs, staff from ledger_prior_months where tenant_id = ${tid} and left(month, 4) = ${String(ano)} order by month`
  return rows.map((r: any) => ({ month: r.month, revenue: Number(r.revenue), costs: Number(r.costs), staff: Number(r.staff) }))
}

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
  spreadMonths: z.number().int().min(0).max(120).nullable().optional(),       // repartir por N meses (só o dono; 0/1 = não repartir)
  fixedCostId: z.string().uuid().nullable().optional(),                       // é o custo fixo X deste mês (só o dono)
  extraCategoryIds: z.array(z.string().uuid()).max(8).nullable().optional(),  // categorias a mais (só nos recebimentos)
  statementLineId: z.string().uuid().nullable().optional(),                   // nasce de uma linha do extracto (só o dono; só ao lançar)
  // (v126) «Os dois»: o valor divide-se por dois ou mais departamentos — nasce um lançamento por parte (só ao lançar)
  split: z.array(z.object({ departmentId: z.string().uuid(), amount: z.number().positive() })).max(8).nullable().optional(),
})

// Taxa de IVA da oficina (0 = não cobra IVA).
export async function taxaIva(tx: any, tid: string): Promise<number> {
  const [t] = await tx`select vat_rate from tenants where id = ${tid}`
  return Number(t?.vat_rate || 0)
}
// A oficina quer os lançamentos do dono logo confirmados? (por omissão, sim)
export async function donoConfirma(tx: any, tid: string): Promise<boolean> {
  const [t] = await tx`select owner_entries_confirmed from tenants where id = ${tid}`
  return t?.owner_entries_confirmed !== false
}
// O IVA que está dentro de um valor «com IVA incluído».
export const ivaDentro = (valor: number, taxa: number) => taxa > 0 ? Math.round(valor * taxa / (100 + taxa) * 100) / 100 : 0
// Meses desde o ano 0, para fazer contas com «AAAA-MM».
const mIdx = (ym: string) => { const [y, m] = ym.split('-').map(Number); return y * 12 + (m - 1) }
const mSoma = (ym: string, n: number) => { const i = mIdx(ym) + n; return `${Math.floor(i / 12)}-${String(i % 12 + 1).padStart(2, '0')}` }
// A parte de um custo repartido por n meses (a começar em `inicio`) que cabe ao mês `ym`.
// As partes são iguais; o último mês leva o acerto dos cêntimos.
export function porcao(valor: number, n: number, inicio: string, ym: string): number {
  const k = mIdx(ym) - mIdx(inicio)
  if (k < 0 || k >= n) return 0
  const p = Math.round(valor / n * 100) / 100
  return k < n - 1 ? p : Math.round((valor - p * (n - 1)) * 100) / 100
}

// Um valor para as mensagens do servidor, como a aplicação o escreve: 1.500,00 MT
export const fmtMT = (v: number) => { const [i, d] = Math.abs(v).toFixed(2).split('.'); return (v < 0 ? '−' : '') + i.replace(/\B(?=(\d{3})+(?!\d))/g, '.') + ',' + d + ' MT' }

// ── Linha do extracto (v117) ─────────────────────────────────
// O valor da linha (com sinal: + entrou, − saiu), o que já está lançado contra ela e o que falta.
// semEste: não contar este lançamento (para conferir uma alteração ao valor dele).
export async function linhaExtracto(tx: any, tid: string, lineId: string, semEste: string | null = null) {
  const [l] = await tx`
    select sl.id, sl.amount, sl.line_date::text as line_date, sl.ignored, sl.description, a.payment_method,
      coalesce((select sum(le.revenue - le.cost) from ledger_entries le
                where le.statement_line_id = sl.id and le.tenant_id = ${tid} and le.ignored = false
                  and (${semEste}::uuid is null or le.id <> ${semEste}::uuid)), 0) as alloc
    from statement_lines sl join bank_accounts a on a.id = sl.account_id
    where sl.id = ${lineId} and sl.tenant_id = ${tid}`
  if (!l) return null
  const amount = Number(l.amount), alloc = Number(l.alloc)
  return { id: l.id as string, amount, alloc, resto: Math.round((amount - alloc) * 100) / 100, date: l.line_date as string,
           ignored: !!l.ignored, method: l.payment_method as string, description: l.description as string }
}
// Um lançamento de `valor` (com sinal) cabe na linha? Devolve o erro, ou null se cabe.
export function cabeNaLinha(l: { amount: number; alloc: number; resto: number }, valor: number): string | null {
  if (valor * l.amount <= 0) return l.amount < 0 ? 'Esta linha do extracto é uma saída de dinheiro.' : 'Esta linha do extracto é uma entrada de dinheiro.'
  if (Math.abs(l.alloc + valor) > Math.abs(l.amount) + 0.005)
    return Math.abs(l.resto) < 0.005 ? 'Esta linha do extracto já está toda lançada.' : `Esta linha do extracto só tem ${fmtMT(Math.abs(l.resto))} por lançar.`
  return null
}

// Uma data AAAA-MM-DD que existe e não é no futuro? Devolve o erro, ou null.
// Tolerância de um dia: o servidor conta em UTC e a oficina pode estar umas horas à frente.
export function erroDeData(dia: string): string | null {
  const real = new Date(dia + 'T00:00:00Z')
  if (isNaN(real.getTime()) || real.toISOString().slice(0, 10) !== dia || dia < '2000-01-01') return 'Essa data não existe.'
  if (dia > new Date(Date.now() + 86400000).toISOString().slice(0, 10)) return 'A data não pode ser no futuro.'
  return null
}
// Mudar a data de conta de vários lançamentos (usado pelo «mudar a data» em massa e pelo extracto).
// A data que muda é a que decide o mês das contas: num lançamento que esteve por pagar e já foi saldado,
// é o dia em que foi saldado (e o dia do lançamento recua, se ficasse depois); nos outros, é o dia do
// lançamento. Um pagamento de carro leva consigo o dia do pagamento na folha do carro.
export async function mudarDatasLancamentos(tx: any, tid: string, ids: string[], dia: string): Promise<number> {
  const mudados = await tx`
    update ledger_entries set
      settled_on = case when settled_on is not null then ${dia}::date else settled_on end,
      entry_date = case when settled_on is not null then least(entry_date, ${dia}::date) else ${dia}::date end,
      updated_at = now()
    where tenant_id = ${tid} and id = any(${uuidsLit(ids)}::uuid[]) and ignored = false
      and coalesce(settled_on, entry_date) is distinct from ${dia}::date
    returning id, source, job_order_id`
  // Pagamentos de carros: o dia do pagamento na folha do carro acompanha (como ao registar o pagamento).
  const carros = [...new Set<string>(mudados.filter((r: any) => r.source === 'os' && r.job_order_id).map((r: any) => r.job_order_id as string))]
  if (carros.length) {
    await tx`update job_orders set paid_at = case when ${dia}::date >= current_date then now() else ${dia}::date + time '12:00' end
             where tenant_id = ${tid} and id = any(${uuidsLit(carros)}::uuid[]) and payment_status = 'paid'`
    // as outras partes do mesmo pagamento (um carro com dois departamentos) vão juntas
    await tx`update ledger_entries set entry_date = ${dia}::date, updated_at = now()
             where tenant_id = ${tid} and source = 'os' and job_order_id = any(${uuidsLit(carros)}::uuid[]) and entry_date is distinct from ${dia}::date`
  }
  return mudados.length
}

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

// Categorias a mais de um recebimento. Devolve a lista limpa (sem repetidas, sem a principal,
// pela ordem em que vieram) ou o erro. Regras: só um recebimento as pode ter; têm de ser da
// mesma oficina e de receita; a equipa só usa as que a equipa pode lançar.
const MAX_CATS_A_MAIS = 5
// jaTinha: as que o lançamento já levava (ao corrigir). Essas não voltam a ser pedidas à equipa: se o dono
// fechou entretanto uma categoria, quem lançou continua a poder corrigir o resto do seu lançamento.
async function categoriasAMais(tx: any, tid: string, dono: boolean, cat: any, pedidas: string[] | null | undefined, jaTinha: string[] = []):
  Promise<{ ids: string[] } | { erro: string; code: number }> {
  const ids = [...new Set(pedidas || [])].filter(id => id !== cat?.id)
  if (!ids.length) return { ids: [] }
  if (cat?.flow !== 'revenue') return { erro: 'Só um recebimento pode ter mais de uma categoria.', code: 400 }
  if (ids.length > MAX_CATS_A_MAIS) return { erro: `Um recebimento leva no máximo ${MAX_CATS_A_MAIS + 1} categorias.`, code: 400 }
  const linhas = await tx`select id, flow, team_visible from ledger_categories where tenant_id = ${tid} and id = any(${'{' + ids.join(',') + '}'}::uuid[])`
  if (linhas.length !== ids.length) return { erro: 'Categoria inválida.', code: 400 }
  if (linhas.some((c: any) => c.flow !== 'revenue')) return { erro: 'Num recebimento, todas as categorias têm de ser de receita.', code: 400 }
  if (!dono && linhas.some((c: any) => !c.team_visible && !jaTinha.includes(c.id))) {
    const [{ n }] = await tx`select count(*)::int as n from ledger_categories where tenant_id = ${tid} and active = true and team_visible = true`
    if (n > 0) return { erro: 'Essa categoria é lançada pelo dono.', code: 403 }
  }
  return { ids }
}
const uuidsLit = (ids: string[]) => '{' + ids.join(',') + '}'
// Para as listas: os nomes das categorias a mais, pela ordem em que foram escolhidas.
const nomesAMais = (tx: any) => tx`coalesce((select array_agg(c2.name order by array_position(le.extra_category_ids, c2.id))
  from ledger_categories c2 where c2.id = any(le.extra_category_ids)), '{}'::text[])`

// ── Pagamento de um carro → lançamento automático ────────────
// Chamado pelo pagar/desmarcar da OS (mesma transação). Apaga os
// lançamentos 'os' do carro e, se há valor, recria-os repartidos pelos
// departamentos dos serviços (proporcional ao preço). Assim o painel
// tem uma só fonte de verdade e nada se conta duas vezes.
export const METHOD_FROM_OS: Record<string, string> = { mpesa: 'mpesa', emola: 'emola', transfer: 'bank', cash: 'cash', pos: 'card' }
// opts.paidOn: o dia em que o cliente pagou (por defeito, hoje) — é o que decide o mês das contas.
// opts.vatIncluded: o valor pago inclui IVA (por defeito sim, se a oficina cobra IVA: o orçamento é + IVA).
export async function syncCarPaymentToLedger(tx: any, tid: string, joId: string, by: string, amount: number | null, method: string | null,
  opts: { paidOn?: string | null; vatIncluded?: boolean; byOwner?: boolean } = {}) {
  await tx`delete from ledger_entries where tenant_id = ${tid} and job_order_id = ${joId} and source = 'os'`
  if (!amount || amount <= 0) return
  // opts.byOwner: quem regista o pagamento é o dono — fica logo confirmado, se a oficina assim quiser.
  const jaConf = !!opts.byOwner && await donoConfirma(tx, tid)
  // (v123) Com IVA se este carro leva IVA (é o orçamento que o diz), a não ser que quem chama diga outra coisa.
  const ivaCarro = await ivaDoCarro(tx, tid, joId)
  const taxa = ivaCarro.taxaOficina
  const comIvaInc = taxa > 0 && (opts.vatIncluded ?? ivaCarro.cobra)
  const dia = opts.paidOn || null
  const [jo] = await tx`
    select jo.number, v.plate, v.brand, v.model, c.full_name as customer
    from job_orders jo left join vehicles v on v.id = jo.vehicle_id left join customers c on c.id = jo.customer_id
    where jo.id = ${joId} and jo.tenant_id = ${tid}`
  if (!jo) return
  const svcs = await tx`
    select s.department_id,
      coalesce(s.price,0) + coalesce((select sum(coalesce(i.price,0)) from job_service_items i where i.job_service_id = s.id),0) as w,
      coalesce(s.price,0) as mo,
      coalesce((select sum(coalesce(i.price,0)) from job_service_items i where i.job_service_id = s.id and i.kind = 'material'),0) as pecas
    from job_services s where s.job_order_id = ${joId} and s.tenant_id = ${tid} and s.status <> 'not_done'`
  const depts = await tx`select id, slug from departments where tenant_id = ${tid} and active = true order by sort_order, name`
  if (!depts.length) return
  const fallback = (svcs.find((x: any) => x.department_id)?.department_id) || depts[0].id
  const pesos = new Map<string, number>()
  // o que, dentro de cada departamento, é mão de obra e o que é peças (materiais com preço; os consumíveis
  // não contam como venda de peças): decide as categorias do lançamento
  const mo = new Map<string, number>(), pecas = new Map<string, number>()
  for (const x of svcs) {
    const d = x.department_id || fallback
    pesos.set(d, (pesos.get(d) || 0) + Number(x.w || 0))
    mo.set(d, (mo.get(d) || 0) + Number(x.mo || 0)); pecas.set(d, (pecas.get(d) || 0) + Number(x.pecas || 0))
  }
  const totalW = [...pesos.values()].reduce((a, b) => a + b, 0)
  const partes: [string, number][] = totalW > 0 ? [...pesos.entries()].filter(([, w]) => w > 0) : [[fallback, 1]]
  const somaW = partes.reduce((a, [, w]) => a + w, 0)
  const cats = await tx`select id, name, system_key from ledger_categories where tenant_id = ${tid} and flow = 'revenue' and active = true order by sort_order`
  // pela chave de sistema (aguenta que o dono mude o nome da categoria); se não houver, pelo nome de origem
  const catDe = (chave: string, nome: string) => cats.find((c: any) => c.system_key === chave) || cats.find((c: any) => c.name === nome)
  const catPecas = catDe('rev_parts', 'Venda de peças')
  let resto = Math.round(amount * 100)
  for (let k = 0; k < partes.length; k++) {
    const [deptId, w] = partes[k]
    const cent = k === partes.length - 1 ? resto : Math.round(amount * 100 * w / somaW)
    resto -= cent
    const slug = depts.find((d: any) => d.id === deptId)?.slug
    const catServico = (slug === 'remaps' ? catDe('rev_tuning', 'Programação e tuning') : catDe('rev_services', 'Mão de obra e serviços')) || cats[0]
    // Um trabalho com peças leva também «Venda de peças»; se for só peças, é essa a categoria.
    const temPecas = (pecas.get(deptId) || 0) > 0 && !!catPecas, temMo = (mo.get(deptId) || 0) > 0
    const cat = temPecas && !temMo ? catPecas : catServico
    const aMais = temPecas && temMo && catPecas.id !== cat?.id ? [catPecas.id] : []
    await tx`
      insert into ledger_entries (tenant_id, entry_date, department_id, is_transversal, category_id, category,
        payment_method, description, counterparty, job_order_id, plate, make, model, cost, revenue, source, created_by,
        vat_included, vat_rate, extra_category_ids, validated, validated_at, validated_by)
      values (${tid}, coalesce(${dia}::date, current_date), ${deptId}, false, ${cat?.id ?? null}, ${cat?.name ?? null},
        ${method ? (METHOD_FROM_OS[method] || null) : null}, ${'Pagamento ' + jo.number}, ${jo.customer ?? null},
        ${joId}, ${jo.plate ?? null}, ${jo.brand ?? null}, ${jo.model ?? null}, 0, ${cent / 100}, 'os', ${by},
        ${comIvaInc}, ${comIvaInc ? taxa : null}, ${uuidsLit(aMais)}::uuid[],
        ${jaConf}, case when ${jaConf} then now() else null end, ${jaConf ? by : null})`
  }
}

// O nome de uma pessoa ou fornecedor, de maneira a encontrar-se sempre igual: minúsculas e sem espaços a mais.
export const chaveNome = (nome: string) => String(nome || '').normalize('NFC').trim().replace(/\s+/g, ' ').toLowerCase()
export const PAYEE_METHODS = ['bank', 'mpesa', 'emola', 'cash'] as const

// Saldar pendentes: deixam de estar «por pagar» (ou «por receber») e passam a contar no mês do dia indicado.
// Quem salda é o dono, com o extracto à frente: ficam logo confirmados (se a oficina assim quiser).
// Devolve os que foram mesmo saldados (os que já não estavam em aberto ficam como estão).
export async function saldar(tx: any, tid: string, by: string, ids: string[], dia: string, metodo: string | null): Promise<{ id: string; valor: number }[]> {
  if (!ids.length) return []
  const jaConf = await donoConfirma(tx, tid)
  const rows = await tx`
    update ledger_entries set is_open = false, settled_on = ${dia},
      validated_at = case when ${jaConf} and not validated then now() else validated_at end,
      validated_by = case when ${jaConf} and not validated then ${by}::uuid else validated_by end,
      validated = validated or ${jaConf},
      payment_method = coalesce(${metodo}, payment_method),
      reviewed_by = case when pending_review then ${by}::uuid else reviewed_by end,
      reviewed_at = case when pending_review then now() else reviewed_at end,
      pending_review = false, updated_at = now()
    where tenant_id = ${tid} and id = any(${uuidsLit(ids)}::uuid[]) and is_open = true
    returning id, (cost + revenue) as valor`
  return rows.map((r: any) => ({ id: r.id as string, valor: Number(r.valor) }))
}

// As contas de um mês (usadas pelo ecrã das Contas do mês e pela folha de salários, para a comissão).
// opts.semFolha: sem a previsão da folha de salários (para quem só quer o resultado do mês — a própria folha,
// que precisa desta conta para a comissão, e a vista do ano).
export async function contasDoMes(tx: any, tid: string, month: string, opts: { semFolha?: boolean } = {}) {
  const from = month + '-01'
  const [{ to }] = await tx`select (${from}::date + interval '1 month')::date::text as to`
  const [{ vat, vat_def: vatDef }] = await tx`select vat_rate as vat, quote_vat_default as vat_def from tenants where id = ${tid}`
  const iva = 1 + Number(vat || 0) / 100
  // (v123) nem todos os carros levam IVA: cada orçamento diz se leva; sem nada dito, segue a oficina
  const ivaDe = (cobra: any) => (cobra === true || (cobra == null && vatDef !== false)) ? iva : 1
  const n2 = (x: number) => Math.round(x * 100) / 100
  const rows = await tx`
    select le.id, le.entry_date::text as entry_date, le.settled_on::text as settled_on, le.due_date::text as due_date, le.is_open,
           le.cost, le.revenue, le.payment_method, le.description, le.counterparty,
           le.job_order_id, le.plate, le.make, le.model, le.engine, le.source,
           le.validated, le.pending_review, (le.receipt_path is not null) as has_receipt,
           le.created_by, u.full_name as created_by_name,
           le.category_id, c.name as category_name, c.flow, c.group_name, coalesce(c.counts_in_result, true) as counts_in_result,
           le.extra_category_ids, ${nomesAMais(tx)} as extra_categories,
           c.system_key, c.nature, coalesce(c.staff_cost, false) as staff_cost, le.vat_included, le.vat_rate, le.spread_months, le.fixed_cost_id, le.statement_line_id,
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
    return { ...r, cost, revenue, vat_included: t > 0, vat_rate: t > 0 ? t : null, vat: ivaDentro(cost + revenue, t),
             spread_months: cost > 0 && Number(r.spread_months) >= 2 ? Number(r.spread_months) : null }
  }
  const todos = rows.map(num)
  const doMes = todos.filter((r: any) => !r.is_open && r.acct_date >= from && r.acct_date < to)
  const temCarro = (r: any) => !!(r.job_order_id || r.plate)

  // Lançamentos de antes deste mês que ainda interessam: os dos 5 meses anteriores (para a
  // evolução) e os custos repartidos, por mais antigos que sejam (podem ainda pesar neste mês).
  const desde = mSoma(month, -5)
  const antes = (await tx`
    select le.id, le.cost, le.revenue, le.job_order_id, le.plate, le.department_id, le.is_transversal, le.description, le.source,
           le.vat_included, le.vat_rate, le.spread_months, le.fixed_cost_id, d.name as department,
           c.name as category_name, c.nature, c.system_key, coalesce(c.staff_cost, false) as staff_cost, coalesce(c.counts_in_result, true) as counts_in_result,
           coalesce(le.settled_on, le.entry_date)::text as acct_date
    from ledger_entries le left join ledger_categories c on c.id = le.category_id left join departments d on d.id = le.department_id
    where le.tenant_id = ${tid} and le.ignored = false and le.is_open = false and le.pending_review = false
      and coalesce(le.settled_on, le.entry_date) < ${from}::date
      and ( coalesce(le.settled_on, le.entry_date) >= ${desde + '-01'}::date or le.spread_months >= 2 )`).map(num)

  // O que um lançamento pesa no resultado de um mês (sem IVA). A receita e um custo normal pesam
  // no mês em que o dinheiro mexeu; um custo repartido pesa uma parte em cada mês da sua janela.
  const ymDe = (r: any) => String(r.acct_date).slice(0, 7)
  // (v123) O pessoal é um custo de todos os meses — salários e também bónus, mesmo que o valor mude de mês
  // para mês: conta nos custos fixos, seja qual for a natureza da categoria.
  const dePessoal = (r: any) => !!r.staff_cost || r.source === 'payroll' || r.system_key === 'staff_salary' || r.system_key === 'staff_bonus'
  const fixo = (r: any) => r.nature === 'fixed' || !!r.fixed_cost_id || !!r.spread_months || dePessoal(r)
  const peso = (r: any, mes: string) => {
    const noMes = ymDe(r) === mes
    const liq = r.cost > 0 ? r.cost - r.vat : 0
    return { noMes, rec: noMes && r.revenue > 0 ? r.revenue - r.vat : 0,
             custo: liq > 0 ? (r.spread_months ? porcao(liq, r.spread_months, ymDe(r), mes) : (noMes ? liq : 0)) : 0 }
  }
  const somaMes = (linhas: any[], mes: string) => {
    const a = { entrou: 0, saiu: 0, receita: 0, custosCarros: 0, despesasOficina: 0, fixas: 0, n: 0 }
    for (const r of linhas) {
      const p = peso(r, mes)
      if (!p.noMes && p.custo === 0) continue
      a.n++
      if (p.noMes) { a.entrou += r.revenue; a.saiu += r.cost }
      a.receita += p.rec
      if (p.custo > 0) { if (temCarro(r)) a.custosCarros += p.custo; else a.despesasOficina += p.custo; if (fixo(r)) a.fixas += p.custo }
    }
    return a
  }
  // Tudo o que conta no resultado, deste mês e de antes (uma só lista, para o mês e para a evolução baterem).
  const contam = [...doMes.filter((r: any) => !r.pending_review && r.counts_in_result), ...antes.filter((r: any) => r.counts_in_result)]
  const T = somaMes(contam, month)
  const { entrou, saiu, receita, custosCarros, despesasOficina } = T

  // O pormenor do mês: por onde passou o dinheiro, IVA, departamentos, o que a equipa lançou.
  let internos = 0, equipaN = 0, equipaV = 0, ivaCobrado = 0, ivaSuportado = 0, ivaEntregue = 0, comIvaN = 0
  let amortizado = 0, pagoRepartir = 0
  const meios = new Map<string, { entrou: number; saiu: number; n: number; porConfirmar: number }>()
  // custos = os que não são de pessoal; pessoal = salários e bónus (categorias marcadas). '' = toda a oficina
  const porDept = new Map<string, { receita: number; custos: number; pessoal: number }>()
  const repartidos: any[] = []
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
    // O IVA conta no mês do pagamento: o de um recebimento é do Estado, o de uma compra recupera-se.
    if (r.vat > 0) { comIvaN++; if (r.revenue > 0) ivaCobrado += r.vat; else ivaSuportado += r.vat }
    if (r.spread_months) pagoRepartir += r.cost - r.vat
  }
  for (const r of contam) {
    const p = peso(r, month)
    if (p.rec === 0 && p.custo === 0) continue
    const chave = r.is_transversal || !r.department_id ? '' : r.department_id
    const dp = porDept.get(chave) || { receita: 0, custos: 0, pessoal: 0 }
    dp.receita += p.rec
    if (r.staff_cost) dp.pessoal += p.custo; else dp.custos += p.custo
    porDept.set(chave, dp)
    if (r.spread_months && p.custo > 0) {
      amortizado += p.custo
      const k = mIdx(month) - mIdx(ymDe(r))
      repartidos.push({ id: r.id, nome: r.description || r.category_name || 'Custo repartido', categoria: r.category_name, total: n2(r.cost - r.vat),
                        meses: r.spread_months, porMes: p.custo, desde: ymDe(r), mesesFaltam: r.spread_months - k - 1 })
    }
  }

  // Evolução: os últimos 6 meses, com as mesmas contas.
  const trend = Array.from({ length: 6 }, (_, i) => mSoma(month, i - 5)).map(mes => {
    const a = mes === month ? T : somaMes(contam, mes)
    return { month: mes, entrou: n2(a.entrou), receita: n2(a.receita), fixas: n2(a.fixas), variaveis: n2(a.custosCarros + a.despesasOficina - a.fixas),
             lucroLiquido: n2(a.receita - a.custosCarros - a.despesasOficina), temDados: a.n > 0,
             carros: 0, ticket: null as number | null }          // (v130) carros entregues com valor e ticket médio: preenchidos mais abaixo
  })

  // Custos fixos: o que a oficina paga todos os meses. Cada um está lançado neste mês, ou falta lançar.
  const modelos = await tx`
    select f.id, f.name, f.amount, f.vat_included, f.payment_method, f.category_id, c.name as category_name, f.department_id, d.name as department
    from fixed_costs f left join ledger_categories c on c.id = f.category_id left join departments d on d.id = f.department_id
    where f.tenant_id = ${tid} and f.active = true
      and to_char(f.created_at, 'YYYY-MM') <= ${month}      -- um custo fixo só conta do mês em que foi criado em diante
    order by f.sort_order, f.name`
  let fixosPorContar = 0
  const fixos = modelos.map((f: any) => {
    const valor = Number(f.amount)
    const esperado = n2(valor - (f.vat_included ? ivaDentro(valor, taxaOficina) : 0))
    // lançado neste mês: pago (conta pela data do pagamento) ou ainda por pagar (pela data do lançamento)
    const e = todos.find((r: any) => r.fixed_cost_id === f.id && r.cost > 0 && String(r.is_open ? r.entry_date : r.acct_date).slice(0, 7) === month)
    const jaConta = !!e && !e.is_open && !e.pending_review
    if (!jaConta) fixosPorContar += e ? e.cost - e.vat : esperado
    return { id: f.id, name: f.name, categoryId: f.category_id, categoryName: f.category_name, departmentId: f.department_id, department: f.department,
             amount: valor, vatIncluded: !!f.vat_included, paymentMethod: f.payment_method, esperado,
             lancado: e ? { id: e.id, valor: e.cost, liquido: n2(e.cost - e.vat), porPagar: !!e.is_open, porConfirmar: !!e.pending_review } : null }
  })
  // (v123) O pessoal na projecção: o que já conta neste mês, a folha fechada mas ainda por pagar, e — enquanto
  // nenhum salário cá caiu — a previsão da folha que ainda está em rascunho.
  let pessoalContado = 0
  for (const r of contam) if (dePessoal(r)) pessoalContado += peso(r, month).custo
  const pessoalPorPagar = n2(todos.filter((r: any) => r.is_open && r.cost > 0 && !r.pending_review && dePessoal(r) && String(r.entry_date).slice(0, 7) === month)
                                  .reduce((a: number, r: any) => a + r.cost - r.vat, 0))
  const folha = opts.semFolha ? null : await folhaPrevista(tx, tid, month)
  fixosPorContar += pessoalPorPagar + (folha?.total || 0)
  // Saúde: quanto custa um mês antes de entrar um carro, e quanto é preciso receber para o pagar.
  // margem = o que sobra de cada metical recebido depois dos custos que variam com o trabalho.
  // No mês que ainda está a correr usa-se a margem dos meses anteriores (o mês a meio engana).
  const fixosMes = T.fixas + fixosPorContar
  const variaveisMes = custosCarros + despesasOficina - T.fixas
  const passados = trend.slice(0, -1).filter(t => t.receita > 0).slice(-3)
  const usarMedia = month >= new Date().toISOString().slice(0, 7) && passados.length > 0
  const baseRec = usarMedia ? passados.reduce((a, t) => a + t.receita, 0) : receita
  const baseVar = usarMedia ? passados.reduce((a, t) => a + t.variaveis, 0) : variaveisMes
  const margem = baseRec > 0 ? (baseRec - baseVar) / baseRec : null
  const pontoEquilibrio = margem != null && margem > 0.01 ? n2(fixosMes / margem) : null
  // Por departamento (sem IVA).
  const depts = await tx`select id, name, share_out_percent, share_out_to, share_out_base, commission_percent, overhead_share
                         from departments where tenant_id = ${tid} and active = true order by sort_order, name`
  const [{ split, work_rules: regrasFolha }] = await tx`select split_overheads as split, work_rules from tenants where id = ${tid}`
  // (v131) A oficina paga as comissões só com o que sobra do mês (Salários → Regras)? Então a comissão que aqui se mostra
  // é a CALCULADA: a que se paga vê-se na folha. Quem mostra a comissão (o ecrã, o relatório) diz isso.
  const comissaoSoComSobra = (() => { try { const r = typeof regrasFolha === 'string' ? JSON.parse(regrasFolha) : regrasFolha; return r?.bonusGate?.on === true } catch { return false } })()
  const vazio = { receita: 0, custos: 0, pessoal: 0 }
  const g0 = porDept.get('') || vazio

  // A CONTA DE CADA DEPARTAMENTO (v117)
  //   recebido − custos do departamento − a parte dele nas despesas de toda a oficina ± o que passa ou recebe
  //   = ANTES DOS SALÁRIOS   ← é sobre esta linha que se calcula a comissão
  //   − salários e bónus (os dele, mais a parte dele nos de toda a oficina)
  //   = RESULTADO do departamento
  // As despesas de toda a oficina repartem-se pelos departamentos ACTIVOS: por igual, ou com as
  // percentagens que o dono escreveu (têm de estar todas e somar 100; senão, por igual).
  // Se a oficina não quiser repartir, ficam numa linha à parte, como dantes.
  const repartir = split !== false && depts.length > 0
  const escritas = depts.every((d: any) => d.overhead_share != null)
    && Math.abs(depts.reduce((a: number, d: any) => a + Number(d.overhead_share), 0) - 100) < 0.01
  const quota = new Map<string, number>(depts.map((d: any) => [d.id as string, escritas ? Number(d.overhead_share) : 100 / depts.length]))
  // divide um total pelos departamentos ao cêntimo: o último leva o acerto
  const reparte = (total: number) => {
    const m = new Map<string, number>()
    if (!repartir) return m
    let resto = Math.round(total * 100)
    const comParte = depts.filter((d: any) => (quota.get(d.id) || 0) > 0)
    comParte.forEach((d: any, i: number) => {
      const c = i === comParte.length - 1 ? resto : Math.round(total * (quota.get(d.id) || 0))
      resto -= c; m.set(d.id, c / 100)
    })
    return m
  }
  const parteGerais = reparte(g0.custos - g0.receita)     // despesas de toda a oficina, sem pessoal (menos o que ela recebeu)
  const partePessoal = reparte(g0.pessoal)                // salários e bónus lançados em «toda a oficina»

  // Regras entre departamentos (v115). Um departamento pode PASSAR uma percentagem a outro —
  // quando a equipa de um trabalha para o outro. Não mexe nos lançamentos nem no total: sai da
  // conta de um e entra na do outro. A base (v116) é o LUCRO do próprio departamento antes dos
  // salários e antes de qualquer passagem (sem lucro não passa nada) ou, se a oficina assim
  // escolher, a RECEITA.
  const proprio = (id: string) => { const v = porDept.get(id) || vazio; return v.receita - v.custos - (parteGerais.get(id) || 0) }
  const passa = new Map<string, { to: string; toName: string; percent: number; valor: number; base: 'profit' | 'revenue'; sobre: number }>()
  const recebe = new Map<string, { from: string; fromName: string; percent: number; valor: number; base: 'profit' | 'revenue' }[]>()
  for (const d of depts) {
    const pct = Number(d.share_out_percent) || 0
    const alvo = pct > 0 && d.share_out_to && d.share_out_to !== d.id ? depts.find((x: any) => x.id === d.share_out_to) : null
    if (!alvo) continue
    const v = porDept.get(d.id) || vazio
    const base: 'profit' | 'revenue' = d.share_out_base === 'revenue' ? 'revenue' : 'profit'
    const sobre = Math.max(0, base === 'revenue' ? v.receita : proprio(d.id))
    const valor = n2(sobre * pct / 100)
    passa.set(d.id, { to: alvo.id, toName: alvo.name, percent: pct, valor, base, sobre: n2(sobre) })
    if (valor > 0) recebe.set(alvo.id, [...(recebe.get(alvo.id) || []), { from: d.id, fromName: d.name, percent: pct, valor, base }])
  }
  // lucro (= antes dos salários) = receita − custos − parte das gerais − o que passa + o que recebe.
  // comissao = percentagem dessa linha (0 se o mês deu prejuízo).
  const linhaDept = (id: string, name: string, comPct = 0) => {
    const v = porDept.get(id) || vazio
    const sai = passa.get(id)?.valor || 0
    const entra = (recebe.get(id) || []).reduce((a, x) => a + x.valor, 0)
    const gerais = id ? (parteGerais.get(id) || 0) : 0
    const pesParte = id ? (partePessoal.get(id) || 0) : 0
    const lucro = n2(v.receita - v.custos - gerais - sai + entra)
    const pessoal = n2(v.pessoal + pesParte)
    return { id: id || null, name, receita: n2(v.receita), custos: n2(v.custos),
             gerais: n2(gerais), quota: id && repartir && quota.has(id) ? Math.round((quota.get(id) || 0) * 100) / 100 : null,
             lucro, antes: lucro,
             pessoal: { proprio: n2(v.pessoal), parte: n2(pesParte), total: pessoal }, resultado: n2(lucro - pessoal),
             passa: passa.get(id) || null, recebe: recebe.get(id) || [],
             comissao: comPct > 0 ? { percent: comPct, valor: lucro > 0 ? n2(lucro * comPct / 100) : 0 } : null }
  }
  const departamentos = depts.map((d: any) => linhaDept(d.id, d.name, Number(d.commission_percent) || 0))
  // Lançamentos de departamentos entretanto desligados não podem desaparecer da soma (ficam sem parte das gerais).
  for (const [id] of porDept) {
    if (id && !depts.some((d: any) => d.id === id)) {
      const nome = contam.find((r: any) => r.department_id === id)?.department || 'Outro departamento'
      departamentos.push({ ...linhaDept(id, nome), desligado: true } as any)
    }
  }
  // «Toda a oficina»: custos = tudo o que lá foi lançado (com o pessoal), para quem não reparte.
  const geral = { id: null, name: 'Toda a oficina', receita: n2(g0.receita), custos: n2(g0.custos + g0.pessoal), pessoal: n2(g0.pessoal),
                  lucro: n2(g0.receita - g0.custos - g0.pessoal), repartido: repartir }
  const overheads = { split: repartir, mode: escritas ? 'custom' : 'equal',
                      shares: depts.map((d: any) => ({ id: d.id, name: d.name, percent: Math.round((quota.get(d.id) || 0) * 100) / 100 })) }

  // Facturação — o que se facturou no mês, pago ou não: os carros entregues
  // (valor com IVA) e as outras receitas lançadas com data deste mês.
  // (v130) Vêm também os entregues nos 5 meses anteriores, para o ticket médio de cada mês da evolução. Quem pede o ano
  // inteiro (semFolha) chama esta conta mês a mês: aí basta o próprio mês.
  const entregues6 = await tx`
    select jo.charge_vat, to_char(jo.delivered_at, 'YYYY-MM') as m,
        coalesce((select sum(coalesce(s.price,0)) from job_services s where s.job_order_id = jo.id and s.tenant_id = ${tid} and s.status <> 'not_done'),0)
      + coalesce((select sum(coalesce(i.price,0)) from job_service_items i join job_services s on s.id = i.job_service_id
                  where s.job_order_id = jo.id and s.tenant_id = ${tid} and s.status <> 'not_done'),0)
      + coalesce((select sum(l.amount) from job_quote_lines l where l.job_order_id = jo.id and l.tenant_id = ${tid} and l.skipped = false),0) as net
    from job_orders jo
    where jo.tenant_id = ${tid} and jo.status = 'delivered'
      and jo.delivered_at >= ${opts.semFolha ? from : desde + '-01'}::date and jo.delivered_at < ${to}::date`
  const entreguesUm = entregues6.filter((x: any) => x.m === month)
  // TICKET MÉDIO (v130) — quanto deixa, em média, cada carro que sai: o trabalho facturado dos carros entregues no mês
  // (sem IVA) a dividir pelos carros entregues COM valor. Um carro que saiu a zero (uma garantia, por exemplo) não é
  // um «ticket»: fica de fora da média, e diz-se quantos foram.
  const ticketDe = (linhas: any[]) => {
    const com = linhas.filter((x: any) => Number(x.net) > 0.004)
    const total = n2(com.reduce((a: number, x: any) => a + Number(x.net), 0))
    return { carros: com.length, semValor: linhas.length - com.length, facturado: total, ticket: com.length ? n2(total / com.length) : null }
  }
  const tk = ticketDe(entreguesUm)
  for (const t of trend) { const k = t.month === month ? tk : ticketDe(entregues6.filter((x: any) => x.m === t.month)); t.carros = k.carros; t.ticket = k.ticket }
  const entregues = [{ net: entreguesUm.reduce((a: number, x: any) => a + Number(x.net || 0), 0), n: entreguesUm.length,
                       bruto: entreguesUm.reduce((a: number, x: any) => a + Number(x.net || 0) * ivaDe(x.charge_vat), 0) }]
  // (v126) Um carro com valor no orçamento factura pelo orçamento, no mês em que sai (acima). Um lançamento de um
  // carro SEM valor no orçamento factura por si, como os que não têm carro: senão, ligar o lançamento ao carro
  // (o que a matrícula agora faz sozinha) tirava-o da facturação.
  const [outras] = await tx`
    select coalesce(sum(le.revenue), 0) as v,
           coalesce(sum(le.revenue - case when le.vat_included and coalesce(le.vat_rate, 0) > 0 then round(le.revenue * le.vat_rate / (100 + le.vat_rate), 2) else 0 end), 0) as liq
    from ledger_entries le left join ledger_categories c on c.id = le.category_id
    where le.tenant_id = ${tid} and le.ignored = false and le.pending_review = false and le.source <> 'os'
      and (le.job_order_id is null or (
            coalesce((select sum(coalesce(s.price,0)) from job_services s where s.job_order_id = le.job_order_id and s.tenant_id = ${tid} and s.status <> 'not_done'),0)
          + coalesce((select sum(coalesce(i.price,0)) from job_service_items i join job_services s on s.id = i.job_service_id
                      where s.job_order_id = le.job_order_id and s.tenant_id = ${tid} and s.status <> 'not_done'),0)
          + coalesce((select sum(l.amount) from job_quote_lines l where l.job_order_id = le.job_order_id and l.tenant_id = ${tid} and l.skipped = false),0)) = 0)
      and le.revenue > 0 and coalesce(c.counts_in_result, true)
      and le.entry_date >= ${from}::date and le.entry_date < ${to}::date`
  const facturadoCarros = n2(Number(entregues[0]?.bruto || 0))
  const facturacao = n2(facturadoCarros + Number(outras?.v || 0))
  const facturacaoSemIva = n2(Number(entregues[0]?.net || 0) + Number(outras?.liq || 0))

  // Por confirmar de meses anteriores (para não ficar nada esquecido).
  const antigos = await tx`
    select to_char(coalesce(le.settled_on, le.entry_date), 'YYYY-MM') as m, count(*)::int as n, coalesce(sum(le.cost + le.revenue), 0) as valor
    from ledger_entries le
    where le.tenant_id = ${tid} and le.ignored = false and le.is_open = false and le.validated = false
      and coalesce(le.settled_on, le.entry_date) < ${from}::date
    group by 1 order by 1`

  // A receber: carros prontos ou entregues por pagar (falta = total, com IVA nos que levam IVA, − o que já entrou)…
  const carros = await tx`
    select jo.id, jo.number, jo.status, jo.delivered_at, jo.unpaid_delivery_ok, jo.charge_vat, v.plate, v.brand, v.model, c.full_name as customer,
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
  // (v126) O que já está lançado como «por receber» para um carro é essa mesma dívida: fica na lista dos lançamentos
  // (é lá que se salda) e o carro só aparece aqui pelo que ainda NÃO está lançado. Antes aparecia nos dois sítios.
  const lancadoPorCarro = new Map<string, number>()
  for (const r of todos) if (r.is_open && r.revenue > 0 && r.job_order_id) lancadoPorCarro.set(r.job_order_id, (lancadoPorCarro.get(r.job_order_id) || 0) + r.revenue)
  const comFalta = carros.map((x: any) => {
    const total = n2(Number(x.net) * ivaDe(x.charge_vat)), recebido = Number(x.recebido) || 0, lancado = n2(lancadoPorCarro.get(x.id) || 0)
    return { id: x.id, number: x.number, status: x.status, deliveredAt: x.delivered_at, plate: x.plate, brand: x.brand, model: x.model,
             customer: x.customer, total, recebido, lancado, falta: n2(total - recebido - lancado), unpaidOk: !!x.unpaid_delivery_ok }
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
    results: { facturacao, facturacaoSemIva, facturadoCarros, carrosEntregues: entregues[0]?.n || 0,
               // (v130) ticket médio: facturado dos carros entregues com valor (sem IVA) ÷ esses carros
               carrosFacturados: tk.carros, carrosSemValor: tk.semValor, facturadoCarrosSemIva: tk.facturado, ticketMedio: tk.ticket,
               entrou: n2(entrou), saiu: n2(saiu),
               receita: n2(receita), custosCarros: n2(custosCarros),
               lucro: n2(receita - custosCarros), despesasOficina: n2(despesasOficina), despesasFixas: n2(T.fixas),
               lucroLiquido: n2(receita - custosCarros - despesasOficina), internos: n2(internos),
               // salários e bónus do mês (categorias de pessoal), e o que fica antes deles
               pessoal: n2([...porDept.values()].reduce((x, v) => x + v.pessoal, 0)),
               antesSalarios: n2(receita - custosCarros - despesasOficina + [...porDept.values()].reduce((x, v) => x + v.pessoal, 0)),
               // custos repartidos: o que pesou neste mês e o que se pagou neste mês para repartir
               amortizado: n2(amortizado), pagoRepartir: n2(pagoRepartir) },
    trend,
    // Custos fixos do mês e saúde da oficina
    fixos: { modelos: fixos, repartidos, contados: n2(T.fixas), porContar: n2(fixosPorContar), total: n2(fixosMes),
             pessoal: { contado: n2(pessoalContado), porPagar: pessoalPorPagar, previsto: folha } },
    saude: { fixosMes: n2(fixosMes), margem: margem == null ? null : Math.round(margem * 1000) / 10, base: usarMedia ? 'media' : 'mes',
             pontoEquilibrio, cobre: pontoEquilibrio ? Math.round(receita / pontoEquilibrio * 100) : null,
             previsto: n2(receita - custosCarros - despesasOficina - fixosPorContar) },
    // IVA do mês: só dos lançamentos com o visto «IVA incluído» que já contam.
    iva: { cobrado: n2(ivaCobrado), suportado: n2(ivaSuportado), saldo: n2(ivaCobrado - ivaSuportado),
           entregue: n2(ivaEntregue), lancamentos: comIvaN },
    departamentos, geral, overheads, comissaoSoComSobra,
    equipa: { n: equipaN, valor: n2(equipaV) },
    entries: doMes,
    porConfirmar: doMes.filter((r: any) => !r.validated).length,
    anteriores: antigos.map((a: any) => ({ month: a.m, n: a.n, valor: n2(Number(a.valor)) })),
    meios: [...meios.entries()].map(([method, m]) => ({ method, entrou: n2(m.entrou), saiu: n2(m.saiu), n: m.n, porConfirmar: m.porConfirmar })),
    aReceber: { carros: aReceberCarros, outros: aReceberOutros, semRegisto,
                total: n2(aReceberCarros.reduce((a: number, x: any) => a + x.falta, 0) + aReceberOutros.reduce((a: number, r: any) => a + r.revenue, 0)) },
    aPagar: { entries: aPagar, total: n2(aPagar.reduce((a: number, r: any) => a + r.cost, 0)) },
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

  // ── Carros para ligar um lançamento. Sem procura: os que estão na
  //    oficina, mais os entregues nos últimos 30 dias. A procurar (por
  //    matrícula, número ou cliente, ignorando acentos e hífens): qualquer
  //    carro que já passou pela oficina, por mais antigo que seja.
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
          and (${like}::text is not null or jo.status <> 'delivered' or jo.updated_at > now() - interval '30 days')
          and (${like}::text is null
               or v.plate ilike ${like} or v.plate_norm like ${likeNorm}
               or jo.number ilike ${like}
               or unaccent(coalesce(c.full_name,'')) ilike unaccent(${like}))
        order by (jo.status = 'delivered'), jo.received_at desc
        limit 30`
      return { cars: rows }
    })
  })

  // (v126) Que carro do sistema tem esta matrícula? É a mesma pergunta que o servidor faz ao guardar um lançamento
  // escrito só com a matrícula — serve para o Lançar dizer, antes de guardar, a que carro o lançamento vai ficar ligado.
  app.get('/ledger/car-by-plate', { preHandler: [guardLedger()] }, async (req: any) => {
    const q = req.query as any
    return withTenant(req.user.tid, async (tx) => {
      const car = await carroDaMatricula(tx, req.user.tid, String(q.plate || ''), typeof q.date === 'string' ? q.date : null)
      if (!car) return { car: null }
      const [c] = await tx`select c.full_name as customer from job_orders jo left join customers c on c.id = jo.customer_id where jo.id = ${car.id} and jo.tenant_id = ${req.user.tid}`
      return { car: { ...car, customer: c?.customer ?? null } }
    })
  })

  // (v124) Saiu daqui a conta de um carro (/ledger/car/:joId): só o separador «Contas» do carro a usava, e esse
  // separador saiu. Os lançamentos continuam ligados ao carro (job_order_id), por isso a conta pode voltar a
  // fazer-se nas Contas do mês se for precisa.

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
      const todas = await tx`select id, flow, group_name, name, nature, counts_in_result, team_visible, system_key, staff_cost from ledger_categories
                             where tenant_id = ${req.user.tid} and active = true order by flow, sort_order, name`
      // A taxa de IVA vai junto: quem lança precisa dela para o visto «IVA incluído».
      const vatRate = await taxaIva(tx, req.user.tid)
      if (eDono(req)) return { categories: todas, vatRate }
      // «É um custo com pessoal» é coisa das contas do dono: a equipa não a recebe.
      const rows = todas.map(({ staff_cost: _s, ...c }: any) => c)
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
      // (v126) Dividido por departamentos («Os dois»): as partes têm de ser de departamentos diferentes, desta
      // oficina e ligados, e somar o valor inteiro. Nasce um lançamento por parte — como já acontece ao confirmar o
      // pagamento de um carro com serviços de dois departamentos — e as contas não precisam de saber de mais nada.
      const partes = d.split && d.split.length ? d.split : null
      if (partes) {
        if (partes.length < 2) return reply.code(400).send({ error: 'Para dividir, pelo menos dois departamentos têm de ficar com uma parte.' })
        if (cat.flow === 'neutral') return reply.code(400).send({ error: 'Um movimento interno não se divide por departamentos.' })
        if (d.isTransversal) return reply.code(400).send({ error: 'Ou é de toda a oficina, ou divide-se por departamentos: as duas coisas não.' })
        if (d.fixedCostId) return reply.code(400).send({ error: 'Um custo fixo é de um departamento só (ou de toda a oficina).' })
        if (new Set(partes.map(x => x.departmentId)).size !== partes.length) return reply.code(400).send({ error: 'Cada departamento só pode ter uma parte.' })
        const total = (d.cost ?? 0) + (d.revenue ?? 0), soma = partes.reduce((a, x) => a + x.amount, 0)
        if (Math.abs(soma - total) > 0.011)
          return reply.code(400).send({ error: `As partes somam ${soma.toLocaleString('pt-PT', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} MT e o valor é ${total.toLocaleString('pt-PT', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} MT: têm de dar o mesmo.` })
        const deps = await tx`select id, active from departments where tenant_id = ${req.user.tid} and id = any(${uuidsLit(partes.map(x => x.departmentId))}::uuid[])`
        if (deps.length !== partes.length) return reply.code(400).send({ error: 'Um dos departamentos não existe nesta oficina.' })
        if (deps.some((x: any) => !x.active)) return reply.code(400).send({ error: 'Um dos departamentos está desligado. Liga-o em Definições, ou escolhe outro.' })
        d.departmentId = partes[0].departmentId; d.isTransversal = false
      }
      const erro = validar(cat, d)
      if (erro) return reply.code(400).send({ error: erro })
      const dono = eDono(req)
      if (!dono && !cat.team_visible) {
        const [{ n }] = await tx`select count(*)::int as n from ledger_categories where tenant_id = ${req.user.tid} and active = true and team_visible = true`
        if (n > 0) return reply.code(403).send({ error: 'Essa categoria é lançada pelo dono.' })
      }
      if (!dono && cat.flow === 'neutral') return reply.code(403).send({ error: 'Movimentos internos são lançados pelo dono.' })
      const aMais = await categoriasAMais(tx, req.user.tid, dono, cat, d.extraCategoryIds)
      if ('erro' in aMais) return reply.code(aMais.code).send({ error: aMais.erro })
      if (d.jobOrderId) {
        const [car] = await tx`select v.plate, v.brand, v.model from job_orders jo left join vehicles v on v.id = jo.vehicle_id
                               where jo.id = ${d.jobOrderId} and jo.tenant_id = ${req.user.tid}`
        if (!car) return reply.code(400).send({ error: 'Esse carro não existe nesta oficina.' })
        d.plate = d.plate || car.plate; d.make = d.make || car.brand; d.model = d.model || car.model
      }
      const neutral = cat.flow === 'neutral'
      const transv = !neutral && !!d.isTransversal
      // O departamento tem de ser desta oficina e estar ligado (um desligado já não recebe lançamentos novos).
      if (!neutral && !transv && d.departmentId) {
        const [dep] = await tx`select active from departments where id = ${d.departmentId} and tenant_id = ${req.user.tid}`
        if (!dep) return reply.code(400).send({ error: 'Esse departamento não existe nesta oficina.' })
        if (!dep.active) return reply.code(400).send({ error: 'Esse departamento está desligado. Liga-o em Definições, ou escolhe outro.' })
      }
      // «IVA incluído»: só em gastos e recebimentos, e só se a oficina tem taxa de IVA.
      const taxa = d.vatIncluded ? await taxaIva(tx, req.user.tid) : 0
      const comIvaInc = !neutral && !!d.vatIncluded && taxa > 0
      // Repartir e ligar a um custo fixo: só o dono, e só em gastos.
      const eGasto = cat.flow === 'cost' && (d.cost ?? 0) > 0
      const repartir = dono && eGasto && (d.spreadMonths ?? 0) >= 2 ? d.spreadMonths! : null
      let fixoId: string | null = null
      if (dono && eGasto && d.fixedCostId) {
        const [fx] = await tx`select id from fixed_costs where id = ${d.fixedCostId} and tenant_id = ${req.user.tid}`
        if (!fx) return reply.code(400).send({ error: 'Esse custo fixo não existe nesta oficina.' })
        fixoId = fx.id
      }
      // O que o dono lança já pago ou recebido fica logo confirmado (se a oficina assim quiser).
      // Por pagar ou por receber, não: confirma-se quando for saldado.
      const aberto = !neutral && !!d.isOpen
      // Nasce de uma linha do extracto (só o dono): o sentido tem de ser o da linha e o valor tem de caber
      // no que ainda falta lançar dela. Fica com a data e o meio da linha, se não vierem outros.
      let linha: Awaited<ReturnType<typeof linhaExtracto>> = null
      if (d.statementLineId) {
        if (!dono) return reply.code(403).send({ error: 'Só o dono lança a partir do extracto.' })
        linha = await linhaExtracto(tx, req.user.tid, d.statementLineId)
        if (!linha) return reply.code(400).send({ error: 'Essa linha do extracto não existe nesta oficina.' })
        if (linha.ignored) return reply.code(409).send({ error: 'Essa linha do extracto foi posta de lado. Repõe-na primeiro.' })
        if (aberto) return reply.code(400).send({ error: 'Uma linha do extracto é dinheiro que já mexeu: não fica por pagar nem por receber.' })
        const naoCabe = cabeNaLinha(linha, (d.revenue ?? 0) - (d.cost ?? 0))
        if (naoCabe) return reply.code(400).send({ error: naoCabe })
      }
      const jaConf = dono && !aberto && await donoConfirma(tx, req.user.tid)
      const dia = d.entryDate || linha?.date || new Date().toISOString().slice(0, 10)
      // (v126) Escreveu-se a matrícula sem escolher o carro: se há um carro com essa matrícula no sistema (seja como
      // for que esteja escrita), o lançamento é dele. A matrícula guarda-se em maiúsculas.
      let placa = d.plate?.trim().toUpperCase() || null
      let ligado: CarroLigado | null = null
      if (!neutral && !d.jobOrderId && placa) {
        ligado = await carroDaMatricula(tx, req.user.tid, placa, dia)
        // ligado: a matrícula fica escrita como está na ficha do carro — um carro, uma maneira de a escrever
        if (ligado) { d.jobOrderId = ligado.id; placa = ligado.plate || placa; d.make = d.make || ligado.brand; d.model = d.model || ligado.model }
      }
      // um lançamento por parte (ou um só, que é o costume)
      const linhas = partes ? partes.map(x => ({ dep: x.departmentId as string | null, valor: x.amount })) : [{ dep: (neutral || transv ? null : d.departmentId) as string | null, valor: (d.cost ?? 0) + (d.revenue ?? 0) }]
      const eCusto = (d.cost ?? 0) > 0
      const ids: string[] = []
      for (const l of linhas) {
        const [e] = await tx`
          insert into ledger_entries (tenant_id, entry_date, department_id, is_transversal, category_id, category,
            payment_method, description, counterparty, job_order_id, plate, make, model, engine,
            cost, revenue, source, created_by, pending_review, is_open, due_date, vat_included, vat_rate, spread_months, fixed_cost_id,
            extra_category_ids, validated, validated_at, validated_by, statement_line_id, reconciled)
          values (${req.user.tid}, ${dia},
            ${l.dep}, ${transv}, ${cat.id}, ${cat.name},
            ${d.paymentMethod ?? linha?.method ?? null}, ${d.description?.trim() || null}, ${d.counterparty?.trim() || null},
            ${d.jobOrderId ?? null}, ${placa}, ${d.make?.trim() || null}, ${d.model?.trim() || null}, ${d.engine?.trim() || null},
            ${eCusto ? l.valor : 0}, ${eCusto ? 0 : l.valor}, 'app', ${req.user.sub}, ${!dono}, ${!neutral && !!d.isOpen}, ${!neutral && d.isOpen ? (d.dueDate ?? null) : null},
            ${comIvaInc}, ${comIvaInc ? taxa : null}, ${repartir}, ${fixoId}, ${uuidsLit(aMais.ids)}::uuid[],
            ${jaConf}, case when ${jaConf} then now() else null end, ${jaConf ? req.user.sub : null},
            ${linha?.id ?? null}, ${!!linha})
          returning id`
        ids.push(e.id)
        await audit(tx, req.user.tid, req.user.sub, 'ledger.create', 'ledger_entry', e.id, { categoria: cat.name, cost: eCusto ? l.valor : 0, revenue: eCusto ? 0 : l.valor,
          ...(linha ? { linhaExtracto: linha.id } : {}), ...(partes ? { dividido: linhas.length } : {}), ...(ligado ? { ligadoPelaMatricula: ligado.number } : {}) })
      }
      return reply.send({ ok: true, id: ids[0], ids, pendingReview: !dono, confirmed: jaConf,
        ...(ligado ? { linkedTo: { id: ligado.id, number: ligado.number, status: ligado.status, plate: ligado.plate, brand: ligado.brand, model: ligado.model } } : {}) })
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
               le.extra_category_ids, ${nomesAMais(tx)} as extra_categories,
               le.payment_method, le.description, le.counterparty,
               le.job_order_id, le.plate, le.plate_norm, le.make, le.model, le.engine,
               le.cost, le.revenue, le.source, le.reconciled, le.validated, le.ignored, le.created_at,
               le.is_open, le.due_date, le.settled_on, le.vat_included, le.vat_rate, le.spread_months, le.fixed_cost_id,
               le.statement_line_id,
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
        delete d.reconciled; delete d.validated; delete d.ignored; delete d.spreadMonths; delete d.fixedCostId
      }
      delete d.statementLineId        // liga-se e desliga-se no ecrã dos Extractos
      delete d.split                  // dividir por departamentos é só ao lançar: depois, cada parte corrige-se por si
      if (typeof d.plate === 'string') d.plate = d.plate.trim().toUpperCase() || null     // (v126) matrículas em maiúsculas
      const v = (key: string, col: string) => d[key] !== undefined ? d[key] : ex[col]
      const catId = v('categoryId', 'category_id')
      const [cat] = catId ? await tx`select id, flow, name, team_visible from ledger_categories where id = ${catId} and tenant_id = ${req.user.tid}` : [null]
      // A equipa, ao TROCAR a categoria do seu lançamento, fica sujeita às mesmas regras de quando lança:
      // nem movimentos internos, nem categorias que o dono não abriu para ela.
      if (!eDono(req) && cat && cat.id !== ex.category_id) {
        if (cat.flow === 'neutral') return reply.code(403).send({ error: 'Movimentos internos são lançados pelo dono.' })
        if (!cat.team_visible) {
          const [{ n }] = await tx`select count(*)::int as n from ledger_categories where tenant_id = ${req.user.tid} and active = true and team_visible = true`
          if (n > 0) return reply.code(403).send({ error: 'Essa categoria é lançada pelo dono.' })
        }
      }
      // Categorias a mais: as que vêm no pedido; se não vêm, ficam as que estavam. Em qualquer caso voltam a
      // passar pelas regras com a categoria principal que ficar (mudar para gasto, por exemplo, tira-as).
      let extras: string[] = ex.extra_category_ids || []
      if (d.extraCategoryIds !== undefined) {
        const aMais = await categoriasAMais(tx, req.user.tid, eDono(req), cat, d.extraCategoryIds, [...extras, ex.category_id].filter(Boolean))
        if ('erro' in aMais) return reply.code(aMais.code).send({ error: aMais.erro })
        extras = aMais.ids
      } else if (extras.length) {
        extras = cat?.flow === 'revenue' ? extras.filter((id: string) => id !== cat.id) : []
      }
      const merged = {
        cost: Number(v('cost', 'cost')), revenue: Number(v('revenue', 'revenue')),
        departmentId: v('departmentId', 'department_id'), isTransversal: v('isTransversal', 'is_transversal'),
        isOpen: !!v('isOpen', 'is_open'),
      }
      if (cat) { const erro = validar(cat, merged); if (erro) return reply.code(400).send({ error: erro }) }
      // Feito pela folha de salários (v119): o valor e a categoria mudam-se na folha, reabrindo-a. O dia, o meio, o departamento e o «pago» mudam-se aqui.
      if ((ex.source === 'payroll' || ex.source === 'advance') && (Math.abs(merged.cost - Number(ex.cost)) > 0.004 || merged.revenue !== 0 || (cat?.id ?? null) !== ex.category_id || !!v('ignored', 'ignored')
          || !!d.jobOrderId || Number(v('spreadMonths', 'spread_months')) >= 2 || !!v('vatIncluded', 'vat_included')))
        return reply.code(409).send({ error: ex.source === 'advance' ? 'Este lançamento vem de um adiantamento ou empréstimo. Para mudar o valor, apaga-o e regista-o de novo em Salários → Pessoas.'
          : 'Este lançamento vem da folha de salários. Para mudar o valor ou a categoria, reabre a folha em Salários.' })
      // Ligado a uma linha do extracto: o valor novo tem de continuar a caber nela, e não volta a «por pagar».
      if (ex.statement_line_id && !v('ignored', 'ignored')) {
        const novo = merged.revenue - merged.cost, antigo = Number(ex.revenue) - Number(ex.cost)
        if (merged.isOpen) return reply.code(409).send({ error: 'Este lançamento está ligado a uma linha do extracto: o dinheiro já mexeu. Para o pôr por pagar, desliga-o primeiro nos Extractos.' })
        if (Math.abs(novo - antigo) > 0.004) {
          const l = await linhaExtracto(tx, req.user.tid, ex.statement_line_id, ex.id)
          const naoCabe = l ? cabeNaLinha(l, novo) : null
          if (naoCabe) return reply.code(409).send({ error: `${naoCabe} Para mudar o valor deste lançamento, desliga-o primeiro nos Extractos.` })
        }
      }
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
      // (v126) Ficou com matrícula e sem carro escolhido: se há um carro com essa matrícula no sistema, é dele.
      // (Os lançamentos automáticos — pagamento de um carro, salários — não passam por aqui.)
      let ligado: CarroLigado | null = null
      if (!neutral && ex.source === 'app' && !v('jobOrderId', 'job_order_id') && v('plate', 'plate')) {
        const diaLanc = v('entryDate', 'entry_date')
        ligado = await carroDaMatricula(tx, req.user.tid, v('plate', 'plate'), diaLanc instanceof Date ? diaLanc.toISOString().slice(0, 10) : String(diaLanc || ''))
        if (ligado) { d.jobOrderId = ligado.id; if (ligado.plate) d.plate = ligado.plate; if (!v('make', 'make')) d.make = ligado.brand; if (!v('model', 'model')) d.model = ligado.model }
      }
      // Ao MUDAR de departamento: tem de ser desta oficina e estar ligado (o que já estava num desligado pode lá ficar).
      if (!neutral && !transv && merged.departmentId && merged.departmentId !== ex.department_id) {
        const [dep] = await tx`select active from departments where id = ${merged.departmentId} and tenant_id = ${req.user.tid}`
        if (!dep) return reply.code(400).send({ error: 'Esse departamento não existe nesta oficina.' })
        if (!dep.active) return reply.code(400).send({ error: 'Esse departamento está desligado. Liga-o em Definições, ou escolhe outro.' })
      }
      // Passar de «por pagar» para «pago» ao editar: fica saldado hoje. O contrário limpa a data.
      const aberto = !neutral && merged.isOpen
      // IVA incluído: ao ligar, grava a taxa de hoje; se já estava ligado, mantém a taxa com que nasceu.
      const querIva = !neutral && !!v('vatIncluded', 'vat_included')
      const taxaLanc = !querIva ? null : (ex.vat_included && ex.vat_rate != null ? Number(ex.vat_rate) : await taxaIva(tx, req.user.tid))
      const comIvaInc = querIva && !!taxaLanc && taxaLanc > 0
      // Repartir por meses e custo fixo: só fazem sentido num gasto.
      const eGasto = cat?.flow === 'cost' && merged.cost > 0
      const nRep = Number(v('spreadMonths', 'spread_months')) || 0
      const repartir = eGasto && nRep >= 2 ? nRep : null
      let fixoId: string | null = eGasto ? (v('fixedCostId', 'fixed_cost_id') ?? null) : null
      if (fixoId && d.fixedCostId) {
        const [fx] = await tx`select id from fixed_costs where id = ${fixoId} and tenant_id = ${req.user.tid}`
        if (!fx) return reply.code(400).send({ error: 'Esse custo fixo não existe nesta oficina.' })
      }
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
        spread_months = ${repartir}, fixed_cost_id = ${fixoId},
        extra_category_ids = ${uuidsLit(extras)}::uuid[],
        updated_at = now()
        where id = ${req.params.id} and tenant_id = ${req.user.tid}`
      await audit(tx, req.user.tid, req.user.sub, 'ledger.update', 'ledger_entry', req.params.id, ligado ? { ligadoPelaMatricula: ligado.number } : {})
      return reply.send({ ok: true, ...(ligado ? { linkedTo: { id: ligado.id, number: ligado.number, status: ligado.status, plate: ligado.plate, brand: ligado.brand, model: ligado.model } } : {}) })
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
      if (ex.source === 'advance') return reply.code(409).send({ error: 'Este lançamento vem de um adiantamento ou empréstimo. Apaga-o em Salários → Pessoas.' })
      if (ex.source === 'payroll') return reply.code(409).send({ error: 'Este lançamento vem da folha de salários. Para o tirar das contas, reabre a folha em Salários.' })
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

  // ── Mudar a data de vários de uma vez (só o dono) ───────────
  // Para quando se lançou um mês inteiro com a data de hoje. A data que muda é a que decide o mês
  // das contas: num lançamento que esteve por pagar e já foi saldado, é o dia em que foi saldado
  // (e o dia do lançamento recua, se ficasse depois); nos outros, é o dia do lançamento.
  // Um pagamento de carro leva consigo o dia do pagamento na folha do carro.
  app.post('/ledger/date-many', { preHandler: [guard('pricing:manage')] }, async (req: any, reply) => {
    const b = z.object({ ids: z.array(z.string().uuid()).min(1).max(1000), date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) }).safeParse(req.body)
    if (!b.success) return reply.code(400).send({ error: 'Escolhe os lançamentos e a data.' })
    const dia = b.data.date
    const erroData = erroDeData(dia)
    if (erroData) return reply.code(400).send({ error: erroData })
    const ids = [...new Set(b.data.ids)]
    return withTenant(req.user.tid, async (tx) => {
      const tid = req.user.tid
      const mudados = { length: await mudarDatasLancamentos(tx, tid, ids, dia) }
      await audit(tx, tid, req.user.sub, 'ledger.date_many', 'tenant', tid, { pedidos: ids.length, mudados: mudados.length, data: dia })
      return reply.send({ ok: true, changed: mudados.length, month: dia.slice(0, 7) })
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
      await saldar(tx, req.user.tid, req.user.sub, [req.params.id], dia, b.data.paymentMethod ?? null)
      await audit(tx, req.user.tid, req.user.sub, 'ledger.settle', 'ledger_entry', req.params.id, { date: dia })
      return reply.send({ ok: true })
    })
  })

  // ── Saldar vários de uma vez (v122, só o dono) ──────────────
  // Para quando se paga no mesmo dia e pelo mesmo meio a uma pessoa (salário, comissão e aluguer) ou a várias
  // (os salários todos). Os que já não estavam por pagar ficam como estão e contam-se como saltados.
  app.post('/ledger/settle-many', { preHandler: [guard('pricing:manage')] }, async (req: any, reply) => {
    const b = z.object({
      ids: z.array(z.string().uuid()).min(1).max(500),
      date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
      paymentMethod: z.enum(METHODS).nullable().optional(),
    }).safeParse(req.body || {})
    if (!b.success) return reply.code(400).send({ error: 'Escolhe os lançamentos, o dia e o meio de pagamento.' })
    const dia = b.data.date || new Date().toISOString().slice(0, 10)
    const erroData = erroDeData(dia)
    if (erroData) return reply.code(400).send({ error: erroData })
    const ids = [...new Set(b.data.ids)]
    return withTenant(req.user.tid, async (tx) => {
      const feitos = await saldar(tx, req.user.tid, req.user.sub, ids, dia, b.data.paymentMethod ?? null)
      await audit(tx, req.user.tid, req.user.sub, 'ledger.settle_many', 'tenant', req.user.tid, { pedidos: ids.length, saldados: feitos.length, date: dia })
      return reply.send({ ok: true, settled: feitos.length, skipped: ids.length - feitos.length, total: Math.round(feitos.reduce((a, r) => a + r.valor, 0) * 100) / 100 })
    })
  })

  // ── Dados de pagamento de cada pessoa ou fornecedor (v122, só o dono) ──
  // O meio preferido, o número para pagar (NIB ou conta, ou o contacto do M-Pesa / e-Mola: é o que se copia
  // na hora de pagar) e notas (banco, titular). Encontram-se pelo nome, que é o que os lançamentos guardam.
  app.get('/ledger/payees', { preHandler: [guard('pricing:manage')] }, async (req: any) => {
    return withTenant(req.user.tid, async (tx) => {
      const rows = await tx`select name_key, name, pay_method, pay_number, pay_details from payees where tenant_id = ${req.user.tid} order by name`
      return { payees: rows.map((r: any) => ({ key: r.name_key, name: r.name, method: r.pay_method, number: r.pay_number, details: r.pay_details })) }
    })
  })
  app.put('/ledger/payees', { preHandler: [guard('pricing:manage')] }, async (req: any, reply) => {
    const b = z.object({ name: z.string().trim().min(1).max(160), method: z.enum(PAYEE_METHODS).nullable().optional(),
      number: z.string().trim().max(60).nullable().optional(), details: z.string().trim().max(300).nullable().optional() }).safeParse(req.body)
    if (!b.success) return reply.code(400).send({ error: 'Confirma o nome, o meio, o número (até 60 letras) e as notas (até 300).' })
    const d = b.data, chave = chaveNome(d.name), metodo = d.method ?? null, numero = d.number?.trim() || null, notas = d.details?.trim() || null
    if (!chave) return reply.code(400).send({ error: 'Falta o nome.' })
    return withTenant(req.user.tid, async (tx) => {
      // sem meio, sem número e sem notas: deixa de haver registo
      if (!metodo && !numero && !notas) {
        await tx`delete from payees where tenant_id = ${req.user.tid} and name_key = ${chave}`
        return reply.send({ ok: true, payee: null })
      }
      await tx`
        insert into payees (tenant_id, name_key, name, pay_method, pay_number, pay_details, updated_by)
        values (${req.user.tid}, ${chave}, ${d.name.trim()}, ${metodo}, ${numero}, ${notas}, ${req.user.sub})
        on conflict (tenant_id, name_key) do update set name = excluded.name, pay_method = excluded.pay_method, pay_number = excluded.pay_number,
          pay_details = excluded.pay_details, updated_by = excluded.updated_by, updated_at = now()`
      await audit(tx, req.user.tid, req.user.sub, 'ledger.payee', 'tenant', req.user.tid, { nome: d.name.trim(), meio: metodo })      // o número da conta não vai para o histórico
      return reply.send({ ok: true, payee: { key: chave, name: d.name.trim(), method: metodo, number: numero, details: notas } })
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

  // ── CUSTOS FIXOS (só o dono) ────────────────────────────────
  // A lista do que a oficina paga todos os meses. Não é um lançamento: é o
  // modelo de onde se lança o de cada mês, e o que entra na previsão enquanto falta.
  const fixoBody = z.object({
    name: z.string().trim().min(2).max(80),
    categoryId: z.string().uuid(),
    departmentId: z.string().uuid().nullable().optional(),
    amount: z.number().positive().max(1_000_000_000),
    vatIncluded: z.boolean().optional(),
    paymentMethod: z.enum(METHODS).nullable().optional(),
  })
  const conferirFixo = async (tx: any, tid: string, d: any): Promise<string | null> => {
    if (d.categoryId) {
      const [c] = await tx`select flow from ledger_categories where id = ${d.categoryId} and tenant_id = ${tid}`
      if (!c || c.flow !== 'cost') return 'Escolhe uma categoria de gasto.'
    }
    if (d.departmentId) {
      const [dp] = await tx`select 1 from departments where id = ${d.departmentId} and tenant_id = ${tid}`
      if (!dp) return 'Esse departamento não existe nesta oficina.'
    }
    return null
  }
  app.get('/ledger/fixed', { preHandler: [guard('pricing:manage')] }, async (req: any) => {
    return withTenant(req.user.tid, async (tx) => {
      const rows = await tx`
        select f.id, f.name, f.amount, f.vat_included, f.payment_method, f.active, f.category_id, c.name as category_name, f.department_id, d.name as department
        from fixed_costs f left join ledger_categories c on c.id = f.category_id left join departments d on d.id = f.department_id
        where f.tenant_id = ${req.user.tid} order by f.active desc, f.sort_order, f.name`
      return { fixed: rows.map((f: any) => ({ ...f, amount: Number(f.amount) })) }
    })
  })
  app.post('/ledger/fixed', { preHandler: [guard('pricing:manage')] }, async (req: any, reply) => {
    const p = fixoBody.safeParse(req.body)
    if (!p.success) return reply.code(400).send({ error: 'Escreve o nome, a categoria e o valor do custo fixo.' })
    const d = p.data
    return withTenant(req.user.tid, async (tx) => {
      const erro = await conferirFixo(tx, req.user.tid, d)
      if (erro) return reply.code(400).send({ error: erro })
      const [dup] = await tx`select 1 from fixed_costs where tenant_id = ${req.user.tid} and active and lower(name) = ${d.name.toLowerCase()}`
      if (dup) return reply.code(409).send({ error: 'Já existe um custo fixo com esse nome.' })
      const [{ n }] = await tx`select coalesce(max(sort_order), 0) + 1 as n from fixed_costs where tenant_id = ${req.user.tid}`
      const [f] = await tx`
        insert into fixed_costs (tenant_id, name, category_id, department_id, amount, vat_included, payment_method, sort_order)
        values (${req.user.tid}, ${d.name}, ${d.categoryId}, ${d.departmentId ?? null}, ${d.amount}, ${!!d.vatIncluded}, ${d.paymentMethod ?? null}, ${n})
        returning id`
      await audit(tx, req.user.tid, req.user.sub, 'ledger.fixed_create', 'fixed_cost', f.id, { nome: d.name, valor: d.amount })
      return reply.code(201).send({ ok: true, id: f.id })
    })
  })
  app.patch('/ledger/fixed/:id', { preHandler: [guard('pricing:manage')] }, async (req: any, reply) => {
    const p = fixoBody.partial().extend({ active: z.boolean().optional() }).safeParse(req.body)
    if (!p.success) return reply.code(400).send({ error: 'Confirma o nome e o valor do custo fixo.' })
    const d = p.data
    return withTenant(req.user.tid, async (tx) => {
      const [f] = await tx`select * from fixed_costs where id = ${req.params.id} and tenant_id = ${req.user.tid}`
      if (!f) return reply.code(404).send({ error: 'Custo fixo não encontrado' })
      const erro = await conferirFixo(tx, req.user.tid, d)
      if (erro) return reply.code(400).send({ error: erro })
      await tx`update fixed_costs set
        name = ${d.name ?? f.name}, category_id = ${d.categoryId ?? f.category_id},
        department_id = ${d.departmentId !== undefined ? d.departmentId : f.department_id},
        amount = ${d.amount ?? f.amount}, vat_included = ${d.vatIncluded ?? f.vat_included},
        payment_method = ${d.paymentMethod !== undefined ? d.paymentMethod : f.payment_method}, active = ${d.active ?? f.active}
        where id = ${f.id} and tenant_id = ${req.user.tid}`
      await audit(tx, req.user.tid, req.user.sub, 'ledger.fixed_update', 'fixed_cost', f.id, { nome: d.name ?? f.name, activo: d.active ?? f.active })
      return reply.send({ ok: true })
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
    return withTenant(req.user.tid, (tx) => contasDoMes(tx, req.user.tid, month))
  })

  // ── O RELATÓRIO DO MÊS (v130, só o dono): o resumo das Contas do mês em PDF (para imprimir e arquivar) ou as
  // folhas para o Excel (que o browser escreve). Sai da mesma conta do ecrã: ver lib/relatorio.ts.
  //   ?month=AAAA-MM  &format=pdf|excel  &lists=0 (PDF sem as listas atrás)  &at=AAAA-MM-DDTHH:MM (o relógio de quem pede)
  // O PDF vai em base64 dentro de JSON, como as fotografias, para servir o mesmo caminho autenticado da aplicação.
  // O servidor não guarda cópia. No registo de acções fica só QUEM tirou o relatório de QUE mês — nunca valores.
  app.get('/ledger/month/report', { preHandler: [guard('pricing:manage')] }, async (req: any, reply) => {
    const q = req.query as any, tid = req.user.tid
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(q.month || '')) return reply.code(400).send({ error: 'Falta o mês do relatório.' })
    const formato: 'pdf' | 'excel' | null = q.format === 'pdf' ? 'pdf' : q.format === 'excel' ? 'excel' : null
    if (!formato) return reply.code(400).send({ error: 'Escolhe o formato do relatório: PDF ou Excel.' })
    const month: string = q.month, listas = formato === 'excel' || q.lists !== '0'
    // O dia e a hora de quem pede: aceita-se o relógio do aparelho se andar perto do do servidor (até um dia); senão, UTC.
    const agora = Date.now()
    const local = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(q.at || '') ? Date.parse(q.at + ':00Z') : NaN
    const offMin = !isNaN(local) && Math.abs(local - agora) <= 26 * 3600e3 ? Math.round((local - agora) / 60000 / 15) * 15 : null
    const relogio = new Date(agora + (offMin || 0) * 60000).toISOString()
    const hoje = relogio.slice(0, 10)
    const at = `${hoje.slice(8, 10)}/${hoje.slice(5, 7)}/${hoje.slice(0, 4)} às ${relogio.slice(11, 16)}${offMin == null ? ' (hora UTC)' : ''}`
    if (month > hoje.slice(0, 7)) return reply.code(400).send({ error: 'Esse mês ainda não chegou.' })
    const { t, c } = await withTenant(tid, async (tx) => {
      const [t] = await tx`select name, nuit, address, phone, email, logo_url, brand_primary_color as brand from tenants where id = ${tid}`
      const c = await contasDoMes(tx, tid, month)
      await audit(tx, tid, req.user.sub, 'ledger.report', 'tenant', tid, { mes: month, formato, listas })
      return { t, c }
    })
    const rel = relatorioDoMes(c, { workshop: { name: t?.name || 'Oficina', nuit: t?.nuit || null, address: t?.address || null, phone: t?.phone || null, email: t?.email || null },
                                    by: String(req.user.name || 'o dono'), at, hoje, offMin: offMin || 0 })
    if (formato === 'excel') return reply.send({ meta: rel.meta, notes: rel.notes, folhas: rel.folhas })
    let logo: Buffer | null = null
    if (t?.logo_url) {
      try { const r = await fetch(t.logo_url, { signal: AbortSignal.timeout(4000) }); if (r.ok) logo = Buffer.from(await r.arrayBuffer()) } catch { /* sem logótipo, segue sem ele */ }
    }
    const { buf, pages } = await pdfDoRelatorio(rel, { logo, brand: t?.brand || null, lists: listas })
    return reply.send({ filename: `${rel.meta.fileBase}.pdf`, mime: 'application/pdf', pages, base64: buf.toString('base64'), meta: rel.meta, notes: rel.notes })
  })

  // ── O ANO (v121, só o dono): a saúde da oficina, mês a mês e acumulada ──
  // Cada mês sai da mesma conta das Contas do mês (para os números baterem sempre). Os meses
  // que ainda não chegaram vêm vazios. O que está por receber e por pagar é o de agora.
  app.get('/ledger/year', { preHandler: [guard('pricing:manage')] }, async (req: any) => {
    const hoje = new Date().toISOString().slice(0, 10), esteMes = hoje.slice(0, 7)
    const y = /^\d{4}$/.test((req.query as any)?.year || '') ? Number((req.query as any).year) : Number(hoje.slice(0, 4))
    const tid = req.user.tid
    const n2 = (x: number) => Math.round(x * 100) / 100
    return withTenant(tid, async (tx) => {
      const months: any[] = []
      let acum = 0, agora: any = null
      // (v126) Os meses de antes da app: o total que o dono juntou soma-se ao que a app tiver nesse mês.
      const antes = new Map<string, MesDeAntes>((await mesesDeAntes(tx, tid, y)).map(r => [r.month, r]))
      for (let m = 1; m <= 12; m++) {
        const mes = `${y}-${String(m).padStart(2, '0')}`
        if (mes > esteMes) { months.push({ month: mes, futuro: true }); continue }
        const c = await contasDoMes(tx, tid, mes, { semFolha: true }); const R = c.results
        if (mes === esteMes) agora = c
        const h = antes.get(mes) || null
        const hr = h ? h.revenue : 0, hc = h ? h.costs : 0, hs = h ? h.staff : 0
        const daApp = R.entrou !== 0 || R.saiu !== 0 || R.receita !== 0 || R.despesasOficina !== 0 || R.custosCarros !== 0
        const lucro = n2(R.lucroLiquido + hr - hc - hs)
        acum = n2(acum + lucro)
        months.push({ month: mes, futuro: false, aCorrer: mes === esteMes, temDados: daApp || !!h, daApp,
          antes: h ? { receita: hr, custos: hc, pessoal: hs, lucro: n2(hr - hc - hs) } : null,
          entrou: n2(R.entrou + hr), receita: n2(R.receita + hr), custosCarros: R.custosCarros, despesas: n2(R.despesasOficina - R.pessoal), custosAntes: hc,
          antesSalarios: n2(R.antesSalarios + hr - hc), pessoal: n2(R.pessoal + hs),
          lucroLiquido: lucro, acumulado: acum,
          carros: R.carrosFacturados, facturadoCarros: R.facturadoCarrosSemIva, ticket: R.ticketMedio })
      }
      if (!agora) agora = await contasDoMes(tx, tid, esteMes, { semFolha: true })
      const com = months.filter(m => !m.futuro)
      const soma = (k: string) => n2(com.reduce((a, m) => a + (m[k] || 0), 0))
      const [{ deve }] = await tx`
        select coalesce(sum(a.amount - coalesce((select sum(mv.amount) from staff_advance_moves mv where mv.advance_id = a.id and mv.tenant_id = ${tid}), 0)), 0) as deve
        from staff_advances a where a.tenant_id = ${tid}`
      const [{ primeiro }] = await tx`select to_char(min(coalesce(settled_on, entry_date)), 'YYYY') as primeiro from ledger_entries where tenant_id = ${tid} and ignored = false and is_open = false`
      const [{ primeiroAntes }] = await tx`select min(left(month, 4)) as "primeiroAntes" from ledger_prior_months where tenant_id = ${tid}`
      const anos = [primeiro, primeiroAntes].filter(Boolean).map(Number)
      const receita = soma('receita'), lucro = soma('lucroLiquido')
      return { year: y, firstYear: anos.length ? Math.min(...anos) : y, thisYear: Number(hoje.slice(0, 4)), months,
        totals: { entrou: soma('entrou'), receita, custosCarros: soma('custosCarros'), despesas: soma('despesas'), custosAntes: soma('custosAntes'),
                  antesSalarios: soma('antesSalarios'), pessoal: soma('pessoal'),
                  lucroLiquido: lucro, margem: receita > 0 ? Math.round(lucro / receita * 1000) / 10 : null, mesesComDados: com.filter(m => m.temDados).length,
                  mesesAntes: com.filter(m => m.antes).length,
                  carros: soma('carros'), facturadoCarros: soma('facturadoCarros'), ticket: soma('carros') > 0 ? n2(soma('facturadoCarros') / soma('carros')) : null },
        pendentes: { aReceber: agora.aReceber.total, aPagar: agora.aPagar.total, pessoalDeve: n2(Number(deve)) } }
    })
  })

  // ── MESES DE ANTES DA APP (v126, só o dono) ─────────────────
  // Pedido do dono (9 Dez 2026), que tinha o ano num Excel: «só importar os saldos de cada mês para mim já funciona,
  // não precisas importar os lançamentos». Por mês: o que se recebeu, os custos sem salários e os salários.
  // Não são lançamentos (não entram nas Contas do mês, nos extractos nem nos carros): só a Saúde da empresa os soma.
  // Gravar um ano troca os meses desse ano pelos que vierem; um mês a zeros deixa de existir.
  app.get('/ledger/prior-months', { preHandler: [guard('pricing:manage')] }, async (req: any) => {
    const y = /^\d{4}$/.test((req.query as any)?.year || '') ? Number((req.query as any).year) : Number(new Date().toISOString().slice(0, 4))
    return withTenant(req.user.tid, async (tx) => ({ year: y, months: await mesesDeAntes(tx, req.user.tid, y) }))
  })
  app.put('/ledger/prior-months', { preHandler: [guard('pricing:manage')] }, async (req: any, reply) => {
    const valor = z.number().min(0).max(99_999_999_999).nullable().optional()
    const b = z.object({ year: z.number().int().min(2000).max(2100),
      months: z.array(z.object({ month: z.number().int().min(1).max(12), revenue: valor, costs: valor, staff: valor })).max(12) }).safeParse(req.body)
    if (!b.success) return reply.code(400).send({ error: 'Em cada mês vai o que se recebeu, os custos e os salários, em números sem sinal de menos.' })
    const { year, months } = b.data, tid = req.user.tid
    if (new Set(months.map(m => m.month)).size !== months.length) return reply.code(400).send({ error: 'Cada mês só pode vir uma vez.' })
    const r2 = (x: number | null | undefined) => Math.round((x || 0) * 100) / 100
    const linhas = months.map(m => ({ n: m.month, mes: `${year}-${String(m.month).padStart(2, '0')}`, revenue: r2(m.revenue), costs: r2(m.costs), staff: r2(m.staff) }))
      .filter(l => l.revenue > 0 || l.costs > 0 || l.staff > 0)
    const esteMes = new Date().toISOString().slice(0, 7)
    const cedo = linhas.find(l => l.mes > esteMes)
    if (cedo) return reply.code(400).send({ error: `${MESES_PT[cedo.n - 1]} de ${year} ainda não chegou: só se juntam meses que já começaram.` })
    return withTenant(tid, async (tx) => {
      await tx`delete from ledger_prior_months where tenant_id = ${tid} and left(month, 4) = ${String(year)}`
      for (const l of linhas)
        await tx`insert into ledger_prior_months (tenant_id, month, revenue, costs, staff, updated_by) values (${tid}, ${l.mes}, ${l.revenue}, ${l.costs}, ${l.staff}, ${req.user.sub})`
      // No registo fica só que se mexeu e em quantos meses: os valores são contas da empresa, não vão para lá.
      await audit(tx, tid, req.user.sub, 'ledger.prior_months', 'tenant', tid, { ano: year, meses: linhas.length })
      return { ok: true, year, months: await mesesDeAntes(tx, tid, year) }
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
