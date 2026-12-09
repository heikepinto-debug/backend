// ============================================================
// Matrículas (v126)
//
// A matrícula, de maneira a comparar-se sempre igual: só letras e números, em maiúsculas.
// «abc 123 mc», «ABC-123-MC» e «Abc123Mc» são o mesmo carro — só depende de como se escreve.
// É a mesma regra das colunas geradas vehicles.plate_norm (migration 0023) e
// ledger_entries.plate_norm (0099): se uma mudar, mudam as três.
// ============================================================
export const normPlaca = (p: unknown): string => String(p ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '')

export type CarroLigado = { id: string; number: string; status: string; plate: string | null; brand: string | null; model: string | null }

// O carro a que pertence um lançamento escrito só com a matrícula (sem carro escolhido).
// Regra: da mesma oficina e com a mesma matrícula; que já cá estava nessa altura (entrou até 7 dias depois da
// data do lançamento — um sinal pode chegar antes do carro); e que está na oficina ou saiu há 90 dias ou menos.
// Entre vários: o que está na oficina; depois, o que entrou mais recentemente.
// A migration 0099 liga os lançamentos antigos com esta mesma regra.
export async function carroDaMatricula(tx: any, tid: string, placa: unknown, dia?: string | null): Promise<CarroLigado | null> {
  const n = normPlaca(placa)
  if (n.length < 3) return null
  const d = dia && /^\d{4}-\d{2}-\d{2}/.test(dia) ? dia.slice(0, 10) : new Date().toISOString().slice(0, 10)
  const [jo] = await tx`
    select jo.id, jo.number, jo.status, v.plate, v.brand, v.model
    from job_orders jo
    join vehicles v on v.id = jo.vehicle_id and v.tenant_id = jo.tenant_id
    where jo.tenant_id = ${tid} and v.plate_norm = ${n} and jo.status not in ('draft', 'cancelled')
      and jo.received_at::date <= ${d}::date + 7
      and (jo.status <> 'delivered' or coalesce(jo.delivered_at, jo.updated_at)::date >= ${d}::date - 90)
    order by (jo.status <> 'delivered') desc, jo.received_at desc
    limit 1`
  return jo ? { id: jo.id, number: jo.number, status: jo.status, plate: jo.plate ?? null, brand: jo.brand ?? null, model: jo.model ?? null } : null
}

// Um carro acabou de dar entrada: os lançamentos soltos com a mesma matrícula dos últimos 60 dias (um sinal, uma
// peça comprada antes de o carro chegar) passam a ser deste carro. Não mexe nos que já estão ligados a outro.
export async function ligarSoltosAoCarro(tx: any, tid: string, joId: string): Promise<number> {
  const [c] = await tx`select v.plate_norm from job_orders jo join vehicles v on v.id = jo.vehicle_id and v.tenant_id = jo.tenant_id
                       where jo.id = ${joId} and jo.tenant_id = ${tid}`
  if (!c?.plate_norm || String(c.plate_norm).length < 3) return 0
  const r = await tx`
    update ledger_entries set job_order_id = ${joId}, updated_at = now()
    where tenant_id = ${tid} and job_order_id is null and plate_norm = ${c.plate_norm} and source <> 'os'
      and entry_date >= current_date - 60
    returning id`
  return r.length
}
