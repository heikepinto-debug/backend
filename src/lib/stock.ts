// ============================================================
// Stock — o que é comum ao módulo do stock e aos carros (v127)
//
// A quantidade de um artigo NUNCA se escreve: é a soma dos movimentos
// (stock_moves). Quem precisa de mexer na quantidade cria um movimento.
// ============================================================

export const n2 = (v: any) => Math.round((Number(v) || 0) * 100) / 100
export const n3 = (v: any) => Math.round((Number(v) || 0) * 1000) / 1000

// A referência de um artigo compara-se como as matrículas: só letras e números, em maiúsculas.
export const normSku = (s: any) => String(s ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '')

// As palavras de uma procura, prontas para um ILIKE: cada uma tem de aparecer no texto (até seis palavras).
export function padroes(q: string): string[] {
  return q.trim().split(/\s+/).filter(Boolean).slice(0, 6).map(p => '%' + p.replace(/[\\%_]/g, '\\$&') + '%')
}

// O que há de um artigo neste momento.
export async function quantoHa(tx: any, tid: string, itemId: string): Promise<number> {
  const [r] = await tx`select coalesce(sum(qty), 0) as q from stock_moves where tenant_id = ${tid} and item_id = ${itemId}`
  return n3(r?.q)
}

// Em que fases de um carro se podem juntar, mudar ou tirar peças. Devolve o motivo da recusa, ou null.
//   - com o orçamento nas mãos do cliente não se mexe (como nos preços): primeiro regista-se a resposta;
//   - um carro entregue ou arquivado está fechado.
export function carroFechadoParaPecas(status: string): string | null {
  if (status === 'quote_sent') return 'O orçamento está com o cliente. Regista primeiro a resposta dele; depois juntas ou tiras peças.'
  if (status === 'delivered') return 'Este carro já foi entregue.'
  if (status === 'cancelled') return 'Este carro foi arquivado.'
  return null
}

// As peças que vieram do stock voltam para lá: as de um serviço (quando o serviço é apagado) ou as de um carro inteiro
// (quando o carro é apagado ou arquivado). Cada uma fica com o seu movimento «voltou de um carro» e a nota do porquê.
// Com `soltar`, as linhas ficam no carro como peças escritas à mão (sem artigo): usa-se ao ARQUIVAR, para o orçamento do
// carro continuar a mostrar o que lá estava sem a peça continuar a contar como fora do stock.
// Devolve quantas linhas devolveu.
export async function devolverPecas(tx: any, tid: string, onde: { serviceId?: string; joId?: string }, by: string, nota: string, soltar = false): Promise<number> {
  const linhas = await tx`
    select i.id, i.qty, i.stock_item_id, i.unit_price, s.job_order_id, si.cost
    from job_service_items i join job_services s on s.id = i.job_service_id join stock_items si on si.id = i.stock_item_id
    where i.tenant_id = ${tid} and i.stock_item_id is not null
      and ${onde.serviceId ? tx`i.job_service_id = ${onde.serviceId}` : tx`s.job_order_id = ${onde.joId ?? null}`}
    for update of i`
  let n = 0
  for (const l of linhas) {
    const q = n3(l.qty)
    if (q > 0) {
      await tx`insert into stock_moves (tenant_id, item_id, kind, qty, job_order_id, job_service_item_id, unit_cost, unit_price, note, created_by)
               values (${tid}, ${l.stock_item_id}, 'return_car', ${q}, ${l.job_order_id}, ${l.id}, ${l.cost ?? null}, ${l.unit_price ?? null}, ${nota}, ${by})`
      n++
    }
    if (soltar) await tx`update job_service_items set stock_item_id = null where id = ${l.id} and tenant_id = ${tid}`
  }
  return n
}

// O que o dono tem para ver no stock (para o «Hoje»): artigos com a quantidade abaixo de zero e, nos carros que
// ainda cá estão, peças do stock sem preço, de um serviço dado como não feito, ou juntas depois de o pagamento
// estar confirmado. São as mesmas condições de «para ver» da lista do que saiu (GET /stock/outputs).
export async function stockPorVer(tx: any, tid: string): Promise<{ negativos: number; pecas: number }> {
  const [a] = await tx`
    select count(*)::int as n from (
      select i.id from stock_items i join stock_moves m on m.item_id = i.id and m.tenant_id = i.tenant_id
      where i.tenant_id = ${tid} and i.active = true group by i.id having sum(m.qty) < 0) x`
  const [b] = await tx`
    select count(*)::int as n
    from job_service_items i join job_services s on s.id = i.job_service_id join job_orders jo on jo.id = s.job_order_id
    where i.tenant_id = ${tid} and i.stock_item_id is not null and jo.status not in ('delivered', 'cancelled')
      and (i.price is null or s.status = 'not_done'
           or (jo.payment_status = 'paid' and jo.paid_at is not null and i.created_at > jo.paid_at))`
  return { negativos: a?.n || 0, pecas: b?.n || 0 }
}
