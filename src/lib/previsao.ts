// ============================================================
// A PRÓXIMA REVISÃO PREVISTA (v136)
//
// Pedido do dono (30 Dez 2026): «depois de 2 revisões, ele deve começar a antecipar quando será a próxima, mesmo
// baseado em km, porque vais ter o tempo entre uma e outra e vais montando uma média».
//
// O que entra: as REVISÕES entregues de um carro (as visitas com um serviço de um tipo marcado «conta como revisão»),
// cada uma com o dia e os quilómetros, e todas as LEITURAS de quilómetros das visitas do carro (à entrada e à saída).
//
// A conta:
//   intervalo   a média do que o carro andou, e do tempo que passou, entre revisões seguidas (pelas três últimas)
//   ritmo       os quilómetros por dia, da primeira à última leitura dos últimos dois anos
//   próxima     aos quilómetros da última revisão mais o intervalo. O dia é o que vier primeiro: aquele em que o carro
//               lá chega ao ritmo dele, ou a última revisão mais o intervalo em dias (a regra de qualquer plano de
//               manutenção: «X km ou Y meses, o que vier primeiro»).
// Sem quilómetros escritos, prevê-se só pelo tempo. Com menos de duas revisões não se prevê nada.
//
// É uma ESTIMATIVA e é dita como tal: os quilómetros saem arredondados aos 500 e quem a mostra não a diz ao dia.
// Aqui só há contas: quem vai buscar as visitas e decide a quem as mostrar é modules/garage.ts.
// ============================================================

export type Leitura = { dia: string; km: number }                 // AAAA-MM-DD e quilómetros
export type Revisao = { dia: string; km: number | null }
export type Previsao = {
  revisions: number              // as revisões que entraram na conta
  intervalKm: number | null      // o intervalo médio entre revisões, em quilómetros
  intervalDays: number           // … e em dias
  kmPerMonth: number | null      // o ritmo do carro, em quilómetros por mês
  lastDate: string               // a última revisão
  lastKm: number | null
  km: number | null              // a quilometragem prevista para a próxima (arredondada aos 500)
  date: string                   // o dia previsto (AAAA-MM-DD)
  by: 'km' | 'time'              // o que decidiu o dia
}

const DIA = 86_400_000
const emDias = (d: string) => Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10)) / DIA
export const diasEntre = (a: string, b: string) => Math.round(emDias(b) - emDias(a))
export const maisDias = (d: string, n: number) => new Date((emDias(d) + Math.round(n)) * DIA).toISOString().slice(0, 10)
const eDia = (d: any) => typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d)
const media = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length

// As leituras em que se pode confiar: por ordem de dia e sempre a subir. Uma leitura mal escrita (um zero a mais,
// dois algarismos trocados) não pode estragar a conta: fica-se com a maior série de leituras que nunca anda para trás.
export function leiturasBoas(leituras: Leitura[]): Leitura[] {
  const porDia = new Map<string, number>()
  for (const l of leituras) {
    if (!eDia(l?.dia) || !Number.isFinite(l.km) || l.km <= 0 || l.km > 2_000_000) continue
    porDia.set(l.dia, Math.max(porDia.get(l.dia) || 0, Math.round(l.km)))      // no mesmo dia vale a maior (a da saída)
  }
  const xs = [...porDia.entries()].map(([dia, km]) => ({ dia, km })).sort((a, b) => (a.dia < b.dia ? -1 : 1)).slice(-200)
  if (xs.length < 2) return xs
  // a maior subsequência que não desce; no empate, a que acaba mais tarde (a mais recente é a que mais interessa)
  const comp = xs.map(() => 1), ant = xs.map(() => -1)
  for (let i = 0; i < xs.length; i++) for (let j = 0; j < i; j++) if (xs[j].km <= xs[i].km && comp[j] + 1 > comp[i]) { comp[i] = comp[j] + 1; ant[i] = j }
  let fim = 0
  for (let i = 1; i < xs.length; i++) if (comp[i] >= comp[fim]) fim = i
  const boas: Leitura[] = []
  for (let i = fim; i >= 0; i = ant[i]) boas.unshift(xs[i])
  return boas
}

// O ritmo do carro, em quilómetros por dia: da primeira à última leitura dos últimos dois anos (ou de todas, se nesse
// tempo não houver duas com pelo menos um mês entre elas). Devolve também a leitura mais recente.
export function ritmo(leituras: Leitura[]): { porDia: number; ultima: Leitura } | null {
  const boas = leiturasBoas(leituras)
  if (boas.length < 2) return null
  const ultima = boas[boas.length - 1]
  const conta = (xs: Leitura[]) => {
    if (xs.length < 2) return null
    const dias = diasEntre(xs[0].dia, xs[xs.length - 1].dia), kms = xs[xs.length - 1].km - xs[0].km
    if (dias < 30 || kms <= 0) return null
    const r = kms / dias
    return r >= 0.5 && r <= 1500 ? r : null                  // menos de 15 km por mês, ou mais de 1500 por dia: não é um ritmo em que se acredite
  }
  const r = conta(boas.filter(l => diasEntre(l.dia, ultima.dia) <= 730)) ?? conta(boas)
  return r == null ? null : { porDia: r, ultima }
}

// O dia em que o carro deve chegar a uma quilometragem, ao ritmo dele. null se não houver ritmo.
export function chegadaAosKm(kmAlvo: number, leituras: Leitura[]): string | null {
  const r = ritmo(leituras)
  if (!r || !Number.isFinite(kmAlvo) || kmAlvo <= 0) return null
  const falta = kmAlvo - r.ultima.km
  if (falta <= 0) return r.ultima.dia                        // já lá tinha chegado na última vez que cá esteve
  const dias = Math.ceil(falta / r.porDia)
  return dias > 3650 ? null : maisDias(r.ultima.dia, dias)
}

export function prever(revisoes: Revisao[], leituras: Leitura[]): Previsao | null {
  // as revisões por ordem; duas a menos de duas semanas uma da outra são a mesma (o carro voltou para acabar)
  const rs: Revisao[] = []
  for (const r of revisoes.filter(r => eDia(r?.dia)).sort((a, b) => (a.dia < b.dia ? -1 : a.dia > b.dia ? 1 : 0))) {
    const km = r.km != null && Number.isFinite(r.km) && r.km > 0 && r.km <= 2_000_000 ? Math.round(r.km) : null
    const u = rs[rs.length - 1]
    if (u && diasEntre(u.dia, r.dia) < 14) { u.dia = r.dia; u.km = km != null && u.km != null ? Math.max(km, u.km) : (km ?? u.km) }
    else rs.push({ dia: r.dia, km })
  }
  if (rs.length < 2) return null
  const ultimas = rs.slice(-4)                               // três intervalos
  const dias: number[] = [], kms: number[] = []
  for (let i = 1; i < ultimas.length; i++) {
    const a = ultimas[i - 1], b = ultimas[i], d = diasEntre(a.dia, b.dia)
    if (d >= 14 && d <= 1500) dias.push(d)
    if (a.km != null && b.km != null && b.km - a.km >= 300 && b.km - a.km <= 150_000) kms.push(b.km - a.km)
  }
  if (!dias.length) return null
  const intervalDays = Math.round(media(dias)), intervalKm = kms.length ? Math.round(media(kms)) : null
  const ultima = rs[rs.length - 1]
  const alvo = ultima.km != null && intervalKm != null ? ultima.km + intervalKm : null
  const r = ritmo(leituras)
  const peloTempo = maisDias(ultima.dia, intervalDays)
  const pelosKm = alvo != null ? chegadaAosKm(alvo, leituras) : null
  const porKm = pelosKm != null && pelosKm < peloTempo
  return {
    revisions: rs.length, intervalKm, intervalDays,
    kmPerMonth: r ? Math.round(r.porDia * 30.4 / 50) * 50 : null,
    lastDate: ultima.dia, lastKm: ultima.km,
    km: alvo != null ? Math.round(alvo / 500) * 500 : null,
    date: porKm ? pelosKm! : peloTempo, by: porKm ? 'km' : 'time',
  }
}
