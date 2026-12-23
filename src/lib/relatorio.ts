// ============================================================
// O RELATÓRIO DO MÊS (v130) — o resumo das Contas do mês, para ter em papel
//
// Pedido do dono (18 Dez 2026): «Na parte das contas e isso, quero também depois poder exportar um
// relatório organizado, seja em PDF ou Excel, para o resumo do mês para eu ter uma hard copy dela.»
//
// Os dois formatos, cada um para o seu uso:
//   PDF    a cópia em papel: imprime igual em qualquer aparelho e arquiva-se. É feito aqui, no servidor.
//   Excel  para trabalhar os números ou mandar ao contabilista. O servidor manda as folhas já arrumadas
//          (tabelas genéricas) e o browser escreve o ficheiro.
//
// REGRAS
//   • Tudo sai de `contasDoMes` — a mesma conta que alimenta o ecrã. Aqui só se arruma e se dá nome às
//     coisas: não se faz conta nenhuma que o ecrã não faça, para o papel bater sempre com o ecrã.
//   • O relatório diz o dia e a hora em que foi tirado, e avisa se o mês ainda corre ou tem lançamentos
//     por confirmar: uma folha impressa não pode passar por definitiva sem o ser.
//   • É uma conta de gestão, pelo dinheiro que entrou e saiu. Não é um documento fiscal — está escrito
//     no rodapé de cada página.
//   • Só o dono o tira (é a rota que o garante). Não leva os dados de pagamento de ninguém
//     (contas bancárias, números de telefone): só nomes, datas e valores, como o ecrã das contas.
//   • O servidor não guarda cópias: o ficheiro é de quem o tirou.
// ============================================================
import PDFDocument from 'pdfkit'

const MESES = ['Janeiro', 'Fevereiro', 'Março', 'Abril', 'Maio', 'Junho', 'Julho', 'Agosto', 'Setembro', 'Outubro', 'Novembro', 'Dezembro']
const MEIO: Record<string, string> = { bank: 'Banco', cash: 'Caixa (dinheiro)', mpesa: 'M-Pesa', emola: 'e-Mola', card: 'Cartão' }
// «Dezembro de 2026», como a aplicação escreve o mês no ecrã
export const mesPorExtenso = (ym: string) => { const m = MESES[Number(String(ym).slice(5, 7)) - 1]; return m ? `${m} de ${String(ym).slice(0, 4)}` : String(ym) }
const n2 = (x: any) => { const v = Math.round((Number(x) || 0) * 100) / 100; return Math.abs(v) < 0.005 ? 0 : v }
const diaPt = (d: any) => (d ? `${String(d).slice(8, 10)}/${String(d).slice(5, 7)}/${String(d).slice(0, 4)}` : '')
const diaCurto = (d: any) => (d ? `${String(d).slice(8, 10)}/${String(d).slice(5, 7)}` : '')
// 12.500,00 — como a aplicação escreve os valores
export const mt = (v: any): string => {
  const x = n2(v), [i, d] = Math.abs(x).toFixed(2).split('.')
  return (x < 0 ? '-' : '') + i.replace(/\B(?=(\d{3})+(?!\d))/g, '.') + ',' + d
}
const mtOuNada = (v: any) => (n2(v) === 0 ? '' : mt(v))
const pctPt = (p: any) => (p == null ? '' : String(Math.round(Number(p) * 10) / 10).replace('.', ',') + '%')
const plural = (n: number, um: string, varios: string) => (n === 1 ? `1 ${um}` : `${n} ${varios}`)

// Uma tabela genérica: é assim que as folhas do Excel viajam até ao browser.
// tipo: 'texto' | 'valor' (meticais, 2 casas) | 'data' (AAAA-MM-DD) | 'int' | 'pct' (em pontos: 12.5 = 12,5%)
export type Coluna = { t: string; tipo: 'texto' | 'valor' | 'data' | 'int' | 'pct'; x: number }
export type Folha = { nome: string; titulo: string; cols: Coluna[]; rows: any[][]; total?: any[] | null; notas?: string[] }
// Uma tabela do PDF: as células já vêm escritas.
type ColPdf = { t: string; w: number; a?: 'r' }
type TabelaPdf = { titulo: string; sub?: string; cols: ColPdf[]; rows: string[][]; total?: string[] | null; notas?: string[]; vazio?: string; fonte?: number }
type LinhaConta = { label: string; nota?: string; value: number; pct: number | null; kind: 'linha' | 'total' | 'final' }

export type Relatorio = {
  meta: { month: string; monthName: string; workshop: { name: string; nuit: string | null; address: string | null; phone: string | null; email: string | null }
          at: string; by: string; hoje: string; running: boolean; vatRate: number; fileBase: string; aviso: string }
  notes: string[]
  folhas: Folha[]
  pdf: {
    conta: LinhaConta[]; frases: string[]
    dinheiro: { rows: [string, string, string][]; total: [string, string, string]; nota: string | null }
    iva: [string, string][] | null
    ticket: { valor: string; linhas: string[] }
    fixos: [string, string][]; fixosFrase: string | null
    pendentes: { titulo: string; linhas: [string, string][] }
    resumo: TabelaPdf[]                // por departamento e últimos 6 meses: vão sempre
    listas: TabelaPdf[]                // lançamentos, custos fixos, por receber e por pagar: só se pedidas
  }
}

const AVISO = 'Conta de gestão, pelo dinheiro que entrou e saiu no mês. Não é um documento fiscal nem substitui a contabilidade.'

// `c` é o que `contasDoMes` devolve. `x`: a oficina, quem tira o relatório e o relógio de quem o tira
// (o servidor não sabe o fuso da oficina: o dia e a hora vêm do aparelho de quem pede; `offMin` são os minutos
// que esse relógio vai à frente do UTC, para um carro entregue à noite não aparecer com o dia de ontem).
export function relatorioDoMes(c: any, x: { workshop: Relatorio['meta']['workshop']; by: string; at: string; hoje: string; offMin?: number }): Relatorio {
  const diaLocal = (d: any) => { const t = new Date(d).getTime(); return isNaN(t) ? '' : diaPt(new Date(t + (x.offMin || 0) * 60000).toISOString()) }
  const R = c.results, I = c.iva, F = c.fixos, S = c.saude
  const month: string = c.month, nome = mesPorExtenso(month)
  const temIva = Number(c.vatRate) > 0
  const running = month >= x.hoje.slice(0, 7)
  const pctDe = (v: number) => (R.receita > 0 ? Math.round(v / R.receita * 1000) / 10 : null)
  const semIvaTxt = temIva ? ', sem IVA' : ''

  // ── o que quem lê tem de saber antes dos números ──
  const notes: string[] = []
  if (running) notes.push(`${nome} ainda está a correr: estes são os números de ${diaPt(x.hoje)} e mudam até ao fim do mês.`)
  if (c.porConfirmar > 0) notes.push(`${plural(c.porConfirmar, 'lançamento deste mês está', 'lançamentos deste mês estão')} por confirmar (por conferir com a factura ou com o extracto).`)
  if (c.equipa?.n > 0) notes.push(`${plural(c.equipa.n, 'lançamento da equipa', 'lançamentos da equipa')} (${mt(c.equipa.valor)} MT) ainda ${c.equipa.n === 1 ? 'não conta: está' : 'não contam: estão'} à espera de confirmação do dono.`)

  // ── a conta do mês, com as linhas e as palavras do ecrã ──
  const conta: LinhaConta[] = [
    { label: 'É nosso este mês', nota: `o que a oficina recebeu${semIvaTxt}`, value: n2(R.receita), pct: R.receita > 0 ? 100 : null, kind: 'linha' },
    { label: 'Custos dos carros', nota: 'peças e serviços lançados para carros', value: n2(-R.custosCarros), pct: pctDe(R.custosCarros), kind: 'linha' },
    { label: 'Lucro dos trabalhos', value: n2(R.lucro), pct: pctDe(R.lucro), kind: 'total' },
    ...(R.pessoal > 0 ? [
      { label: 'Despesas da oficina, sem salários', nota: 'renda, consumíveis, combustível…', value: n2(-(R.despesasOficina - R.pessoal)), pct: pctDe(R.despesasOficina - R.pessoal), kind: 'linha' },
      { label: 'Antes dos salários', value: n2(R.antesSalarios), pct: R.antesSalarios >= 0 ? pctDe(R.antesSalarios) : null, kind: 'total' },
      { label: 'Salários e bónus', nota: 'o que se pagou ao pessoal neste mês', value: n2(-R.pessoal), pct: pctDe(R.pessoal), kind: 'linha' },
    ] as LinhaConta[] : [
      { label: 'Despesas da oficina', nota: 'salários, renda, consumíveis, combustível…', value: n2(-R.despesasOficina), pct: pctDe(R.despesasOficina), kind: 'linha' },
    ] as LinhaConta[]),
    { label: R.lucroLiquido < 0 ? 'Prejuízo do mês' : 'Lucro líquido', value: n2(R.lucroLiquido), pct: R.lucroLiquido >= 0 ? pctDe(R.lucroLiquido) : null, kind: 'final' },
  ]
  const nCarros = R.carrosEntregues > 0 ? `${plural(R.carrosEntregues, 'carro entregue', 'carros entregues')} e outras vendas` : 'nenhum carro entregue, só outras vendas'
  const frases: string[] = [
    `Entraram ${mt(R.entrou)} MT e saíram ${mt(R.saiu)} MT.` + (temIva && I?.cobrado > 0 ? ` Do que entrou, ${mt(I.cobrado)} MT são IVA, que é do Estado.` : ''),
    `Trabalho entregue no mês${semIvaTxt}: ${mt(R.facturacaoSemIva ?? R.facturacao)} MT (${nCarros}; já pago ou ainda por receber).`,
    ...(R.pagoRepartir > 0 ? [`Pagaram-se ${mt(R.pagoRepartir)} MT de contas que se repartem por vários meses: aqui só pesa a parte deste mês.`] : []),
    ...(R.amortizado > 0 ? [`As despesas incluem ${mt(R.amortizado)} MT de contas repartidas pelos meses.`] : []),
    ...(R.internos > 0 ? [`Movimentos internos (${mt(R.internos)} MT) não contam no resultado.`] : []),
    `Conta o que foi pago ou recebido neste mês${semIvaTxt}. O que está pendente fica de fora até ser saldado.`,
  ]

  // ── por onde passou o dinheiro ──
  const meios = (c.meios || []).slice().sort((a: any, b: any) => (b.entrou + b.saiu) - (a.entrou + a.saiu))
  const mEntrou = n2(meios.reduce((a: number, m: any) => a + m.entrou, 0)), mSaiu = n2(meios.reduce((a: number, m: any) => a + m.saiu, 0))
  const notaMeios = R.internos > 0 ? 'Inclui os movimentos internos, que mexem no dinheiro mas não no resultado.' : null

  // ── ticket médio ──
  const ant = (c.trend || []).length >= 2 ? c.trend[c.trend.length - 2] : null
  const tkLinhas: string[] = []
  if (R.ticketMedio != null) {
    tkLinhas.push(`${mt(R.facturadoCarrosSemIva)} MT de trabalho em ${plural(R.carrosFacturados, 'carro entregue', 'carros entregues')} neste mês.`)      // («sem IVA» já vem escrito na linha de cima)
    if (R.carrosSemValor > 0) tkLinhas.push(`${plural(R.carrosSemValor, 'carro saiu sem valor', 'carros saíram sem valor')} (uma garantia, por exemplo) e não ${R.carrosSemValor === 1 ? 'entra' : 'entram'} na média.`)
    if (ant?.ticket != null) tkLinhas.push(`Em ${mesPorExtenso(ant.month).toLowerCase()}: ${mt(ant.ticket)} MT, em ${plural(ant.carros, 'carro', 'carros')}.`)
  } else {
    tkLinhas.push(R.carrosSemValor > 0 ? `Neste mês só saíram carros sem valor (${R.carrosSemValor}): não há ticket médio.` : 'Neste mês ainda não saiu nenhum carro com valor.')
    if (ant?.ticket != null) tkLinhas.push(`Em ${mesPorExtenso(ant.month).toLowerCase()}: ${mt(ant.ticket)} MT, em ${plural(ant.carros, 'carro', 'carros')}.`)
  }

  // ── custos fixos e o que é preciso receber para os pagar ──
  const fixosLinhas: [string, string][] = [['Custos fixos do mês', mt(S.fixosMes)], ['Já contam neste mês', mt(F.contados)], ['Faltam lançar ou pagar', mt(F.porContar)]]
  const fixosFrase = S.fixosMes > 0
    ? (S.pontoEquilibrio
        ? `Com a margem ${S.base === 'media' ? 'dos últimos meses' : 'deste mês'} (${pctPt(S.margem)}), a oficina precisa de receber ${mt(S.pontoEquilibrio)} MT para pagar os custos fixos. Já ${S.cobre >= 100 ? 'os cobriu' : `entrou ${S.cobre}% disso`}.`
        : 'Ainda não há recebimentos suficientes para calcular quanto é preciso receber para os pagar.')
      + (F.porContar > 0 ? ` Com o que falta lançar ou pagar, o mês fica em ${mt(S.previsto)} MT.` : '')
    : null

  // ── por receber e por pagar, no dia em que o relatório é tirado ──
  const aRec = c.aReceber, aPag = c.aPagar
  const atraso = (aPag.entries || []).filter((r: any) => !!r.due_date && String(r.due_date).slice(0, 10) < x.hoje).length
  const quemDeve = [aRec.carros.length ? plural(aRec.carros.length, 'carro', 'carros') : null, aRec.outros.length ? plural(aRec.outros.length, 'venda', 'vendas') : null].filter(Boolean).join(' e ')
  const pendLinhas: [string, string][] = [
    [`Por receber${quemDeve ? ` (${quemDeve})` : ''}`, mt(aRec.total)],
    [`Por pagar${aPag.entries.length ? ` (${plural(aPag.entries.length, 'conta', 'contas')}${atraso ? `; ${atraso} em atraso` : ''})` : ''}`, mt(aPag.total)],
  ]

  // ── departamentos ──
  const deptos: any[] = c.departamentos || []
  const geral = c.geral || { receita: 0, custos: 0, pessoal: 0, lucro: 0 }
  const split = !!c.overheads?.split
  const linhasDept = deptos.map((d: any) => {
    const pes = d.pessoal || { total: 0 }, entra = (d.recebe || []).reduce((a: number, r: any) => a + r.valor, 0), sai = d.passa?.valor || 0
    return { nome: d.name + (d.desligado ? ' (desligado)' : ''), recebido: n2(d.receita), custos: n2(d.custos), gerais: n2(d.gerais || 0), entre: n2(entra - sai),
             antes: n2(d.antes ?? d.lucro), pessoal: n2(pes.total || 0), resultado: n2(d.resultado ?? d.lucro) }
  })
  if (!split && (geral.receita !== 0 || geral.custos !== 0))
    linhasDept.push({ nome: 'Toda a oficina (sem repartir)', recebido: n2(geral.receita), custos: n2(geral.custos - (geral.pessoal || 0)), gerais: 0, entre: 0,
                      antes: n2(geral.receita - (geral.custos - (geral.pessoal || 0))), pessoal: n2(geral.pessoal || 0), resultado: n2(geral.lucro) })
  const notasDept: string[] = [
    split ? `As despesas de toda a oficina estão repartidas ${c.overheads.mode === 'custom' ? 'assim: ' + c.overheads.shares.map((q: any) => `${q.name} ${pctPt(q.percent)}`).join(', ') : 'por igual pelos departamentos'}.`
          : 'As despesas de toda a oficina ficam à parte, sem repartir.',
    ...deptos.flatMap((d: any) => [
      ...(d.passa?.valor > 0 ? [`${d.name} passa ${pctPt(d.passa.percent)} ${d.passa.base === 'revenue' ? 'da receita' : 'do lucro'} a ${d.passa.toName}: ${mt(d.passa.valor)} MT.`] : []),
      // (v131) com a regra «comissões só com o que sobra do mês», a que aqui vem é a calculada: a que se paga (inteira, parte ou nenhuma) está na folha
      ...(d.comissao ? [`Comissão de ${pctPt(d.comissao.percent)} · ${d.name}: ${mt(d.comissao.valor)} MT${(d.antes ?? d.lucro) > 0 ? ` (sobre ${mt(d.antes ?? d.lucro)} MT, antes dos salários)` : ' (sem lucro antes dos salários neste mês)'}.${c.comissaoSoComSobra && d.comissao.valor > 0 ? ' É a comissão calculada: o que se paga depende do que sobra do mês (a conta está na folha de salários).' : ''}`] : []),
    ]),
    `«Antes dos salários» tem todos os custos menos os salários e os bónus. Valores pelo dinheiro que entrou e saiu no mês${semIvaTxt}.`,
  ]
  const temDept = deptos.length > 1

  // ── os lançamentos do mês, um a um ──
  const catDe = (r: any) => [r.category_name, ...(Array.isArray(r.extra_categories) ? r.extra_categories : [])].filter(Boolean).join(' + ')
  const carroDe = (r: any) => [r.plate, [r.make, r.model].filter(Boolean).join(' ')].filter(Boolean).join(' · ')
  const origem = (r: any) => (r.source === 'os' ? 'pagamento do carro' : r.source === 'payroll' ? 'da folha de salários' : r.source === 'advance' ? 'adiantamento ao pessoal' : '')
  const contaTxt = (r: any) => (r.pending_review ? 'Não: da equipa, por confirmar' : r.counts_in_result === false ? 'Não: movimento interno' : 'Sim')
  const entries: any[] = c.entries || []
  const contam = entries.filter(r => !r.pending_review && r.counts_in_result !== false)
  const internos = entries.filter(r => !r.pending_review && r.counts_in_result === false)
  const daEquipa = entries.filter(r => r.pending_review)
  const somaDe = (l: any[], k: string) => n2(l.reduce((a, r) => a + (Number(r[k]) || 0), 0))
  const notasLanc = [
    `Contam nas contas do mês: entrou ${mt(somaDe(contam, 'revenue'))} MT e saiu ${mt(somaDe(contam, 'cost'))} MT (${plural(contam.length, 'lançamento', 'lançamentos')}).`,
    ...(internos.length ? [`Movimentos internos, que não contam no resultado: ${mt(somaDe(internos, 'revenue') + somaDe(internos, 'cost'))} MT (${internos.length}).`] : []),
    ...(daEquipa.length ? [`Da equipa, ainda fora das contas: ${mt(somaDe(daEquipa, 'revenue') + somaDe(daEquipa, 'cost'))} MT (${daEquipa.length}).`] : []),
    ...(temIva ? ['«IVA incluído» é o IVA que está dentro do valor; no resultado o lançamento conta sem ele.'] : []),
  ]

  // ── custos fixos, um a um ──
  const estadoFixo = (f: any) => (!f.lancado ? 'Falta lançar' : f.lancado.porConfirmar ? 'Lançado pela equipa, por confirmar' : f.lancado.porPagar ? 'Lançado, por pagar' : 'Pago')
  const fixosRows: any[][] = (F.modelos || []).map((f: any) => [f.name, f.categoryName || '', f.department || 'Toda a oficina', n2(f.esperado), estadoFixo(f), f.lancado ? n2(f.lancado.valor) : null])
  const P = F.pessoal || {}
  if (P.contado > 0) fixosRows.push(['Salários e bónus pagos neste mês', 'Pessoal', '', n2(P.contado), 'Pago', n2(P.contado)])
  if (P.porPagar > 0) fixosRows.push(['Folha fechada, por pagar', 'Pessoal', '', n2(P.porPagar), 'Lançado, por pagar', n2(P.porPagar)])
  if (P.previsto?.total > 0) fixosRows.push([`Folha de ${mesPorExtenso(P.previsto.mes).toLowerCase()}, como está hoje`, 'Pessoal', '', n2(P.previsto.total), 'Previsão (folha em rascunho)', null])
  const notasFixos = [`Custos fixos do mês: ${mt(S.fixosMes)} MT. Já contam ${mt(F.contados)} MT; faltam lançar ou pagar ${mt(F.porContar)} MT.`,
                      'O total inclui também o que foi lançado em categorias de custo fixo e a parte deste mês das contas repartidas.']
  const repart: any[] = F.repartidos || []

  // ── pendentes, um a um ──
  const recRows: any[][] = [
    ...aRec.carros.map((v: any) => ['Carro', [v.plate, [v.brand, v.model].filter(Boolean).join(' ')].filter(Boolean).join(' · '), v.customer || '',
                                    v.deliveredAt ? `Entregue a ${diaLocal(v.deliveredAt)}` : 'Pronto, por levantar', n2(v.total), n2(v.recebido + (v.lancado || 0)), n2(v.falta)]),
    ...aRec.outros.map((r: any) => ['Lançado como «por receber»', [r.description || catDe(r), r.plate].filter(Boolean).join(' · '), r.counterparty || '',
                                    `Lançado a ${diaPt(r.entry_date)}${r.due_date ? `; até ${diaPt(r.due_date)}` : ''}`, n2(r.revenue), 0, n2(r.revenue)]),
  ]
  const semReg: any[] = aRec.semRegisto || []
  const pagRows: any[][] = (aPag.entries || []).slice()
    .sort((a: any, b: any) => String(a.counterparty || '~').localeCompare(String(b.counterparty || '~'), 'pt') || String(a.due_date || '9').localeCompare(String(b.due_date || '9')))
    .map((r: any) => [(r.counterparty || '').trim() || 'Sem fornecedor indicado', r.description || catDe(r), catDe(r), String(r.entry_date).slice(0, 10), r.due_date ? String(r.due_date).slice(0, 10) : null,
                      r.due_date && String(r.due_date).slice(0, 10) < x.hoje ? 'Sim' : '', n2(r.cost)])

  // ═══ AS FOLHAS DO EXCEL ═══
  const sec = (t: string) => [t, null, null, null]
  const resumoRows: any[][] = [
    sec(`A CONTA DO MÊS${temIva ? ' (valores sem IVA)' : ''}`),
    ...conta.map(l => [l.label, l.value, l.pct, l.nota || (l.kind === 'final' ? 'o que fica depois de tudo pago' : '')]),
    [], sec('DINHEIRO QUE ENTROU E SAIU'),
    ['Entrou (conta no resultado)', n2(R.entrou), null, temIva ? 'com o IVA que vinha dentro' : ''],
    ['Saiu (conta no resultado)', n2(R.saiu), null, ''],
    ...meios.flatMap((m: any) => [[`${MEIO[m.method] || 'Sem meio indicado'}: entrou`, n2(m.entrou), null, m.porConfirmar ? `${m.porConfirmar} por confirmar` : ''], [`${MEIO[m.method] || 'Sem meio indicado'}: saiu`, n2(m.saiu), null, '']]),
    ...(notaMeios ? [['', null, null, notaMeios]] : []),
    [], sec('TRABALHO ENTREGUE E TICKET MÉDIO'),
    [`Trabalho entregue no mês${semIvaTxt}`, n2(R.facturacaoSemIva ?? R.facturacao), null, nCarros],
    ['Trabalho dos carros entregues com valor', n2(R.facturadoCarrosSemIva), null, `${plural(R.carrosFacturados, 'carro', 'carros')}${R.carrosSemValor > 0 ? `; ${R.carrosSemValor} sem valor de fora` : ''}`],
    ['Ticket médio', R.ticketMedio, null, 'o trabalho dos carros entregues a dividir pelos carros entregues com valor'],
    ...(temIva ? [[], sec('IVA DO MÊS'),
      ['IVA cobrado aos clientes', n2(I.cobrado), null, 'dentro do que entrou'],
      ['IVA das compras', n2(-I.suportado) || 0, null, 'dentro do que se pagou; recupera-se'],      // com o sinal do PDF e do ecrã (abate ao cobrado)
      [I.saldo < 0 ? 'A recuperar do Estado' : 'A entregar ao Estado', n2(Math.abs(I.saldo)), null, `${plural(I.lancamentos, 'lançamento', 'lançamentos')} com «IVA incluído»`],
      ...(I.entregue !== 0 ? [['Entregue ao Estado neste mês', n2(I.entregue), null, 'pagamentos de IVA lançados']] : [])] : []),
    [], sec('CUSTOS FIXOS'),
    ['Custos fixos do mês', n2(S.fixosMes), null, ''], ['Já contam neste mês', n2(F.contados), null, ''], ['Faltam lançar ou pagar', n2(F.porContar), null, ''],
    ...(S.pontoEquilibrio ? [['Para os pagar é preciso receber', n2(S.pontoEquilibrio), null, `com a margem ${S.base === 'media' ? 'dos últimos meses' : 'deste mês'} (${pctPt(S.margem)}); já entrou ${S.cobre}%`]] : []),
    [], sec(`POR RECEBER E POR PAGAR EM ${diaPt(x.hoje)}`),
    ['Por receber', n2(aRec.total), null, quemDeve], ['Por pagar', n2(aPag.total), null, aPag.entries.length ? `${plural(aPag.entries.length, 'conta', 'contas')}${atraso ? `; ${atraso} em atraso` : ''}` : ''],
  ]
  const folhas: Folha[] = [
    { nome: 'Resumo', titulo: `Resumo do mês — ${nome}`, cols: [{ t: 'Rubrica', tipo: 'texto', x: 44 }, { t: 'Valor (MT)', tipo: 'valor', x: 16 }, { t: '% do recebido', tipo: 'pct', x: 14 }, { t: 'Nota', tipo: 'texto', x: 70 }],
      rows: resumoRows, notas: [...notes, ...frases] },
    { nome: 'Lançamentos', titulo: `Lançamentos de ${nome.toLowerCase()} (${entries.length})`,
      cols: [{ t: 'Data', tipo: 'data', x: 11 }, { t: 'Categoria', tipo: 'texto', x: 30 }, { t: 'Descrição', tipo: 'texto', x: 40 }, { t: 'Carro', tipo: 'texto', x: 22 }, { t: 'Quem', tipo: 'texto', x: 24 },
             { t: 'Meio', tipo: 'texto', x: 16 }, { t: 'Entrou (MT)', tipo: 'valor', x: 14 }, { t: 'Saiu (MT)', tipo: 'valor', x: 14 }, { t: 'IVA incluído (MT)', tipo: 'valor', x: 16 },
             { t: 'Conta no resultado', tipo: 'texto', x: 28 }, { t: 'Confirmado', tipo: 'texto', x: 11 }, { t: 'Com factura', tipo: 'texto', x: 11 }, { t: 'Departamento', tipo: 'texto', x: 20 },
             { t: 'Repartido por (meses)', tipo: 'int', x: 12 }, { t: 'Origem', tipo: 'texto', x: 22 }, { t: 'Lançado por', tipo: 'texto', x: 20 }],
      rows: entries.map(r => [String(r.acct_date).slice(0, 10), catDe(r), r.description || '', carroDe(r), r.counterparty || '', r.payment_method ? (MEIO[r.payment_method] || r.payment_method) : '',
                              r.revenue > 0 ? n2(r.revenue) : null, r.cost > 0 ? n2(r.cost) : null, r.vat > 0 ? n2(r.vat) : null, contaTxt(r), r.validated ? 'Sim' : 'Não', r.has_receipt ? 'Sim' : 'Não',
                              r.is_transversal || !r.department ? 'Toda a oficina' : r.department, r.spread_months || null, origem(r), r.created_by_name || '']),
      total: ['', '', 'Total dos lançamentos listados', '', '', '', somaDe(entries, 'revenue'), somaDe(entries, 'cost'), somaDe(entries, 'vat'), '', '', '', '', null, '', ''],
      notas: notasLanc },
    ...(temDept ? [{ nome: 'Departamentos', titulo: `Por departamento — ${nome}`,
      cols: [{ t: 'Departamento', tipo: 'texto', x: 30 }, { t: 'Recebido', tipo: 'valor', x: 15 }, { t: 'Custos do departamento', tipo: 'valor', x: 15 }, { t: 'Parte das despesas de toda a oficina', tipo: 'valor', x: 17 },
             { t: 'Recebe de (+) ou passa a (−) outro', tipo: 'valor', x: 17 }, { t: 'Antes dos salários', tipo: 'valor', x: 15 }, { t: 'Salários e bónus', tipo: 'valor', x: 15 }, { t: 'Resultado', tipo: 'valor', x: 15 }] as Coluna[],
      rows: linhasDept.map(l => [l.nome, l.recebido, l.custos, l.gerais, l.entre, l.antes, l.pessoal, l.resultado]),
      total: [(R.lucroLiquido < 0 ? 'Prejuízo do mês (a soma)' : 'Lucro líquido (a soma)'), null, null, null, null, null, null, n2(R.lucroLiquido)], notas: notasDept }] : []),
    { nome: 'Últimos 6 meses', titulo: `Os seis meses até ${nome.toLowerCase()}`,
      cols: [{ t: 'Mês', tipo: 'texto', x: 18 }, { t: 'Recebido', tipo: 'valor', x: 15 }, { t: 'Custos fixos', tipo: 'valor', x: 15 }, { t: 'Custos variáveis', tipo: 'valor', x: 15 }, { t: 'Lucro líquido', tipo: 'valor', x: 15 },
             { t: 'Carros entregues com valor', tipo: 'int', x: 14 }, { t: 'Ticket médio', tipo: 'valor', x: 15 }],
      rows: (c.trend || []).map((t: any) => [mesPorExtenso(t.month), t.temDados ? n2(t.receita) : null, t.temDados ? n2(t.fixas) : null, t.temDados ? n2(t.variaveis) : null, t.temDados ? n2(t.lucroLiquido) : null, t.carros || null, t.ticket]),
      notas: [`Valores pelo dinheiro que entrou e saiu em cada mês${semIvaTxt}. O ticket médio é o trabalho dos carros entregues no mês a dividir pelos carros entregues com valor.`] },
    { nome: 'Custos fixos', titulo: `Custos fixos — ${nome}`,
      cols: [{ t: 'Custo fixo', tipo: 'texto', x: 36 }, { t: 'Categoria', tipo: 'texto', x: 28 }, { t: 'Departamento', tipo: 'texto', x: 20 }, { t: `Previsto${semIvaTxt} (MT)`, tipo: 'valor', x: 16 }, { t: 'Estado', tipo: 'texto', x: 30 }, { t: 'Valor lançado (MT)', tipo: 'valor', x: 16 }],
      rows: fixosRows, notas: notasFixos },
    ...(repart.length ? [{ nome: 'Contas repartidas', titulo: `Contas repartidas pelos meses que pesam em ${nome.toLowerCase()}`,
      cols: [{ t: 'Conta', tipo: 'texto', x: 36 }, { t: 'Categoria', tipo: 'texto', x: 28 }, { t: `Total${semIvaTxt} (MT)`, tipo: 'valor', x: 16 }, { t: 'Por quantos meses', tipo: 'int', x: 12 }, { t: 'Parte deste mês (MT)', tipo: 'valor', x: 16 }, { t: 'Paga em', tipo: 'texto', x: 18 }, { t: 'Meses que faltam', tipo: 'int', x: 12 }] as Coluna[],
      rows: repart.map((r: any) => [r.nome, r.categoria || '', n2(r.total), r.meses, n2(r.porMes), mesPorExtenso(r.desde), r.mesesFaltam]),
      total: ['Pesa neste mês', '', null, null, n2(R.amortizado), '', null] }] : []),
    { nome: 'Por receber', titulo: `Por receber em ${diaPt(x.hoje)}`,
      cols: [{ t: 'O quê', tipo: 'texto', x: 26 }, { t: 'Carro ou descrição', tipo: 'texto', x: 36 }, { t: 'Quem deve', tipo: 'texto', x: 26 }, { t: 'Situação', tipo: 'texto', x: 30 }, { t: 'Total (MT)', tipo: 'valor', x: 15 }, { t: 'Já recebido ou lançado (MT)', tipo: 'valor', x: 17 }, { t: 'Falta (MT)', tipo: 'valor', x: 15 }],
      rows: [...recRows, ...semReg.map((v: any) => ['Carro fechado sem registo de entrega (fora do total)', [v.plate, [v.brand, v.model].filter(Boolean).join(' ')].filter(Boolean).join(' · '), v.customer || '', 'Para o dono decidir', n2(v.total), n2(v.recebido + (v.lancado || 0)), n2(v.falta)])],
      total: ['Total por receber', '', '', '', null, null, n2(aRec.total)],
      notas: ['É o que está por receber no dia em que o relatório foi tirado, seja de que mês for.', ...(semReg.length ? ['Os carros fechados sem registo de entrega não entram no total.'] : [])] },
    { nome: 'Por pagar', titulo: `Por pagar em ${diaPt(x.hoje)}`,
      cols: [{ t: 'A quem', tipo: 'texto', x: 28 }, { t: 'Descrição', tipo: 'texto', x: 40 }, { t: 'Categoria', tipo: 'texto', x: 28 }, { t: 'Lançado a', tipo: 'data', x: 11 }, { t: 'Pagar até', tipo: 'data', x: 11 }, { t: 'Em atraso', tipo: 'texto', x: 10 }, { t: 'Valor (MT)', tipo: 'valor', x: 15 }],
      rows: pagRows, total: ['Total por pagar', '', '', null, null, '', n2(aPag.total)], notas: ['É o que a oficina deve no dia em que o relatório foi tirado, seja de que mês for.'] },
  ]

  // ═══ AS TABELAS DO PDF (mais apertadas, para caberem numa folha A4) ═══
  const notasCurtas = (r: any) => [r.vat > 0 ? 'IVA' : null, r.pending_review ? 'equipa' : r.counts_in_result === false ? 'interno' : null, !r.validated ? 'por conf.' : null].filter(Boolean).join(' · ')
  const resumo: TabelaPdf[] = []
  if (temDept) resumo.push({ titulo: 'Por departamento', sub: `valores em MT${semIvaTxt}`, fonte: 7.5,
    cols: [{ t: 'Departamento', w: 119 }, { t: 'Recebido', w: 57, a: 'r' }, { t: 'Custos', w: 55, a: 'r' }, { t: 'Parte das gerais', w: 55, a: 'r' }, { t: 'Entre depart.', w: 53, a: 'r' }, { t: 'Antes dos salários', w: 60, a: 'r' }, { t: 'Salários', w: 55, a: 'r' }, { t: 'Resultado', w: 61, a: 'r' }],
    rows: linhasDept.map(l => [l.nome, mtOuNada(l.recebido), mtOuNada(l.custos), mtOuNada(l.gerais), l.entre ? (l.entre > 0 ? '+' : '') + mt(l.entre) : '', mt(l.antes), mtOuNada(l.pessoal), mt(l.resultado)]),
    total: [(R.lucroLiquido < 0 ? 'Prejuízo do mês (a soma)' : 'Lucro líquido (a soma)'), '', '', '', '', '', '', mt(R.lucroLiquido)], notas: notasDept })
  resumo.push({ titulo: 'Últimos 6 meses', sub: `valores em MT${semIvaTxt}`,
    cols: [{ t: 'Mês', w: 113 }, { t: 'Recebido', w: 72, a: 'r' }, { t: 'Custos fixos', w: 68, a: 'r' }, { t: 'Custos variáveis', w: 72, a: 'r' }, { t: 'Lucro líquido', w: 72, a: 'r' }, { t: 'Carros', w: 46, a: 'r' }, { t: 'Ticket médio', w: 72, a: 'r' }],
    rows: (c.trend || []).map((t: any) => [mesPorExtenso(t.month), t.temDados ? mt(t.receita) : '—', t.temDados ? mt(t.fixas) : '—', t.temDados ? mt(t.variaveis) : '—', t.temDados ? mt(t.lucroLiquido) : '—', t.carros ? String(t.carros) : '—', t.ticket != null ? mt(t.ticket) : '—']),
    notas: ['Carros = carros entregues com valor. Ticket médio = o trabalho desses carros a dividir por eles.'] })

  const listas: TabelaPdf[] = [
    { titulo: `Lançamentos de ${nome.toLowerCase()}`, sub: `${plural(entries.length, 'lançamento', 'lançamentos')}, pela data em que o dinheiro mexeu; valores em MT`, fonte: 7.5, vazio: 'Sem lançamentos neste mês.',
      cols: [{ t: 'Data', w: 32 }, { t: 'Categoria e descrição', w: 187 }, { t: 'Carro / quem', w: 96 }, { t: 'Meio', w: 46 }, { t: 'Entrou', w: 56, a: 'r' }, { t: 'Saiu', w: 56, a: 'r' }, { t: 'Notas', w: 42 }],
      rows: entries.map(r => [diaCurto(r.acct_date), [catDe(r) || '—', r.description].filter(Boolean).join(' — ') + (origem(r) ? ` (${origem(r)})` : ''), [carroDe(r), r.counterparty].filter(Boolean).join(' · '),
                              r.payment_method ? (MEIO[r.payment_method] || '').replace(' (dinheiro)', '') : '', r.revenue > 0 ? mt(r.revenue) : '', r.cost > 0 ? mt(r.cost) : '', notasCurtas(r)]),
      total: entries.length ? ['', 'Total dos lançamentos listados', '', '', mt(somaDe(entries, 'revenue')), mt(somaDe(entries, 'cost')), ''] : null,
      notas: [...notasLanc, 'Notas: «IVA» = o valor inclui IVA · «interno» = movimento interno · «equipa» = lançado pela equipa, à espera do dono · «por conf.» = por confirmar.'] },
    { titulo: 'Custos fixos do mês', sub: 'o que a oficina paga todos os meses; valores em MT', vazio: 'A oficina não tem custos fixos definidos.',
      cols: [{ t: 'Custo fixo', w: 170 }, { t: 'Categoria', w: 120 }, { t: 'Previsto', w: 65, a: 'r' }, { t: 'Estado', w: 95 }, { t: 'Lançado', w: 65, a: 'r' }],
      rows: fixosRows.map(r => [r[0], r[1], mt(r[3]), r[4], r[5] == null ? '' : mt(r[5])]), notas: notasFixos },
    ...(repart.length ? [{ titulo: 'Contas repartidas pelos meses', sub: 'pagas de uma vez, pesam uma parte em cada mês; valores em MT',
      cols: [{ t: 'Conta', w: 190 }, { t: 'Total', w: 70, a: 'r' }, { t: 'Meses', w: 45, a: 'r' }, { t: 'Parte deste mês', w: 80, a: 'r' }, { t: 'Paga em', w: 80 }, { t: 'Faltam', w: 50, a: 'r' }] as ColPdf[],
      rows: repart.map((r: any) => [r.nome, mt(r.total), String(r.meses), mt(r.porMes), mesPorExtenso(r.desde), String(r.mesesFaltam)]),
      total: ['Pesa neste mês', '', '', mt(R.amortizado), '', ''] }] : []),
    { titulo: `Por receber em ${diaPt(x.hoje)}`, sub: 'no dia em que o relatório foi tirado, seja de que mês for; valores em MT', vazio: 'Ninguém deve nada à oficina.',
      cols: [{ t: 'Carro ou descrição', w: 150 }, { t: 'Quem deve', w: 110 }, { t: 'Situação', w: 120 }, { t: 'Total', w: 67, a: 'r' }, { t: 'Falta', w: 68, a: 'r' }],
      rows: recRows.map(r => [r[1] || r[0], r[2], r[3], mt(r[4]), mt(r[6])]), total: recRows.length ? ['Total por receber', '', '', '', mt(aRec.total)] : null,
      notas: semReg.length ? [`${plural(semReg.length, 'carro fechado', 'carros fechados')} sem registo de entrega ${semReg.length === 1 ? 'não entra' : 'não entram'} nesta lista.`] : [] },
    { titulo: `Por pagar em ${diaPt(x.hoje)}`, sub: 'o que a oficina deve no dia em que o relatório foi tirado; valores em MT', vazio: 'A oficina não deve nada.',
      cols: [{ t: 'A quem', w: 130 }, { t: 'Descrição', w: 170 }, { t: 'Lançado a', w: 55 }, { t: 'Pagar até', w: 92 }, { t: 'Valor', w: 68, a: 'r' }],
      rows: pagRows.map(r => [r[0], r[1], diaPt(r[3]), r[4] ? diaPt(r[4]) + (r[5] ? ' (em atraso)' : '') : '', mt(r[6])]), total: pagRows.length ? ['Total por pagar', '', '', '', mt(aPag.total)] : null },
  ]

  return {
    meta: { month, monthName: nome, workshop: x.workshop, at: x.at, by: x.by, hoje: x.hoje, running, vatRate: Number(c.vatRate) || 0, fileBase: `Resumo-do-mes-${month}`, aviso: AVISO },
    notes, folhas,
    pdf: {
      conta, frases,
      dinheiro: { rows: meios.map((m: any) => [MEIO[m.method] || 'Sem meio indicado', mtOuNada(m.entrou) || '—', mtOuNada(m.saiu) || '—'] as [string, string, string]), total: ['Total', mt(mEntrou), mt(mSaiu)], nota: notaMeios },
      iva: temIva ? [['IVA cobrado aos clientes', mt(I.cobrado)], ['IVA das compras', mt(-I.suportado)], [I.saldo < 0 ? 'A recuperar do Estado' : 'A entregar ao Estado', mt(Math.abs(I.saldo))],
                     ...(I.entregue !== 0 ? [['Entregue ao Estado neste mês', mt(I.entregue)] as [string, string]] : [])] : null,
      ticket: { valor: R.ticketMedio != null ? mt(R.ticketMedio) + ' MT' : '—', linhas: tkLinhas },
      fixos: fixosLinhas, fixosFrase,
      pendentes: { titulo: `Por receber e por pagar em ${diaPt(x.hoje)}`, linhas: pendLinhas },
      resumo, listas,
    },
  }
}

// ── O PDF ────────────────────────────────────────────────────
// A fonte de origem do PDF (Helvetica) só desenha o alfabeto da Europa ocidental: troca-se o que ela não tem.
function txt(t: any): string {
  return String(t ?? '').replace(/\r\n?/g, '\n').replace(/[\u2212\u2010\u2011]/g, '-').replace(/\u2192/g, '->').replace(/[\u00A0\u2007\u2009\u202F]/g, ' ')
    .replace(/[\u0000-\u0009\u000B-\u001F\u007F]/g, '')
}
function hexToRgb(hex: string): [number, number, number] {
  const h = (/^#?[0-9a-fA-F]{3}([0-9a-fA-F]{3})?$/.test(hex || '') ? hex : '#5B6470').replace('#', '')
  const n = parseInt(h.length === 3 ? h.split('').map(ch => ch + ch).join('') : h, 16)
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255]
}
// As cores vão em hexadecimal: o pdfkit não lê «rgb(…)» (ignora-o e fica com a cor anterior).
const hexDe = (r: number, g: number, b: number) => '#' + [r, g, b].map(v => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join('')
const tint = (hex: string, q: number) => { const [r, g, b] = hexToRgb(hex); return hexDe(r + (255 - r) * q, g + (255 - g) * q, b + (255 - b) * q) }

export function pdfDoRelatorio(rel: Relatorio, o: { logo?: Buffer | null; brand?: string | null; lists: boolean }): Promise<{ buf: Buffer; pages: number }> {
  return new Promise((resolve, reject) => {
    const ws = rel.meta.workshop, P = rel.pdf
    const doc = new PDFDocument({ size: 'A4', margin: 0, bufferPages: true, info: { Title: txt(`Resumo do mês - ${rel.meta.monthName} - ${ws.name}`), Author: txt(ws.name), Creator: 'OficinaHub' } })
    const chunks: Buffer[] = []
    let paginas = 1
    doc.on('data', (ch: Buffer) => chunks.push(ch))
    doc.on('end', () => resolve({ buf: Buffer.concat(chunks), pages: paginas }))
    doc.on('error', reject)

    const [br, bg, bb] = hexToRgb(o.brand || '#6B8C2A')
    const brand = hexDe(br, bg, bb), soft = tint(brand, 0.86)
    const ink = '#111827', muted = '#6B7280', line = '#E5E7EB', zebra = '#F9FAFB'
    const W = 595, H = 842, M = 40, CW = W - M * 2, FUNDO = H - 62
    let y = 0
    const pagina = () => { doc.addPage(); paginas++; y = 44 }
    const precisa = (h: number) => { if (y + h > FUNDO) pagina() }
    const T = (s: any, x: number, yy: number, op: any = {}) => doc.text(txt(s), x, yy, op)

    // ── cabeçalho ──
    let hx = M
    if (o.logo) { try { doc.image(o.logo, M, 34, { fit: [46, 46] }); hx = M + 58 } catch { /* sem logótipo */ } }
    doc.fillColor(ink).font('Helvetica-Bold').fontSize(16); T(ws.name || 'Oficina', hx, 36, { width: 300, height: 20, ellipsis: true })
    doc.fillColor(muted).font('Helvetica').fontSize(8)
    // a morada numa linha, o telefone e o email noutra, o NUIT na terceira: cada uma cortada com reticências se não couber
    let ly = 58
    for (const linha of [ws.address, [ws.phone, ws.email].filter(Boolean).join('   ·   '), ws.nuit ? 'NUIT ' + ws.nuit : '']) {
      if (!linha) continue
      T(linha, hx, ly, { width: 300, height: 10, lineBreak: false, ellipsis: true }); ly += 11
    }
    doc.fillColor(muted).font('Helvetica-Bold').fontSize(7.5); T('RESUMO DO MÊS', W - M - 190, 36, { width: 190, align: 'right', characterSpacing: 0.6 })
    doc.fillColor(brand).font('Helvetica-Bold').fontSize(17); T(rel.meta.monthName, W - M - 190, 48, { width: 190, align: 'right' })
    doc.fillColor(muted).font('Helvetica').fontSize(8); T(`Tirado a ${rel.meta.at}`, W - M - 190, 70, { width: 190, align: 'right' })
    T(`por ${rel.meta.by}`, W - M - 190, 81, { width: 190, align: 'right', height: 10, ellipsis: true })
    doc.rect(M, 100, CW, 2).fill(brand)
    y = 114

    // ── avisos: o que quem lê tem de saber antes dos números ──
    if (rel.notes.length) {
      doc.font('Helvetica').fontSize(8.5)
      const hs = rel.notes.map(n => doc.heightOfString(txt(n), { width: CW - 30 }))
      const alto = hs.reduce((a, b) => a + b + 3, 0) + 11
      doc.roundedRect(M, y, CW, alto, 4).fill('#FEF3C7')
      let ny = y + 7
      rel.notes.forEach((n, i) => { doc.fillColor('#92400E').font('Helvetica-Bold').fontSize(8.5); T('!', M + 10, ny); doc.font('Helvetica'); T(n, M + 20, ny, { width: CW - 30 }); ny += hs[i] + 3 })
      y += alto + 12
    }

    const titulo = (t: string, sub?: string, reserva = 0) => {
      precisa(26 + reserva)
      doc.rect(M, y + 1, 3.5, 12).fill(brand)
      doc.fillColor(ink).font('Helvetica-Bold').fontSize(11); T(t, M + 11, y, { lineBreak: false })
      if (sub) { const wt = doc.widthOfString(txt(t)); doc.fillColor(muted).font('Helvetica').fontSize(8); T(sub, M + 11 + wt + 8, y + 2.5, { lineBreak: false }) }
      y += 20
    }

    // ── a conta do mês ──
    titulo('A conta do mês', rel.meta.vatRate > 0 ? 'valores em MT, sem IVA' : 'valores em MT', 150)
    for (const l of P.conta) {
      const h = l.kind === 'final' ? 25 : l.nota ? 23 : 18
      precisa(h)
      if (l.kind === 'final') doc.rect(M, y, CW, h).fill(l.value < 0 ? '#FEE2E2' : soft)
      else if (l.kind === 'total') doc.moveTo(M, y + 0.5).lineTo(M + CW, y + 0.5).lineWidth(0.7).strokeColor('#D1D5DB').stroke()
      const forte = l.kind !== 'linha', fs = l.kind === 'final' ? 11.5 : 9.5
      doc.fillColor(l.kind === 'final' && l.value < 0 ? '#991B1B' : ink).font(forte ? 'Helvetica-Bold' : 'Helvetica').fontSize(fs)
      T(l.label, M + 10, y + (l.kind === 'final' ? 7 : 5), { width: 300, lineBreak: false })
      T(mt(l.value), M + CW - 190, y + (l.kind === 'final' ? 7 : 5), { width: 120, align: 'right', lineBreak: false })
      if (l.pct != null) { doc.fillColor(muted).font('Helvetica').fontSize(8); T(pctPt(l.pct), M + CW - 62, y + (l.kind === 'final' ? 9 : 6), { width: 52, align: 'right', lineBreak: false }) }
      if (l.nota && l.kind === 'linha') { doc.fillColor(muted).font('Helvetica').fontSize(7.5); T(l.nota, M + 10, y + 15, { width: 300, lineBreak: false }) }
      y += h
    }
    y += 7
    doc.font('Helvetica').fontSize(8)
    for (const f of P.frases) { const h = doc.heightOfString(txt(f), { width: CW - 20 }); precisa(h + 2); doc.fillColor(muted).font('Helvetica').fontSize(8); T(f, M + 10, y, { width: CW - 20 }); y += h + 2 }
    y += 10

    // ── blocos lado a lado ──
    const COL = (CW - 19) / 2, XD = M + COL + 19
    const cabBloco = (t: string, x: number, yy: number) => { doc.rect(x, yy + 1, 3, 10).fill(brand); doc.fillColor(ink).font('Helvetica-Bold').fontSize(9.5); T(t, x + 9, yy, { width: COL - 9, lineBreak: false }); return yy + 17 }
    const pares = (linhas: [string, string][], x: number, yy: number, forteNoFim = false) => {
      linhas.forEach(([a, b], i) => {
        const forte = forteNoFim && i === linhas.length - 1
        if (forte) doc.moveTo(x, yy - 1.5).lineTo(x + COL, yy - 1.5).lineWidth(0.6).strokeColor('#D1D5DB').stroke()
        doc.fillColor(ink).font(forte ? 'Helvetica-Bold' : 'Helvetica').fontSize(8.5)
        const h = Math.max(11, doc.heightOfString(txt(a), { width: COL - 88 }))
        T(a, x + 2, yy, { width: COL - 88 }); T(b, x + COL - 84, yy, { width: 82, align: 'right', lineBreak: false })
        yy += h + 3
      })
      return yy
    }
    const paragrafo = (t: string, x: number, yy: number) => { doc.fillColor(muted).font('Helvetica').fontSize(7.5); const h = doc.heightOfString(txt(t), { width: COL - 4 }); T(t, x + 2, yy, { width: COL - 4 }); return yy + h + 3 }

    // 1.ª fila: por onde passou o dinheiro | IVA e ticket médio
    precisa(120)
    let yE = cabBloco('Por onde passou o dinheiro', M, y)
    doc.fillColor(muted).font('Helvetica-Bold').fontSize(7); T('ENTROU', M + COL - 150, yE - 1, { width: 72, align: 'right' }); T('SAIU', M + COL - 74, yE - 1, { width: 72, align: 'right' }); yE += 10
    const linhaMeio = (r: [string, string, string], forte: boolean) => {
      if (forte) doc.moveTo(M, yE - 1.5).lineTo(M + COL, yE - 1.5).lineWidth(0.6).strokeColor('#D1D5DB').stroke()
      doc.fillColor(ink).font(forte ? 'Helvetica-Bold' : 'Helvetica').fontSize(8.5)
      T(r[0], M + 2, yE, { width: COL - 156, lineBreak: false }); T(r[1], M + COL - 150, yE, { width: 72, align: 'right', lineBreak: false }); T(r[2], M + COL - 74, yE, { width: 72, align: 'right', lineBreak: false })
      yE += 14
    }
    if (P.dinheiro.rows.length) { P.dinheiro.rows.forEach(r => linhaMeio(r, false)); linhaMeio(P.dinheiro.total, true) }
    else { doc.fillColor(muted).font('Helvetica').fontSize(8.5); T('Não houve movimentos neste mês.', M + 2, yE); yE += 14 }
    if (P.dinheiro.nota) yE = paragrafo(P.dinheiro.nota, M, yE + 1)
    let yD = y
    if (P.iva) { yD = cabBloco('IVA do mês', XD, yD); yD = pares(P.iva.slice(0, 3), XD, yD, true); if (P.iva[3]) yD = pares([P.iva[3]], XD, yD); yD += 9 }
    yD = cabBloco('Ticket médio', XD, yD)
    doc.fillColor(ink).font('Helvetica-Bold').fontSize(13); T(P.ticket.valor, XD + 2, yD - 2, { width: COL - 4, lineBreak: false }); yD += 15
    doc.fillColor(muted).font('Helvetica').fontSize(7.5); T(`por carro entregue${rel.meta.vatRate > 0 ? ', sem IVA' : ''}`, XD + 2, yD, { width: COL - 4, lineBreak: false }); yD += 11
    for (const l of P.ticket.linhas) yD = paragrafo(l, XD, yD)
    y = Math.max(yE, yD) + 12

    // 2.ª fila: custos fixos | por receber e por pagar
    precisa(90)
    yE = cabBloco('Custos fixos do mês', M, y); yE = pares(P.fixos, M, yE)
    if (P.fixosFrase) yE = paragrafo(P.fixosFrase, M, yE + 1)
    yD = cabBloco(P.pendentes.titulo, XD, y); yD = pares(P.pendentes.linhas, XD, yD)
    yD = paragrafo('É o que está por acertar no dia em que o relatório foi tirado, seja de que mês for.', XD, yD + 1)
    y = Math.max(yE, yD) + 12

    // ── tabelas ──
    const tabela = (t: TabelaPdf) => {
      const fs = t.fonte || 8, lh = fs * 1.22
      // altura de cada linha (o texto de uma célula vai até duas linhas) e do cabeçalho (idem)
      doc.font('Helvetica-Bold').fontSize(7)
      const hCab = Math.max(15, Math.min(Math.max(...t.cols.map(col => doc.heightOfString(txt(col.t.toUpperCase()), { width: col.w - 8 }))), 17) + 8)
      doc.font('Helvetica').fontSize(fs)
      const hLinha = (r: string[]) => Math.max(13, Math.max(...r.map((v, j) => (v ? Math.min(doc.heightOfString(txt(v), { width: t.cols[j].w - 8 }), lh * 2 + 0.5) : 0))) + 5.5)
      const alturas = t.rows.map(hLinha)
      doc.font('Helvetica').fontSize(7.5)
      const hNotas = (t.notas || []).reduce((a, n) => a + doc.heightOfString(txt(n), { width: CW - 8 }) + 3, 0)
      // uma tabela que cabe numa página não se parte ao meio: se já não couber nesta, começa na seguinte
      const inteira = 20 + hCab + (t.rows.length ? alturas.reduce((a, b) => a + b, 0) : 20) + (t.total ? 17 : 0) + hNotas + 4
      if (y + inteira > FUNDO && inteira <= FUNDO - 44) pagina()
      titulo(t.titulo, t.sub, hCab + 30)
      const cab = () => {
        doc.rect(M, y, CW, hCab).fill('#F3F4F6')
        let x = M
        for (const col of t.cols) { doc.fillColor(muted).font('Helvetica-Bold').fontSize(7); T(col.t.toUpperCase(), x + 4, y + 4.5, { width: col.w - 8, height: 17, align: col.a === 'r' ? 'right' : 'left', ellipsis: true }); x += col.w }
        y += hCab
      }
      cab()
      if (!t.rows.length) { doc.fillColor(muted).font('Helvetica').fontSize(8.5); T(t.vazio || 'Nada a mostrar.', M + 4, y + 5); y += 20 }
      t.rows.forEach((r, i) => {
        const h = alturas[i]
        if (y + h > FUNDO) { pagina(); cab() }
        if (i % 2 === 1) doc.rect(M, y, CW, h).fill(zebra)
        let x = M
        r.forEach((v, j) => { const col = t.cols[j]; if (v) { doc.fillColor(ink).font('Helvetica').fontSize(fs); T(v, x + 4, y + 3, { width: col.w - 8, height: lh * 2 + 0.5, align: col.a === 'r' ? 'right' : 'left', ellipsis: true }) } x += col.w })
        y += h
      })
      if (t.total) {
        if (y + 17 > FUNDO) { pagina(); cab() }
        doc.moveTo(M, y + 0.5).lineTo(M + CW, y + 0.5).lineWidth(0.8).strokeColor('#9CA3AF').stroke()
        let x = M
        t.total.forEach((v, j) => { const col = t.cols[j]; if (v) { doc.fillColor(ink).font('Helvetica-Bold').fontSize(fs); T(v, x + 4, y + 4.5, { width: (j === 0 || col.a !== 'r' ? Math.min(CW - (x - M), 260) : col.w) - 8, align: col.a === 'r' ? 'right' : 'left', lineBreak: false }) } x += col.w })
        y += 17
      }
      for (const n of t.notas || []) { doc.font('Helvetica').fontSize(7.5); const h = doc.heightOfString(txt(n), { width: CW - 8 }); precisa(h + 3); doc.fillColor(muted).font('Helvetica').fontSize(7.5); T(n, M + 4, y + 3, { width: CW - 8 }); y += h + 3 }
      y += 13
    }
    for (const t of P.resumo) tabela(t)
    if (o.lists) { pagina(); for (const t of P.listas) tabela(t) }

    // ── rodapé de todas as páginas ──
    const range = doc.bufferedPageRange()
    for (let i = 0; i < range.count; i++) {
      doc.switchToPage(range.start + i)
      doc.moveTo(M, H - 46).lineTo(M + CW, H - 46).lineWidth(0.5).strokeColor(line).stroke()
      doc.fillColor(muted).font('Helvetica').fontSize(7.5)
      T(`${ws.name} · Resumo de ${rel.meta.monthName.toLowerCase()} · tirado a ${rel.meta.at}`, M, H - 40, { width: CW - 90, lineBreak: false, ellipsis: true })
      T(`Página ${i + 1} de ${range.count}`, M + CW - 90, H - 40, { width: 90, align: 'right', lineBreak: false })
      doc.fillColor('#9CA3AF').fontSize(7); T(rel.meta.aviso, M, H - 29, { width: CW, lineBreak: false })
    }
    paginas = range.count
    doc.end()
  })
}
