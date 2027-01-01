// ============================================================
// LEMBRETES DA REVISÃO (v137) — as contas e o texto, sem base de dados
//
// Pedido do dono (30 Dez 2026): «a app deve lembrar somente o cliente de ver se já não está na hora, porque é
// média, pode variar»; e «era bom termos notificações por WhatsApp e email também para os clientes».
//
// Aqui decide-se, para um carro, PARA QUANDO está a próxima revisão e o que se diz ao cliente. Há duas origens:
//   written  o próximo serviço que a oficina escreveu (data, quilómetros, ou os dois). Manda sempre.
//   average  a média das revisões anteriores (lib/previsao.ts), quando a oficina não escreveu nada.
// A aplicação não envia mensagens: escreve o texto, e quem está a usar abre o WhatsApp, o email ou o telefone do
// aparelho. Por isso a mensagem sai do número da oficina.
// ============================================================
import { prever, chegadaAosKm, type Leitura, type Revisao } from './previsao.js'

export type Escrito = { date: string | null; km: number | null; note: string | null }
export type Vencimento = { basis: 'written' | 'average'; dueDate: string; dueKm: number | null; exactDate: boolean; note: string | null; kmPerMonth: number | null }

const MESES = ['janeiro', 'fevereiro', 'março', 'abril', 'maio', 'junho', 'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro']
const eDia = (d: any): d is string => typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d) && !isNaN(Date.parse(d + 'T12:00:00Z'))
export const diasEntreDias = (a: string, b: string) => Math.round((Date.parse(b + 'T12:00:00Z') - Date.parse(a + 'T12:00:00Z')) / 86400000)
export const somaDias = (d: string, n: number) => new Date(Date.parse(d + 'T12:00:00Z') + n * 86400000).toISOString().slice(0, 10)
export const milhares = (n: number) => String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, '.')
const diaPorExtenso = (d: string) => `${Number(d.slice(8, 10))} de ${MESES[Number(d.slice(5, 7)) - 1]} de ${d.slice(0, 4)}`
const mesPorExtenso = (d: string) => `${MESES[Number(d.slice(5, 7)) - 1]} de ${d.slice(0, 4)}`

// Para quando está a próxima revisão de um carro. Nada quando não se sabe: sem próximo serviço escrito e com menos
// de duas revisões; ou escrito só com uma nota; ou escrito só com os quilómetros num carro de que não se conhece o ritmo.
//   exactDate  a data foi escrita pela oficina (diz-se ao dia); senão é uma conta (diz-se o mês, como média)
export function vencimento(escrito: Escrito | null, revisoes: Revisao[], leituras: Leitura[]): Vencimento | null {
  if (escrito && (escrito.date || escrito.km != null || escrito.note)) {
    const km = escrito.km != null && Number.isFinite(Number(escrito.km)) ? Math.round(Number(escrito.km)) : null
    if (eDia(escrito.date)) return { basis: 'written', dueDate: escrito.date, dueKm: km, exactDate: true, note: escrito.note || null, kmPerMonth: null }
    if (km == null) return null
    const chega = chegadaAosKm(km, leituras)
    return chega ? { basis: 'written', dueDate: chega, dueKm: km, exactDate: false, note: escrito.note || null, kmPerMonth: null } : null
  }
  const p = prever(revisoes, leituras)
  return p ? { basis: 'average', dueDate: p.date, dueKm: p.km, exactDate: false, note: null, kmPerMonth: p.kmPerMonth } : null
}

// Entra na lista «Revisões a chegar»? Sim, quando falta `dias` ou menos, ou quando já passou há menos de um ano
// (um carro que não volta há mais de um ano já não é um lembrete: é um cliente perdido).
export const ATRASO_MAXIMO = 365
export function estaAChegar(dueDate: string, hoje: string, dias: number): boolean {
  const falta = diasEntreDias(hoje, dueDate)
  return falta <= dias && falta >= -ATRASO_MAXIMO
}

// «Quando», dito ao cliente dentro da mensagem: «a próxima revisão do seu carro deve ser …».
export function quandoDito(v: Vencimento, hoje: string): string {
  const km = v.dueKm != null ? `${milhares(v.dueKm)} km` : null
  if (v.basis === 'written') {
    if (v.exactDate) return km ? `a ${diaPorExtenso(v.dueDate)} ou aos ${km}` : `a ${diaPorExtenso(v.dueDate)}`
    return `aos ${km}`
  }
  if (km) return `perto dos ${km}`
  return diasEntreDias(hoje, v.dueDate) <= 21 ? 'por estes dias' : `por volta de ${mesPorExtenso(v.dueDate)}`
}

// O texto de origem da mensagem. Cada oficina pode escrever o seu (Definições), com as mesmas palavras entre chavetas:
//   {nome}       o primeiro nome do cliente
//   {oficina}    o nome da oficina
//   {carro}      a marca e o modelo
//   {matricula}  a matrícula
//   {quando}     «perto dos 70.000 km», «a 15 de março de 2027 ou aos 72.000 km», «por estes dias»…
//   {link}       o endereço da página do cliente deste carro (vazio se a oficina a tiver desligada)
export const MENSAGEM_DE_ORIGEM = 'Olá {nome}! Aqui é da {oficina}. Pelas nossas contas, a próxima revisão do seu {carro} ({matricula}) deve ser {quando}. Pode ver os quilómetros do carro e dizer-nos quando lhe dá jeito trazê-lo? {link}'
export const CHAVES_DA_MENSAGEM = ['{nome}', '{oficina}', '{carro}', '{matricula}', '{quando}', '{link}']

export type DadosDaMensagem = { nome: string | null; oficina: string; carro: string | null; matricula: string | null; quando: string; link: string | null }
export function mensagemDoLembrete(modelo: string | null | undefined, d: DadosDaMensagem): string {
  const nome = (d.nome || '').trim().split(/\s+/)[0] || ''
  const valores: Record<string, string> = {
    '{nome}': nome, '{oficina}': (d.oficina || '').trim(), '{carro}': (d.carro || '').trim() || 'carro', '{matricula}': (d.matricula || '').trim(),
    '{quando}': d.quando, '{link}': d.link || '',
  }
  // de uma só passagem: o que vem dentro de um valor (um nome com chavetas, por exemplo) não volta a ser trocado
  const t = ((modelo && modelo.trim()) || MENSAGEM_DE_ORIGEM).replace(/\{(?:nome|oficina|carro|matricula|quando|link)\}/g, (k) => valores[k] ?? k)
  // arruma o que as chavetas vazias deixam: «Olá !», «()», espaços a dobrar e espaços antes da pontuação
  return t.replace(/\(\s*\)/g, '').replace(/[ \t]+([!?.,;:])/g, '$1').replace(/[ \t]{2,}/g, ' ').replace(/[ \t]+\n/g, '\n').trim()
}
export const assuntoDoLembrete = (d: { carro: string | null; matricula: string | null; oficina: string }) =>
  `A próxima revisão do seu ${(d.carro || '').trim() || 'carro'}${d.matricula ? ` (${d.matricula})` : ''} · ${d.oficina}`
