import { audit } from './core.js'

// ── O caminho de um carro depois da entrada (v123) ─────────────
// Cada tipo de serviço diz se passa pelo diagnóstico (service_types.skips_diagnosis). Um carro que vem
// só para serviços directos — um remap, por exemplo — não tem nada para diagnosticar: vai da entrada
// direito ao orçamento, sem scan obrigatório, sem queixas e sem causas.

const igual = (a: string, b: string) => a.normalize('NFC').trim().replace(/\s+/g, ' ').toLowerCase() === b.normalize('NFC').trim().replace(/\s+/g, ' ').toLowerCase()

// Directo = tem serviços e todos são de tipos marcados como directos.
export async function carroDirecto(tx: any, tid: string, joId: string): Promise<boolean> {
  const [r] = await tx`
    select count(*)::int as n, count(*) filter (where coalesce(st.skips_diagnosis, false))::int as directos
    from job_services s left join service_types st on st.id = s.service_type_id and st.tenant_id = s.tenant_id
    where s.job_order_id = ${joId} and s.tenant_id = ${tid} and s.status <> 'not_done'`
  return r.n > 0 && r.directos === r.n
}

// Abre a ordem de serviço de um carro que já deu entrada.
//   · carro directo → 'awaiting_quote'; o que o cliente disse fica como PEDIDO (não precisa de causa)
//   · os outros     → 'in_diagnosis';   o que o cliente disse entra como queixa, como sempre
// O nome do próprio serviço nunca vira queixa («Reprogramação / Remap» não é uma avaria).
//   soDirecto  só mexe nos carros directos (é como a entrada chama: os outros esperam por quem os diagnostica)
//   estado     o estado em que o carro fica, quando é o dono a mudá-lo de fase (a ordem abre-se sem diagnóstico)
// Devolve o estado em que o carro ficou, ou null se não fez nada.
export async function abrirOS(tx: any, tid: string, joId: string, by: string, opts: { soDirecto?: boolean; estado?: string } = {}): Promise<string | null> {
  const [jo] = await tx`select id, number, status, intentions, os_opened_at, entry_pending_reason, entry_completed_at
                        from job_orders where id = ${joId} and tenant_id = ${tid}`
  if (!jo || jo.os_opened_at || jo.status === 'draft') return null
  // falta o KM: a entrada ainda não acabou (só o dono, ao mudar o carro de fase, passa por cima)
  if (!opts.estado && jo.entry_pending_reason && !jo.entry_completed_at) return null
  const directo = await carroDirecto(tx, tid, joId)
  if (opts.soDirecto && (!directo || jo.status !== 'awaiting_diagnosis')) return null
  const servicos = (await tx`select type_name from job_services where job_order_id = ${joId} and tenant_id = ${tid}`).map((s: any) => String(s.type_name || ''))
  const intentions = typeof jo.intentions === 'string' ? JSON.parse(jo.intentions) : (jo.intentions || [])
  let order = 0
  for (const it of intentions) {
    const text = String(typeof it === 'string' ? it : (it?.text || it?.description || it) || '').trim()
    if (!text || servicos.some((s: string) => igual(s, text))) continue
    await tx`insert into problems (tenant_id, job_order_id, description, origin, kind, sort_order, created_by)
             values (${tid}, ${joId}, ${text}, 'customer', ${directo ? 'request' : 'complaint'}, ${order++}, ${by})`
  }
  // um carro que alguém já tinha passado à frente à mão fica onde está: só se abre a ordem
  const novo = opts.estado || (jo.status !== 'awaiting_diagnosis' ? jo.status : directo ? 'awaiting_quote' : 'in_diagnosis')
  await tx`update job_orders set status = ${novo}::jo_status, os_opened_at = now(), os_opened_by = ${by}, updated_at = now() where id = ${joId} and tenant_id = ${tid}`
  if (novo !== jo.status && !opts.estado)
    await tx`insert into jo_state_log (tenant_id, job_order_id, from_status, to_status, changed_by) values (${tid}, ${joId}, ${jo.status}, ${novo}, ${by})`
  await audit(tx, tid, by, 'os.start', 'job_order', joId, { number: jo.number, directo, estado: novo })
  return novo
}

// ── O QC de saída e o estado do carro (v123) ───────────────────
// Duas regras, para o carro e o seu QC nunca dizerem coisas diferentes:
//   1) com o QC aprovado, o carro está «Pronto para levantar» — nunca fica em «Controlo de qualidade»;
//   2) a aprovação só vale enquanto o carro está na entrega: se volta para trás (ao trabalho, ao orçamento…)
//      ou volta a entrar no controlo de qualidade, é preciso aprovar de novo.

// Regra 1. Devolve true se passou o carro a pronto.
export async function prontoSeQCAprovado(tx: any, tid: string, joId: string, by: string | null): Promise<boolean> {
  const r = await tx`
    update job_orders jo set status = 'ready', updated_at = now()
    where jo.id = ${joId} and jo.tenant_id = ${tid} and jo.status = 'quality_check'
      and exists (select 1 from qc_checks q where q.job_order_id = jo.id and q.tenant_id = jo.tenant_id and q.status = 'approved')
    returning jo.id`
  if (!r.length) return false
  await tx`insert into jo_state_log (tenant_id, job_order_id, from_status, to_status, changed_by) values (${tid}, ${joId}, 'quality_check', 'ready', ${by})`
  return true
}

// Regra 2. Os vistos da lista ficam como estavam; só a aprovação cai. Devolve true se havia aprovação para tirar.
export async function reabrirQC(tx: any, tid: string, joId: string, by: string | null, motivo: string): Promise<boolean> {
  const r = await tx`
    update qc_checks set status = 'open', approved_by = null, approved_at = null, bulk_approved = false
    where job_order_id = ${joId} and tenant_id = ${tid} and status = 'approved' returning id`
  if (!r.length) return false
  await audit(tx, tid, by, 'qc.reopen', 'qc_check', r[0].id, { joId, motivo })
  return true
}
