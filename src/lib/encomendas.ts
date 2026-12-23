// ============================================================
// Encomendas da loja online (v133) — o que é comum à API da loja e à oficina
//
// Pedido do dono (21 Dez 2026): a loja (o Peça Certa) passa a registar
// encomendas no OficinaHub, com pagamento NO MOMENTO DA ENTREGA: ao balcão
// (quem levanta na oficina) ou ao motorista (entregas em Maputo e na Matola).
//
// OS ESTADOS
//   to_ship    por preparar (nasce assim)
//   ready      separada e embalada, ainda na oficina
//   shipped    saiu com o motorista
//   delivered  entregue ao cliente
//   returning  a entrega falhou e a peça vem de volta (o stock ainda não voltou)
//   returned   a peça chegou à oficina
//   cancelled  cancelada (só enquanto a peça está na oficina)
//
// O STOCK: a peça sai no momento da encomenda (movimento out_shop) e volta se a
// encomenda for cancelada, ou devolvida e a peça regressar (return_shop). Assim a
// quantidade de um artigo continua a ser só a soma dos movimentos, e ninguém monta
// num carro uma peça que já está vendida.
//
// AS ENCOMENDAS DE TESTE (referência a começar por TEST-) passam por todos os
// estados sem mexer no stock nem nas contas.
// ============================================================
import { createHash } from 'node:crypto'
import { n2, n3 } from './stock.js'

export const ABERTAS = ['to_ship', 'ready', 'shipped', 'returning']
export const NA_OFICINA = ['to_ship', 'ready']                       // a peça ainda não saiu: pode cancelar-se
export const METODOS = ['mpesa', 'emola', 'card', 'transfer', 'cash'] as const
export const MOTIVOS = ['refused', 'not_found', 'wrong_part', 'damaged', 'other'] as const
export const DIAS_PARADA = 7                                         // uma encomenda por sair há tantos dias é para ver
export const REF_OK = /^[A-Z0-9][A-Z0-9-]{0,31}$/
export const eDeTeste = (ref: string) => ref.startsWith('TEST-')

// O método de pagamento como os lançamentos o conhecem.
export const METODO_NAS_CONTAS: Record<string, string> = { mpesa: 'mpesa', emola: 'emola', transfer: 'bank', cash: 'cash', card: 'card' }

// O valor das peças de uma encomenda, com IVA: é com isto que se confere o que a loja diz que o cliente paga.
export const valorDasLinhas = (linhas: { qty: number; unitPrice: number }[], taxa: number): number =>
  n2(linhas.reduce((a, l) => a + n2(l.qty * l.unitPrice), 0) * (1 + (Number(taxa) || 0) / 100))
// A loja pode arredondar o IVA peça a peça: aceita-se 1 MT de diferença, mais 1 centavo por unidade.
export const folgaDoValor = (linhas: { qty: number }[]): number => n2(1 + 0.01 * linhas.reduce((a, l) => a + l.qty, 0))

// As linhas de um pedido, de maneira a reconhecer-se o mesmo pedido quando chega repetido.
export function resumoDasLinhas(linhas: { norm: string; qty: number; unitPrice: number }[]): string {
  const t = linhas.map(l => `${l.norm}|${n3(l.qty)}|${n2(l.unitPrice)}`).sort().join('\n')
  return createHash('sha256').update(t).digest('hex')
}

const iso = (d: any): string | null => (d ? new Date(d).toISOString() : null)

// Uma encomenda como a LOJA a recebe: o estado e o pagamento. Nada da oficina.
export function encomendaParaLoja(o: any) {
  return {
    reference: o.reference as string, status: o.status as string,
    payment: { status: o.payment_status as string, method: (o.payment_method ?? null) as string | null, amount: n2(o.amount), paidAt: iso(o.paid_at) },
    updatedAt: iso(o.updated_at),
  }
}

// Uma data que a loja manda (quando o motorista recolheu, entregou, recebeu) nunca fica antes da encomenda nem
// depois de agora: um relógio mal acertado do lado da loja não põe um recebimento noutro mês.
export function dentroDoPrazo(dada: string | null | undefined, criada: any): Date {
  const agora = Date.now(), min = new Date(criada).getTime()
  const t = dada ? new Date(dada).getTime() : agora
  return new Date(Math.min(agora, Math.max(Number.isNaN(t) ? agora : t, Number.isNaN(min) ? agora : min)))
}

// Para o servidor novo aguentar uma base onde a migration 0105 ainda não correu: se as tabelas das encomendas
// não existirem, devolve `senao` em vez de rebentar o ecrã que só as queria contar.
export async function seHouverEncomendas<T>(tx: any, fn: (sp: any) => Promise<T>, senao: T): Promise<T> {
  try { return await tx.savepoint((sp: any) => fn(sp)) }
  catch (e: any) { if (e?.code === '42P01' || e?.code === '42703') return senao; throw e }
}

// O stock de uma encomenda volta: um movimento «voltou da loja» por linha, com o custo de agora.
// Quem chama garante que só acontece uma vez (a encomenda está trancada e muda de estado na mesma transacção).
export async function reporStock(tx: any, tid: string, o: { id: string; reference: string }, by: string | null, nota: string): Promise<number> {
  const linhas = await tx`
    select l.item_id, l.qty, l.unit_price, i.cost
    from shop_order_lines l join stock_items i on i.id = l.item_id
    where l.tenant_id = ${tid} and l.order_id = ${o.id} order by l.item_id for update of i`
  for (const l of linhas)
    await tx`insert into stock_moves (tenant_id, item_id, kind, qty, unit_cost, unit_price, note, shop_order_id, created_by)
             values (${tid}, ${l.item_id}, 'return_shop', ${n3(l.qty)}, ${l.cost ?? null}, ${l.unit_price ?? null}, ${nota}, ${o.id}, ${by})`
  return linhas.length
}
