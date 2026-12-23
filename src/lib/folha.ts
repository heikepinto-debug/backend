// ============================================================
// A conta do salário de uma pessoa num mês (v119).
// Sem base de dados: recebe o que precisa e devolve a conta linha a linha.
//
//   valor da hora  = salário do mês ÷ horas previstas da pessoa nesse mês
//   faltas         = horas dos dias em falta × valor da hora (descontam sempre)
//   horas em falta = só descontam se passarem a tolerância (% das horas previstas); aí descontam todas
//   ganhou no mês  = salário − faltas − horas em falta + comissão + fixos no recibo + bónus
//   descontos      = no máximo um terço do que ganhou; o resto segue para o mês seguinte
//   a pagar        = ganhou − descontos − adiantamentos      (ou o valor que o dono escrever)
//
// (v131, v132) COMISSÕES SÓ COM O QUE SOBRA DO MÊS — uma regra que cada oficina liga ou não (vem desligada):
//   sobra          = o que a oficina fez no mês antes de pagar ao pessoal − o resto da folha − a reserva da oficina
//   se a sobra chega para as comissões todas, pagam-se inteiras. Se não chega, a oficina escolhe:
//     «não se paga nenhuma» (de origem; pedido do dono a 21 Dez 2026: «prefiro o corta tudo»)
//     «paga-se o que houver»: o menor entre a comissão calculada e a sobra (nunca menos de zero)
// O que se corta não passa para o mês seguinte. O salário e o que é pago à parte nunca mexem.
//
// Um dia dado pela oficina sai das horas previstas. Um dia em que a oficina fecha
// não tem horas. Quem entra ou sai a meio do mês recebe o salário na proporção
// das horas do seu período.
// ============================================================

export const n2 = (x: number) => Math.round((x + Number.EPSILON) * 100) / 100
export const diasDoMes = (mes: string): string[] => {
  const [y, m] = mes.split('-').map(Number)
  const n = new Date(Date.UTC(y, m, 0)).getUTCDate()
  return Array.from({ length: n }, (_, i) => `${mes}-${String(i + 1).padStart(2, '0')}`)
}
export const diaDaSemana = (d: string) => new Date(d + 'T00:00:00Z').getUTCDay()      // 0 = domingo

// ── Regras da oficina ───────────────────────────────────────
export type DiaSemana = { in: string; out: string; hours: number } | null
// bonusGate (v131): «comissões só com o que sobra do mês» — ligada ou não, e a reserva que a oficina guarda antes de as pagar.
// mode (v132): o que acontece quando a sobra não chega para as comissões todas — 'all' = não se paga nenhuma (de origem);
// 'upto' = paga-se o que houver.
export type ModoComissoes = 'all' | 'upto'
export type Regras = { week: Record<string, DiaSemana>; deficitTolerance: number; bonusGate: { on: boolean; reserve: number; mode: ModoComissoes } }
const HORA = /^([01]\d|2[0-3]):[0-5]\d$/
const DIA_UTIL: DiaSemana = { in: '08:00', out: '17:00', hours: 8 }
export const REGRAS_BASE: Regras = {
  week: { '0': null, '1': DIA_UTIL, '2': DIA_UTIL, '3': DIA_UTIL, '4': DIA_UTIL, '5': DIA_UTIL, '6': { in: '08:00', out: '12:00', hours: 4 } },
  deficitTolerance: 10,
  bonusGate: { on: false, reserve: 0, mode: 'all' },
}
// O que está guardado pode vir vazio ou incompleto: o que faltar fica como na base.
export function lerRegras(raw: any): Regras {
  const week: Record<string, DiaSemana> = {}
  for (const k of ['0', '1', '2', '3', '4', '5', '6']) {
    const d = raw?.week && Object.prototype.hasOwnProperty.call(raw.week, k) ? raw.week[k] : REGRAS_BASE.week[k]
    week[k] = d && Number(d.hours) > 0 && Number(d.hours) <= 24
      ? { in: HORA.test(d.in) ? d.in : '08:00', out: HORA.test(d.out) ? d.out : '17:00', hours: n2(Number(d.hours)) } : null
  }
  const tol = Number(raw?.deficitTolerance)
  const res = Number(raw?.bonusGate?.reserve)
  return { week, deficitTolerance: raw?.deficitTolerance != null && tol >= 0 && tol <= 100 ? tol : REGRAS_BASE.deficitTolerance,
           bonusGate: { on: raw?.bonusGate?.on === true, reserve: res > 0 && isFinite(res) ? n2(res) : 0, mode: raw?.bonusGate?.mode === 'upto' ? 'upto' : 'all' } }
}

// ── O que entra na conta ────────────────────────────────────
export type Acerto = { kind: 'bonus' | 'deduction' | 'advance'; label: string; amount: number; from?: string }
export type Pessoa = {
  id: string; name: string; role_title: string | null; department_id: string | null; base_salary: number; attendance_applies: boolean
  commission_department_id: string | null; commission_share: number | null; started_on: string | null; ended_on: string | null
  extras: { id: string; name: string; amount: number; on_payslip: boolean; category_id: string | null }[]
}
// Da conta-corrente (v120): o que a pessoa ainda deve de um adiantamento ou de um empréstimo, e quanto se quer abater neste mês.
export type DaConta = { id: string; kind: 'advance' | 'loan'; label: string; saldo: number; pedido: number }
export type Entradas = { absences: string[]; granted: string[]; deficit_hours: number; items: Acerto[]; override_net: number | null; note: string | null; conta?: DaConta[] }
export const SEM_ENTRADAS: Entradas = { absences: [], granted: [], deficit_hours: 0, items: [], override_net: null, note: null }
export type Contexto = {
  mes: string; regras: Regras; fechados: Set<string>
  // por departamento, das Contas do mês: a percentagem dele, o valor da comissão e a linha «antes dos salários»
  comissoes: Map<string, { nome: string; percent: number; valor: number; base: number }>
  // (v131) com a regra «só com o que sobra do mês» e a sobra curta: quanto se paga da comissão de cada pessoa (ver repartirComissoes)
  comissaoPaga?: Map<string, number>
}
// Horas de trabalho de um dia: as do dia da semana, ou nenhuma se a oficina fecha nesse dia.
export const horasDoDia = (c: Pick<Contexto, 'regras' | 'fechados'>, d: string) => c.fechados.has(d) ? 0 : (c.regras.week[String(diaDaSemana(d))]?.hours || 0)
export const horasDoMes = (c: Pick<Contexto, 'mes' | 'regras' | 'fechados'>) => n2(diasDoMes(c.mes).reduce((a, d) => a + horasDoDia(c, d), 0))

export function calcularPessoa(p: Pessoa, e: Entradas, c: Contexto) {
  const dias = diasDoMes(c.mes)
  const horasDe = (d: string) => horasDoDia(c, d)
  const horasMes = horasDoMes(c)
  // o período em que a pessoa esteve na oficina, dentro do mês
  const janela = dias.filter(d => (!p.started_on || d >= p.started_on) && (!p.ended_on || d <= p.ended_on))
  const horasJanela = n2(janela.reduce((a, d) => a + horasDe(d), 0))
  const proporcional = janela.length < dias.length
  const base = Number(p.base_salary) || 0
  const baseMes = proporcional ? (horasMes > 0 ? n2(base * horasJanela / horasMes) : 0) : base
  const naJanela = new Set(janela)
  const avisos: string[] = []

  const conta = !!p.attendance_applies
  const dados = conta ? [...new Set(e.granted)].filter(d => naJanela.has(d) && horasDe(d) > 0).sort() : []
  const horasDados = n2(dados.reduce((a, d) => a + horasDe(d), 0))
  const horasPrevistas = n2(horasJanela - horasDados)
  const valorHora = horasPrevistas > 0 ? baseMes / horasPrevistas : 0
  const eDado = new Set(dados)
  const faltasDias = conta ? [...new Set(e.absences)].filter(d => naJanela.has(d) && horasDe(d) > 0 && !eDado.has(d)).sort() : []
  const faltasHoras = n2(faltasDias.reduce((a, d) => a + horasDe(d), 0))
  const faltasValor = Math.min(baseMes, n2(faltasHoras * valorHora))
  if (conta) {
    const fora = [...new Set([...e.absences, ...e.granted])].filter(d => !naJanela.has(d) || horasDe(d) === 0)
    if (fora.length) avisos.push(fora.length === 1
      ? 'Um dos dias marcados não conta: a oficina está fechada nesse dia, ou a pessoa não estava cá.'
      : `${fora.length} dos dias marcados não contam: a oficina está fechada nesses dias, ou a pessoa não estava cá.`)
  }
  const deficeHoras = conta ? n2(Math.max(0, Number(e.deficit_hours) || 0)) : 0
  const deficeLimite = n2(horasPrevistas * c.regras.deficitTolerance / 100)
  const deficeAplica = deficeHoras > 0 && deficeHoras > deficeLimite
  const deficeValor = deficeAplica ? Math.min(n2(baseMes - faltasValor), n2(deficeHoras * valorHora)) : 0
  const ganhoBase = n2(Math.max(0, baseMes - faltasValor - deficeValor))

  // valor = o que se paga. calculada = o que a percentagem dava, e só vem quando a regra «só com o que sobra do mês»
  // cortou alguma coisa: com a regra desligada (ou com sobra que chegue) a linha fica exactamente como sempre foi.
  let comissao: null | { departmentId: string; departmentName: string; percent: number; share: number; base: number; valor: number; calculada?: number } = null
  if (p.commission_department_id) {
    const d = c.comissoes.get(p.commission_department_id)
    const share = Number(p.commission_share) || 100
    if (d && d.percent > 0) {
      const calculada = n2(d.valor * share / 100)
      const paga = c.comissaoPaga?.get(p.id)
      const valor = paga == null ? calculada : n2(Math.min(calculada, Math.max(0, paga)))
      comissao = { departmentId: p.commission_department_id, departmentName: d.nome, percent: d.percent, share, base: d.base, valor, ...(valor < calculada ? { calculada } : {}) }
    } else avisos.push('O departamento da comissão não tem percentagem de comissão (Definições → Departamentos).')
  }

  const extrasRecibo = p.extras.filter(x => x.on_payslip).map(x => ({ id: x.id, name: x.name, amount: n2(Number(x.amount)) }))
  const extrasAParte = p.extras.filter(x => !x.on_payslip).map(x => ({ id: x.id, name: x.name, amount: n2(Number(x.amount)), categoryId: x.category_id }))
  const itens = (k: Acerto['kind']) => e.items.filter(i => i.kind === k && Number(i.amount) > 0).map(i => ({ label: i.label, amount: n2(Number(i.amount)), ...(i.from ? { from: i.from } : {}) }))
  const bonus = itens('bonus'), pedidos = itens('deduction'), adiantamentos = itens('advance')
  const soma = (l: { amount: number }[]) => n2(l.reduce((a, x) => a + x.amount, 0))

  const fixo = n2(ganhoBase + soma(extrasRecibo))                 // a parte que é salário
  const variavel = n2((comissao?.valor || 0) + soma(bonus))       // a parte que é comissão e bónus
  const bruto = n2(fixo + variavel)
  // os descontos não passam de um terço do que a pessoa ganhou no mês; o resto fica para o mês seguinte
  const tecto = n2(bruto / 3)
  const descPedido = soma(pedidos)
  const descAplicado = Math.min(descPedido, tecto)
  const porDescontar = n2(descPedido - descAplicado)
  const adiantado = soma(adiantamentos)
  // Conta-corrente: as prestações dos empréstimos cabem no que sobra do terço; os adiantamentos abatem por inteiro,
  // até onde houver salário. O que não couber continua no saldo e volta a aparecer na folha seguinte.
  let restoTerco = n2(tecto - descAplicado)
  let resta = n2(Math.max(0, bruto - descAplicado - adiantado))
  const cc = (e.conta || []).filter(x => x.saldo > 0).map(x => ({ ...x, pedido: n2(Math.max(0, Math.min(Number(x.pedido) || 0, x.saldo))), aplicado: 0 }))
  for (const x of cc.filter(x => x.kind === 'loan')) { x.aplicado = n2(Math.max(0, Math.min(x.pedido, restoTerco, resta))); restoTerco = n2(restoTerco - x.aplicado); resta = n2(resta - x.aplicado) }
  for (const x of cc.filter(x => x.kind === 'advance')) { x.aplicado = n2(Math.max(0, Math.min(x.pedido, resta))); resta = n2(resta - x.aplicado) }
  const contaAbatido = soma(cc.map(x => ({ amount: x.aplicado })))
  const liquido = n2(Math.max(0, bruto - descAplicado - adiantado - contaAbatido))
  if (adiantado > n2(bruto - descAplicado) + 0.004) avisos.push('Os adiantamentos passam do que há a pagar este mês. O que sobra não segue sozinho para o mês seguinte: junta-o lá como adiantamento.')
  const overrideNet = e.override_net == null ? null : n2(Number(e.override_net))
  const aPagar = overrideNet ?? liquido
  const aParte = soma(extrasAParte)
  if (!base && !comissao && !p.extras.length) avisos.push('Esta pessoa ainda não tem salário escrito.')
  // Como vai para as contas: o que se paga conta primeiro como salário; o que passar disso é comissão e bónus.
  const salario = Math.min(aPagar, fixo)
  const partes = { salario: n2(salario), bonus: n2(aPagar - salario),
                   bonusNome: (comissao?.valor || 0) > 0 ? (bonus.length ? 'Comissão e bónus' : 'Comissão') : 'Bónus' }

  return {
    staffId: p.id, name: p.name, roleTitle: p.role_title, departmentId: p.department_id, attendanceApplies: conta,
    base, baseMes, proporcional, periodo: proporcional ? { de: janela[0] || null, ate: janela[janela.length - 1] || null } : null,
    horasMes, horasPrevistas, valorHora: n2(valorHora),
    faltas: { dias: faltasDias, horas: faltasHoras, valor: faltasValor },
    dados: { dias: dados, horas: horasDados },
    defice: { horas: deficeHoras, limite: deficeLimite, tolerancia: c.regras.deficitTolerance, aplica: deficeAplica, valor: deficeValor },
    ganhoBase, comissao, extrasRecibo, bonus,
    bruto,
    descontos: { pedidos, total: descPedido, tecto, aplicado: descAplicado, porDescontar },
    adiantamentos, adiantado,
    conta: cc.map(x => ({ id: x.id, kind: x.kind, label: x.label, saldo: x.saldo, pedido: x.pedido, aplicado: x.aplicado, fica: n2(x.saldo - x.aplicado) })), contaAbatido,
    liquido, overrideNet, aPagar, partes, extrasAParte, aParte, total: n2(aPagar + aParte),
    note: e.note, avisos,
  }
}
export type LinhaFolha = ReturnType<typeof calcularPessoa>

// ── (v131, v132) COMISSÕES SÓ COM O QUE SOBRA DO MÊS ────────
// Recebe a folha calculada SEM corte (a primeira passagem: aí a comissão de cada pessoa é a calculada) e diz quanto se
// paga da comissão de cada uma.
//   antes   = o que a oficina fez no mês antes de pagar ao pessoal (a linha «antes dos salários» das Contas do mês)
//   resto   = o que a folha custa sem as comissões: salários, fixos, bónus escritos à mão e o que é pago à parte,
//             antes de descontos e adiantamentos (um adiantamento é dinheiro que já saiu, mas o custo é do mês)
//   sobra   = antes − resto − reserva
// Se a sobra chega para as comissões todas, pagam-se inteiras. Se não chega:
//   modo 'all'  («não se paga nenhuma»): ninguém recebe comissão nesse mês;
//   modo 'upto' («paga-se o que houver»): paga-se a sobra (nunca menos de zero), e cada pessoa recebe a mesma parte da
//               sua, ao cêntimo (os cêntimos do arredondamento vão para quem ficou mais longe do seu valor).
// Quem tem o valor escrito à mão pelo dono fica fora da regra: recebe o que o dono escreveu, e isso conta no resto da folha.
export function repartirComissoes(people: LinhaFolha[], antes: number, reserva: number, modo: ModoComissoes = 'all') {
  const naRegra = people.filter(p => p.overrideNet == null && (p.comissao?.valor || 0) > 0)
  const cent = (v: number) => Math.round(v * 100)
  const totalC = naRegra.reduce((a, p) => a + cent(p.comissao!.valor), 0)
  const comissoes = totalC / 100
  const resto = n2(people.reduce((a, p) => a + (p.overrideNet != null ? p.aPagar : p.bruto - (p.comissao?.valor || 0)) + p.aParte, 0))
  const sobra = n2(antes - resto - Math.max(0, reserva))
  const alvo = cent(sobra) >= totalC ? totalC : modo === 'upto' ? Math.max(0, cent(sobra)) : 0
  const partes = naRegra.map(p => {
    const c = cent(p.comissao!.valor), exacto = totalC > 0 ? c * alvo / totalC : 0, base = Math.min(c, Math.floor(exacto + 1e-9))
    return { id: p.staffId, c, base, fracao: exacto - base }
  })
  let falta = alvo - partes.reduce((a, x) => a + x.base, 0)
  for (const x of [...partes].sort((a, b) => b.fracao - a.fracao)) { if (falta <= 0) break; if (x.base < x.c) { x.base++; falta-- } }
  const paga = partes.reduce((a, x) => a + x.base, 0) / 100
  return { comissoes: n2(comissoes), resto, sobra, paga: n2(paga), cortado: n2(comissoes - paga), porPessoa: new Map(partes.map(x => [x.id, x.base / 100])) }
}
