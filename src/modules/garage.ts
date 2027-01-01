// ============================================================
// GARAGEM DO CLIENTE (v135)
//
// Cada viatura tem uma página para o cliente, aberta por QR ou por link (/c/<código>), sem conta: em que passo
// está o carro se estiver na oficina, o que foi feito em cada visita, o que ficou por fazer, o próximo serviço e a
// garantia em vigor. Pode pedir uma marcação, que cai nas Marcações da oficina.
//
// O QUE A PÁGINA NUNCA MOSTRA: o nome e o telefone do cliente, preços, as notas internas dos serviços e os motivos
// de «não feito» (são escritos para dentro). O código é a credencial: quem o tiver vê a página; a oficina pode
// trocá-lo (o antigo deixa de abrir) e pode desligar a página de todos os carros nas Definições.
//
// DE QUEM É A PÁGINA: do cliente ACTUAL do carro, que é o da visita mais recente que não seja só uma inspeção (quem
// pede uma inspeção antes da compra não é o dono do carro, e tem o relatório dele). O código, o próximo serviço e
// as recomendações ficam ligados a esse cliente. Se o carro passar a vir com outro cliente, o código antigo deixa
// de abrir sozinho, e o cliente novo não vê as visitas nem o que foi escrito para o anterior.
// «O mesmo cliente» é a mesma ficha de cliente OU outra ficha com o mesmo telefone: quando a recepção volta a
// escrever um cliente que já existia, nasce uma ficha repetida, e a pessoa não pode perder a página por isso.
// ============================================================
import { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { randomBytes } from 'node:crypto'
import QRCode from 'qrcode'
import { sql, withTenant, audit, can, temM0107, temM0108, enderecoDaApp, fusoDe } from '../lib/core.js'
import { prever, chegadaAosKm, type Leitura, type Revisao, type Previsao } from '../lib/previsao.js'
import { exemploDoSite } from './demo.js'

function guard(perm: string) {
  return async (req: any, reply: any) => {
    try { await req.jwtVerify() } catch { return reply.code(401).send({ error: 'Não autenticado' }) }
    if (!can(req.user.perms, perm)) return reply.code(403).send({ error: 'Sem permissão', needed: perm })
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const CODIGO = /^[A-Za-z0-9_-]{16,64}$/
const SEM_MIGRATION = 'A página do cliente ainda não existe na base de dados: falta aplicar a migration 0107.'
export const novoCodigo = (): string => randomBytes(16).toString('base64url')      // 128 bits, 22 letras
export const ligacaoDoCarro = (app: string, codigo: string) => `${app}/c/${codigo}`
export const qrEmImagem = (texto: string): Promise<Buffer> => QRCode.toBuffer(texto, { errorCorrectionLevel: 'M', margin: 1, scale: 8 })
const qrEmDados = (texto: string): Promise<string> => QRCode.toDataURL(texto, { errorCorrectionLevel: 'M', margin: 1, scale: 8 })

// Uma visita que é SÓ uma inspeção (todos os serviços dela são de tipos marcados como inspeção). `jo` é o nome
// que a tabela job_orders tem na pergunta onde isto entra.
const soInspecao = (tx: any) => tx`(
  exists (select 1 from job_services s where s.job_order_id = jo.id and s.tenant_id = jo.tenant_id)
  and not exists (select 1 from job_services s left join service_types st on st.id = s.service_type_id and st.tenant_id = s.tenant_id
                  where s.job_order_id = jo.id and s.tenant_id = jo.tenant_id and st.ppi_level is null))`

// Os últimos 9 algarismos de um telefone (sem espaços, sem indicativo): é por eles que se reconhece a mesma pessoa.
const telefone9 = (tx: any, col: any) => tx`right(regexp_replace(coalesce(${col}, ''), '[^0-9]', '', 'g'), 9)`

// O cliente actual de um carro: o da visita mais recente que não seja só uma inspeção (`principal`). `todos` junta-lhe
// as outras fichas de cliente com o mesmo telefone que também trouxeram este carro.
export type Donos = { principal: string | null; todos: string[] }
export async function donosActuais(tx: any, tid: string, vehicleId: string): Promise<Donos> {
  const [r] = await tx`
    with visitas as (
      select jo.customer_id, jo.received_at, jo.created_at from job_orders jo
      where jo.tenant_id = ${tid} and jo.vehicle_id = ${vehicleId} and jo.status not in ('draft', 'cancelled') and not ${soInspecao(tx)}
    ), principal as (
      select customer_id from visitas order by received_at desc nulls last, created_at desc limit 1
    ), tel as (
      select ${telefone9(tx, tx`c.phone`)} as t from customers c where c.id = (select customer_id from principal) and c.tenant_id = ${tid}
    )
    select (select customer_id from principal) as principal,
           array(select distinct v.customer_id from visitas v join customers c on c.id = v.customer_id and c.tenant_id = ${tid}
                 where v.customer_id = (select customer_id from principal)
                    or (length((select t from tel)) >= 7 and ${telefone9(tx, tx`c.phone`)} = (select t from tel))) as todos`
  return { principal: r?.principal ?? null, todos: (r?.todos || []).map(String) }
}

// A página do cliente vista a partir de uma visita: existe? de que carro e de que cliente? e, se não, porquê.
//   off            a oficina desligou a página do cliente
//   no-visit       esta entrada ainda é um rascunho, ou foi anulada
//   inspection     esta visita é só uma inspeção
//   other-customer o carro veio depois com outro cliente: a página já não é do cliente desta visita
export type DaVisita = { vehicleId: string; customerId: string; donos: Donos; motivo: null | 'off' | 'no-visit' | 'inspection' | 'other-customer' }
export async function paginaDaVisita(tx: any, tid: string, joId: string): Promise<DaVisita | null> {
  const [jo] = await tx`
    select jo.vehicle_id, jo.customer_id, jo.status, ${soInspecao(tx)} as so_inspecao, t.customer_page_on
    from job_orders jo join tenants t on t.id = jo.tenant_id
    where jo.id = ${joId} and jo.tenant_id = ${tid}`
  if (!jo?.vehicle_id || !jo.customer_id) return null
  const base = { vehicleId: String(jo.vehicle_id), customerId: String(jo.customer_id), donos: { principal: null, todos: [] } as Donos }
  if (!jo.customer_page_on) return { ...base, motivo: 'off' }
  if (jo.status === 'draft' || jo.status === 'cancelled') return { ...base, motivo: 'no-visit' }
  if (jo.so_inspecao) return { ...base, motivo: 'inspection' }
  const donos = await donosActuais(tx, tid, base.vehicleId)
  if (!donos.principal || !donos.todos.includes(base.customerId)) return { ...base, donos, motivo: 'other-customer' }
  return { ...base, donos, motivo: null }
}

// O código de um carro para o cliente actual. Cria-o da primeira vez; se o que existe foi passado a outro cliente,
// troca-o (o antigo deixa de abrir). As fichas de entrada em PDF que levavam o código antigo voltam a ser geradas
// quando forem abertas.
export async function codigoPara(tx: any, tid: string, vehicleId: string, donos: Donos, trocar = false): Promise<string | null> {
  if (!donos.principal) return null
  const [v] = await tx`select share_token, share_customer_id from vehicles where id = ${vehicleId} and tenant_id = ${tid} for update`
  if (!v) return null
  if (!trocar && v.share_token && v.share_customer_id && donos.todos.includes(String(v.share_customer_id))) return v.share_token
  const novo = novoCodigo()
  await tx`update vehicles set share_token = ${novo}, share_customer_id = ${donos.principal},
                               share_rotated_at = ${v.share_token ? tx`now()` : tx`share_rotated_at`}
           where id = ${vehicleId} and tenant_id = ${tid}`
  if (v.share_token) await tx`update job_orders set entry_pdf_path = null where vehicle_id = ${vehicleId} and tenant_id = ${tid} and entry_pdf_path is not null`
  return novo
}

// O endereço da página do cliente para pôr na ficha de entrada desta visita (ou nada, se esta visita não a tem).
export async function ligacaoParaAFicha(tx: any, tid: string, joId: string, app: string): Promise<string | null> {
  if (!app || !(await temM0107())) return null
  const p = await paginaDaVisita(tx, tid, joId)
  if (!p || p.motivo) return null
  const codigo = await codigoPara(tx, tid, p.vehicleId, p.donos)
  return codigo ? ligacaoDoCarro(app, codigo) : null
}

// Uma data «só dia» escrita pela aplicação (AAAA-MM-DD), ou nada.
const DIA = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(v => !isNaN(Date.parse(v + 'T12:00:00Z')), 'data').nullable().optional()
const TEXTO_REC = z.string().trim().min(2).max(200)
export const ParaOCliente = z.object({
  summary: z.string().trim().max(600).nullable().optional(),             // o resumo desta visita, escrito para o cliente
  nextServiceDate: DIA,
  nextServiceKm: z.number().int().min(0).max(2_000_000).nullable().optional(),
  nextServiceNote: z.string().trim().max(200).nullable().optional(),
  recommendations: z.array(TEXTO_REC).max(12).optional(),                 // linhas novas de «o que ficou por fazer»
})
export const ERRO_PARA_O_CLIENTE = 'Confere o que escreveste para o cliente: o resumo leva até 600 letras, cada recomendação e a nota do próximo serviço até 200, e os quilómetros são um número.'

// Grava o que a oficina escreveu para o cliente (na entrega, ou depois, no ecrã do carro). Só mexe no que vem no
// pedido: um campo que não vem fica como estava; um campo que vem vazio é apagado. Devolve false se esta visita
// não tem página do cliente (página desligada, só inspeção, ou o carro já veio com outro cliente).
export async function gravarParaOCliente(tx: any, tid: string, userId: string, joId: string, d: z.infer<typeof ParaOCliente>): Promise<boolean> {
  if (!(await temM0107())) return false
  const p = await paginaDaVisita(tx, tid, joId)
  if (!p || p.motivo) return false
  if (d.summary !== undefined) await tx`update job_orders set customer_summary = ${d.summary || null} where id = ${joId} and tenant_id = ${tid}`
  if (d.nextServiceDate !== undefined || d.nextServiceKm !== undefined || d.nextServiceNote !== undefined) {
    // o próximo serviço que lá estiver escrito para OUTRO cliente não se aproveita: começa do zero
    const [antes] = await tx`select next_service_customer_id from vehicles where id = ${p.vehicleId} and tenant_id = ${tid}`
    if (!antes?.next_service_customer_id || !p.donos.todos.includes(String(antes.next_service_customer_id))) {
      await tx`update vehicles set next_service_date = null, next_service_km = null, next_service_note = null where id = ${p.vehicleId} and tenant_id = ${tid}`
    }
    await tx`update vehicles set next_service_customer_id = ${p.customerId} where id = ${p.vehicleId} and tenant_id = ${tid}`
    // (v136) quando foi escrito: o que se escreve antes de uma revisão deixa de valer depois de ela ser entregue
    if (await temM0108()) await tx`update vehicles set next_service_set_at = now() where id = ${p.vehicleId} and tenant_id = ${tid}`
    if (d.nextServiceDate !== undefined) await tx`update vehicles set next_service_date = ${d.nextServiceDate || null} where id = ${p.vehicleId} and tenant_id = ${tid}`
    if (d.nextServiceKm !== undefined) await tx`update vehicles set next_service_km = ${d.nextServiceKm ?? null} where id = ${p.vehicleId} and tenant_id = ${tid}`
    if (d.nextServiceNote !== undefined) await tx`update vehicles set next_service_note = ${d.nextServiceNote || null} where id = ${p.vehicleId} and tenant_id = ${tid}`
  }
  for (const texto of d.recommendations || []) {
    // a mesma linha, ainda por resolver, não entra duas vezes
    const [ja] = await tx`select 1 from vehicle_recommendations
                          where tenant_id = ${tid} and vehicle_id = ${p.vehicleId} and customer_id in ${tx(p.donos.todos)} and done_at is null
                            and lower(btrim(text)) = lower(${texto}) limit 1`
    if (!ja) await tx`insert into vehicle_recommendations (tenant_id, vehicle_id, customer_id, job_order_id, text, created_by)
                      values (${tid}, ${p.vehicleId}, ${p.customerId}, ${joId}, ${texto}, ${userId})`
  }
  return true
}

// ── A PRÓXIMA REVISÃO PREVISTA (v136) ────────────────────────
// O que a previsão precisa de saber de um carro: as leituras de quilómetros de todas as visitas do cliente actual e
// as revisões entregues (as visitas com um serviço FEITO de um tipo marcado «conta como revisão»). As contas estão
// em lib/previsao.ts. `aEntregar` é a visita que se está a entregar agora: se levar uma revisão, já conta, com a data
// de hoje (é para a sugestão que a oficina vê ao escrever o próximo serviço).
// `revistaEm` é quando foi entregue a última revisão: o próximo serviço escrito antes disso já foi cumprido.
export type Historia = { leituras: Leitura[]; revisoes: Revisao[]; revistaEm: number | null }
// O que se pede de cada visita para fazer estas contas (`jo` é a tabela job_orders).
const colunasDaHistoria = (tx: any) => tx`
  jo.id, jo.status, jo.received_at, jo.delivered_at, jo.created_at, jo.km_entry, jo.km_exit,
  exists (select 1 from job_services s join service_types st on st.id = s.service_type_id and st.tenant_id = s.tenant_id
          where s.job_order_id = jo.id and s.tenant_id = jo.tenant_id and st.counts_as_service and s.status = 'done') as rev_feita,
  exists (select 1 from job_services s join service_types st on st.id = s.service_type_id and st.tenant_id = s.tenant_id
          where s.job_order_id = jo.id and s.tenant_id = jo.tenant_id and st.counts_as_service and s.status <> 'not_done') as rev_prevista`
// A história a partir das visitas do cliente actual (sem rascunhos, anuladas nem visitas que são só inspeção).
function historiaDeVisitas(jos: any[], dia: (d: any) => string, aEntregar?: string | null): Historia {
  const h: Historia = { leituras: [], revisoes: [], revistaEm: null }
  const hoje = dia(new Date())
  for (const j of jos) {
    const entrou = dia(j.received_at || j.created_at)
    if (j.km_entry != null) h.leituras.push({ dia: entrou, km: Number(j.km_entry) })
    if (j.km_exit != null && j.delivered_at) h.leituras.push({ dia: dia(j.delivered_at), km: Number(j.km_exit) })
    const km = j.km_exit ?? j.km_entry
    if (j.status === 'delivered' && j.rev_feita) {
      h.revisoes.push({ dia: dia(j.delivered_at || j.received_at || j.created_at), km: km != null ? Number(km) : null })
      const t = new Date(j.delivered_at || j.received_at || j.created_at).getTime()
      if (h.revistaEm == null || t > h.revistaEm) h.revistaEm = t
    } else if (aEntregar && String(j.id) === String(aEntregar) && j.status !== 'delivered' && j.rev_prevista) {
      h.revisoes.push({ dia: hoje, km: km != null ? Number(km) : null })
    }
  }
  return h
}
async function historiaDoCarro(tx: any, tid: string, vehicleId: string, todos: string[], tz: string, aEntregar?: string | null): Promise<Historia> {
  const dia = (d: any) => new Date(d).toLocaleDateString('en-CA', { timeZone: tz })
  const jos = await tx`
    select ${colunasDaHistoria(tx)}
    from job_orders jo
    where jo.tenant_id = ${tid} and jo.vehicle_id = ${vehicleId} and jo.customer_id in ${tx(todos)}
      and jo.status not in ('draft', 'cancelled') and not ${soInspecao(tx)}
    order by jo.received_at desc nulls last, jo.created_at desc limit 200`
  return historiaDeVisitas(jos, dia, aEntregar)
}

// (v137) As mesmas contas para TODOS os carros de uma oficina de uma só vez (ou para um só, com `so`): é o que a lista
// «Revisões a chegar» precisa. As regras são as da página do cliente, feitas aqui em memória sobre uma só pergunta à base:
//   · o cliente actual de um carro é o da visita mais recente que não seja só uma inspeção;
//   · contam as visitas dele e as de outras fichas com o mesmo telefone (os últimos 9 algarismos, sete no mínimo);
//   · `naOficina` diz que o carro tem uma visita por entregar; `ultima` é a visita mais recente desse cliente.
// Só entram carros com visitas nos últimos oito anos.
export type DoCarro = { vehicleId: string; principal: string; todos: string[]; historia: Historia; naOficina: boolean; ultima: { joId: string; dia: string; km: number | null; em: number } }
export async function historiasDaOficina(tx: any, tid: string, tz: string, so?: string | null): Promise<Map<string, DoCarro>> {
  const dia = (d: any) => new Date(d).toLocaleDateString('en-CA', { timeZone: tz })
  const linhas = await tx`
    select jo.vehicle_id, jo.customer_id, ${telefone9(tx, tx`c.phone`)} as tel9, ${colunasDaHistoria(tx)}
    from job_orders jo join customers c on c.id = jo.customer_id and c.tenant_id = jo.tenant_id
    where jo.tenant_id = ${tid} and jo.vehicle_id is not null and jo.status not in ('draft', 'cancelled') and not ${soInspecao(tx)}
      and jo.created_at > now() - interval '8 years'
      ${so ? tx`and jo.vehicle_id = ${so}` : tx``}
    order by jo.vehicle_id, jo.received_at desc nulls last, jo.created_at desc`
  const porCarro = new Map<string, any[]>()
  for (const l of linhas) { const k = String(l.vehicle_id); const a = porCarro.get(k); if (a) a.push(l); else porCarro.set(k, [l]) }
  const out = new Map<string, DoCarro>()
  for (const [vehicleId, visitas] of porCarro) {
    const principal = String(visitas[0].customer_id), tel = String(visitas[0].tel9 || '')
    const dele = visitas.filter((v: any) => String(v.customer_id) === principal || (tel.length >= 7 && String(v.tel9 || '') === tel)).slice(0, 200)
    const u = dele[0]
    out.set(vehicleId, {
      vehicleId, principal, todos: [...new Set(dele.map((v: any) => String(v.customer_id)))],
      historia: historiaDeVisitas(dele, dia), naOficina: dele.some((v: any) => v.status !== 'delivered'),
      // `em`: o instante da última saída do carro (um lembrete feito antes dela era de outra revisão)
      ultima: { joId: String(u.id), dia: dia(u.delivered_at || u.received_at || u.created_at), km: (u.km_exit ?? u.km_entry) != null ? Number(u.km_exit ?? u.km_entry) : null,
                em: Math.max(...dele.map((v: any) => new Date(v.delivered_at || v.received_at || v.created_at).getTime())) },
    })
  }
  return out
}
// O próximo serviço que a oficina escreveu já foi cumprido? (foi escrito antes de a última revisão ser entregue)
export const jaCumprido = (escritoEm: any, h: Historia) => !!escritoEm && h.revistaEm != null && h.revistaEm > new Date(escritoEm).getTime() + 60_000
// A previsão como vai para fora: o dia, os quilómetros e em que se baseia. Nunca leva valores nem nomes.
const previsaoParaFora = (p: Previsao | null) => p ? { date: p.date, km: p.km, kmPerMonth: p.kmPerMonth, revisions: p.revisions, intervalKm: p.intervalKm, intervalDays: p.intervalDays, by: p.by } : null

// Em que passo está um carro, dito para o cliente (os mesmos passos do ecrã «Hoje»).
const passoDe = (r: any): string =>
  ['awaiting_diagnosis', 'in_diagnosis', 'diagnosis_review', 'reception'].includes(r.status) ? 'diagnosis'
    : ['awaiting_quote', 'quote_sent'].includes(r.status) ? 'quote'
    : ['approved', 'in_progress'].includes(r.status) ? 'working'
    : r.status === 'quality_check' || (r.status === 'ready' && !r.qc_ok) ? 'qc'
    : 'ready'

// Tudo o que a página pública mostra de uma viatura, para o cliente a quem o código foi passado. Corre dentro da
// oficina dela. Devolve null se o código já não for do cliente actual do carro.
async function paginaDoCarro(tx: any, tid: string, vehicleId: string) {
  const [v] = await tx`
    select v.id, v.plate, v.brand, v.model, v.year, v.share_customer_id,
           (select v.page_lead_at from quick_bookings q where q.id = v.page_lead_id and q.tenant_id = v.tenant_id and q.status = 'pending') as page_lead_at,
           v.next_service_date::text as next_service_date, v.next_service_km, v.next_service_note, v.next_service_customer_id,
           t.name as tenant_name, t.brand_primary_color as brand_primary, t.logo_url, t.phone as tenant_phone, t.address as tenant_address
    from vehicles v join tenants t on t.id = v.tenant_id
    where v.id = ${vehicleId} and v.tenant_id = ${tid}`
  if (!v || !v.share_customer_id) return null
  const donos = await donosActuais(tx, tid, vehicleId)
  if (!donos.principal || !donos.todos.includes(String(v.share_customer_id))) return null      // o carro já vem com outro cliente: este código deixou de abrir
  const todos = donos.todos
  const tz = await fusoDe(tid)
  // As visitas deste cliente com este carro, da mais recente para a mais antiga (as que são só inspeção não contam).
  const jos = await tx`
    select jo.id, jo.status, jo.received_at, jo.delivered_at, jo.estimated_delivery, jo.km_entry, jo.km_exit,
           jo.customer_summary, jo.warranty_until::text as warranty_until, jo.warranty_km_until, jo.warranty_parts_until::text as warranty_parts_until,
           (select q.status = 'approved' from qc_checks q where q.job_order_id = jo.id and q.tenant_id = jo.tenant_id limit 1) as qc_ok
    from job_orders jo
    where jo.tenant_id = ${tid} and jo.vehicle_id = ${vehicleId} and jo.customer_id in ${tx(todos)}
      and jo.status not in ('draft', 'cancelled') and not ${soInspecao(tx)}
    order by jo.received_at desc nulls last, jo.created_at desc limit 60`
  const ids = jos.map((j: any) => j.id)
  const servicos = ids.length ? await tx`
    select s.job_order_id, s.type_name from job_services s
    left join service_types st on st.id = s.service_type_id and st.tenant_id = s.tenant_id
    where s.tenant_id = ${tid} and s.job_order_id in ${tx(ids)} and s.status = 'done' and st.ppi_level is null
    order by s.created_at` : []
  const dia = (d: any) => d ? new Date(d).toLocaleDateString('en-CA', { timeZone: tz }) : null      // AAAA-MM-DD no fuso da oficina
  const hoje = new Date().toLocaleDateString('en-CA', { timeZone: tz })

  // Agora na oficina: a visita aberta mais recente.
  const aberta = jos.find((j: any) => j.status !== 'delivered')
  const now = aberta ? { step: passoDe(aberta), waitingForYou: aberta.status === 'quote_sent', since: dia(aberta.received_at),
                         expected: aberta.estimated_delivery ? dia(aberta.estimated_delivery) : null } : null
  // Visitas entregues, com os serviços feitos (só o nome) e o resumo escrito para o cliente.
  const visits: any[] = []
  for (const j of jos.filter((x: any) => x.status === 'delivered')) {
    const feitos = [...new Set(servicos.filter((s: any) => s.job_order_id === j.id).map((s: any) => String(s.type_name)))]
    if (!feitos.length && !j.customer_summary) continue
    const emVigor = !!j.warranty_until && j.warranty_until >= hoje
    const pecasEmVigor = !!j.warranty_parts_until && j.warranty_parts_until >= hoje
    visits.push({ date: dia(j.delivered_at || j.received_at), km: j.km_exit ?? j.km_entry ?? null, services: feitos, summary: j.customer_summary || null,
                  warranty: emVigor || pecasEmVigor ? { laborUntil: emVigor ? j.warranty_until : null, laborKm: emVigor ? (j.warranty_km_until ?? null) : null,
                                                        partsUntil: pecasEmVigor ? j.warranty_parts_until : null } : null })
    if (visits.length >= 30) break
  }
  const kms = jos.map((j: any) => j.km_exit ?? j.km_entry).filter((k: any) => k != null).map(Number)
  // O que ficou por fazer: as recomendações por resolver, escritas para este cliente.
  const recs = await tx`
    select r.text, r.created_at from vehicle_recommendations r
    where r.tenant_id = ${tid} and r.vehicle_id = ${vehicleId} and r.customer_id in ${tx(todos)} and r.done_at is null order by r.created_at`
  const doCliente = !!v.next_service_customer_id && todos.includes(String(v.next_service_customer_id))
  let escrito: any = doCliente && (v.next_service_date || v.next_service_km != null || v.next_service_note)
    ? { date: v.next_service_date || null, km: v.next_service_km ?? null, note: v.next_service_note || null } : null
  // (v136) a previsão da próxima revisão. O que a oficina escreveu manda; mas o que foi escrito antes da última revisão
  // entregue já foi cumprido e deixa de aparecer. Com o carro na oficina não se prevê nada: a revisão pode estar a ser feita.
  let forecast: any = null
  if (await temM0108()) {
    const [x] = await tx`select v.next_service_set_at, t.customer_forecast_on from vehicles v join tenants t on t.id = v.tenant_id where v.id = ${vehicleId} and v.tenant_id = ${tid}`
    const h = await historiaDoCarro(tx, tid, vehicleId, todos, tz)
    if (escrito && jaCumprido(x?.next_service_set_at, h)) escrito = null
    if (x?.customer_forecast_on) {
      if (escrito) { if (escrito.km != null && !escrito.date) escrito.estimatedDate = chegadaAosKm(Number(escrito.km), h.leituras) }
      else if (!now) forecast = previsaoParaFora(prever(h.revisoes, h.leituras))
    }
  }
  return {
    tenant: { name: v.tenant_name, color: v.brand_primary || null, logoUrl: v.logo_url || null, phone: v.tenant_phone || null, address: v.tenant_address || null },
    vehicle: { plate: v.plate, brand: v.brand, model: v.model, year: v.year ?? null },
    today: hoje, now,
    lastKm: kms.length ? Math.max(...kms) : null,
    nextService: escrito, forecast,
    pending: recs.map((r: any) => ({ text: r.text, since: dia(r.created_at) })),
    visits,
    bookingRequestedAt: v.page_lead_at || null,
  }
}

export async function garageRoutes(app: FastifyInstance) {

  // ══ ROTAS PÚBLICAS (sem sessão) ══════════════════════════════
  // O código é a credencial. Resolve-se com a ligação directa (sem regras de oficina, só para este passo); tudo o
  // resto corre dentro da oficina da viatura. Uma oficina desligada, ou com a página do cliente desligada, responde
  // como se o código não existisse.
  const porCodigo = async (codigo: string): Promise<{ id: string; tenant_id: string } | null> => {
    if (!CODIGO.test(codigo) || !(await temM0107())) return null
    const [v] = await sql`
      select v.id, v.tenant_id from vehicles v join tenants t on t.id = v.tenant_id
      where v.share_token = ${codigo} and t.active and t.customer_page_on`
    return v ? { id: String(v.id), tenant_id: String(v.tenant_id) } : null
  }
  const NAO_HA = { error: 'Esta página não existe ou já não está disponível. Peça o link novo à oficina.' }

  app.get('/public/car/:token', { config: { rateLimit: { max: 120, timeWindow: '1 minute' } } }, async (req: any, reply) => {
    // «exemplo» é o carro de exemplo do site: uma fotografia da oficina de exemplo, e não dados ao vivo (ver demo.ts)
    if (req.params.token === 'exemplo') {
      const ex = await exemploDoSite('car')
      if (!ex) return reply.code(404).send(NAO_HA)
      reply.header('Cache-Control', 'no-store')
      return ex
    }
    const v = await porCodigo(String(req.params.token || ''))
    if (!v) return reply.code(404).send(NAO_HA)
    const pagina = await withTenant(v.tenant_id, (tx) => paginaDoCarro(tx, v.tenant_id, v.id))
    if (!pagina) return reply.code(404).send(NAO_HA)
    reply.header('Cache-Control', 'no-store')
    return pagina
  })

  // Pedido de marcação a partir da página do carro: cai nas Marcações da oficina, por tratar. Se o cliente repetir o
  // pedido enquanto o anterior está por tratar, actualiza-se esse (não se empilham marcações iguais).
  app.post('/public/car/:token/booking', { config: { rateLimit: { max: 6, timeWindow: '10 minutes' } } }, async (req: any, reply) => {
    const exemplo = req.params.token === 'exemplo'
    const v = exemplo ? null : await porCodigo(String(req.params.token || ''))
    if (exemplo ? !(await exemploDoSite('car')) : !v) return reply.code(404).send(NAO_HA)
    const b = z.object({
      name: z.string().trim().min(2).max(120),
      phone: z.string().trim().min(6).max(30).regex(/\d{6,}/),
      note: z.string().trim().max(500).nullable().optional(),
    }).safeParse({ ...(req.body || {}), phone: String((req.body || {}).phone || '').replace(/[^\d+]/g, '') })
    if (!b.success) return reply.code(400).send({ error: 'Escreva o seu nome e um telefone para a oficina lhe ligar.' })
    // no exemplo do site o pedido não vai para lado nenhum: o que o visitante escreveu não se guarda
    if (exemplo || !v) return reply.send({ ok: true, demo: true })
    return withTenant(v.tenant_id, async (tx) => {
      const [car] = await tx`select plate, brand, model, page_lead_id, share_customer_id from vehicles where id = ${v.id} and tenant_id = ${v.tenant_id}`
      const donos = await donosActuais(tx, v.tenant_id, v.id)
      if (!car?.share_customer_id || !donos.principal || !donos.todos.includes(String(car.share_customer_id))) return reply.code(404).send(NAO_HA)
      const nota = 'Pedido pela página do carro: quer marcar uma ida à oficina.' + (b.data.note ? ` Mensagem: ${b.data.note}` : '')
      let leadId: string | null = car.page_lead_id ?? null
      const [aberto] = leadId ? await tx`select id from quick_bookings where id = ${leadId} and tenant_id = ${v.tenant_id} and status = 'pending'` : []
      if (aberto) {
        await tx`update quick_bookings set customer_name = ${b.data.name}, customer_phone = ${b.data.phone}, note = ${nota}, updated_at = now()
                 where id = ${aberto.id} and tenant_id = ${v.tenant_id}`
      } else {
        const [novo] = await tx`
          insert into quick_bookings (tenant_id, customer_name, customer_phone, make, model, plate, note, status)
          values (${v.tenant_id}, ${b.data.name}, ${b.data.phone}, ${car.brand ?? null}, ${car.model ?? null}, ${car.plate ?? null}, ${nota}, 'pending')
          returning id`
        leadId = novo.id
      }
      await tx`update vehicles set page_lead_id = ${leadId}, page_lead_at = now() where id = ${v.id} and tenant_id = ${v.tenant_id}`
      // no registo de acções fica só a que marcação deu origem: o nome e o telefone de quem pede não vão para lá
      await audit(tx, v.tenant_id, null, 'garage.booking_request', 'vehicle', v.id, { lead: leadId })
      return reply.send({ ok: true })
    })
  })

  // ══ NA APLICAÇÃO ═════════════════════════════════════════════
  // A «Página do cliente» de um carro, vista a partir de uma visita: o link, o QR, o resumo, o próximo serviço, o
  // que ficou por fazer, e as sugestões (os serviços não feitos desta visita, que só passam para a página se alguém
  // os confirmar).
  app.get('/os/:joId/customer-page', { preHandler: [guard('reception:read')] }, async (req: any, reply) => {
    const { joId } = req.params
    if (!UUID.test(String(joId))) return reply.code(404).send({ error: 'Carro não encontrado' })
    if (!(await temM0107())) return { available: false, reason: 'migration', message: SEM_MIGRATION }
    const tid = req.user.tid
    const r = await withTenant(tid, async (tx) => {
      const p = await paginaDaVisita(tx, tid, joId)
      if (!p) return null
      if (p.motivo) return { p }
      const codigo = await codigoPara(tx, tid, p.vehicleId, p.donos)
      const [jo] = await tx`
        select jo.customer_summary, jo.status, v.plate, v.brand, v.model, v.share_rotated_at,
               (select v.page_lead_at from quick_bookings q where q.id = v.page_lead_id and q.tenant_id = v.tenant_id and q.status = 'pending') as page_lead_at,
               v.next_service_date::text as next_service_date, v.next_service_km, v.next_service_note, v.next_service_customer_id,
               t.name as tenant_name, t.country, t.phone as tenant_phone, t.logo_url, c.full_name as customer_name, c.phone as customer_phone, c.email as customer_email
        from job_orders jo join vehicles v on v.id = jo.vehicle_id join tenants t on t.id = jo.tenant_id join customers c on c.id = jo.customer_id
        where jo.id = ${joId} and jo.tenant_id = ${tid}`
      const recs = await tx`
        select r.id, r.text, r.created_at, r.done_at, (r.job_order_id = ${joId}) as desta_visita
        from vehicle_recommendations r
        where r.tenant_id = ${tid} and r.vehicle_id = ${p.vehicleId} and r.customer_id in ${tx(p.donos.todos)}
        order by (r.done_at is not null), r.created_at`
      const naoFeitos = await tx`select distinct type_name from job_services where tenant_id = ${tid} and job_order_id = ${joId} and status = 'not_done'`
      const porResolver = new Set(recs.filter((x: any) => !x.done_at).map((x: any) => String(x.text).trim().toLowerCase()))
      // (v136) a previsão da próxima revisão, como sugestão para quem escreve o próximo serviço
      let prev: any = null
      if (await temM0108()) {
        const [x] = await tx`select v.next_service_set_at, t.customer_forecast_on from vehicles v join tenants t on t.id = v.tenant_id where v.id = ${p.vehicleId} and v.tenant_id = ${tid}`
        const h = await historiaDoCarro(tx, tid, p.vehicleId, p.donos.todos, await fusoDe(tid), joId)
        prev = { forecast: previsaoParaFora(prever(h.revisoes, h.leituras)), on: !!x?.customer_forecast_on, cumprido: jaCumprido(x?.next_service_set_at, h), revisoes: h.revisoes.length }
      }
      return { p, codigo, jo, recs, prev, sugestoes: naoFeitos.map((x: any) => String(x.type_name)).filter((n: string) => !porResolver.has(n.trim().toLowerCase())) }
    })
    if (!r) return reply.code(404).send({ error: 'Carro não encontrado' })
    if (r.p.motivo) return { available: false, reason: r.p.motivo }
    const jo: any = r.jo
    const url = r.codigo ? ligacaoDoCarro(enderecoDaApp(req), r.codigo) : null
    const dele = !!jo.next_service_customer_id && r.p.donos.todos.includes(String(jo.next_service_customer_id))
    const podeEscrever = can(req.user.perms, 'reception:create')
    return {
      available: true, url, qr: url ? await qrEmDados(url) : null,
      tenantName: jo.tenant_name, vehicle: { plate: jo.plate, brand: jo.brand, model: jo.model }, delivered: jo.status === 'delivered',
      summary: jo.customer_summary || null,
      nextService: { date: dele ? (jo.next_service_date || null) : null, km: dele ? (jo.next_service_km ?? null) : null, note: dele ? (jo.next_service_note || null) : null,
                     // (v136) escrito antes da última revisão entregue: o cliente já não o vê
                     outdated: dele && !!(jo.next_service_date || jo.next_service_km != null || jo.next_service_note) && !!r.prev?.cumprido },
      // (v136) a previsão pela história do carro (uma sugestão), e se o cliente a vê quando não há próximo serviço escrito
      forecast: r.prev?.forecast || null, forecastOn: r.prev ? r.prev.on : null, revisions: r.prev ? r.prev.revisoes : null,
      recommendations: (r.recs || []).map((x: any) => ({ id: x.id, text: x.text, createdAt: x.created_at, done: !!x.done_at, doneAt: x.done_at, fromThisVisit: !!x.desta_visita })),
      suggestions: r.sugestoes || [],
      bookingRequestedAt: jo.page_lead_at || null, rotatedAt: jo.share_rotated_at || null,
      canEdit: podeEscrever, canRotate: can(req.user.perms, 'os:manage'),
      tenantPhone: jo.tenant_phone || null, tenantLogo: jo.logo_url || null, country: jo.country || null,
      // o contacto do cliente, para lhe enviar o link: só para quem atende clientes
      customer: podeEscrever ? { name: jo.customer_name || null, phone: jo.customer_phone || null, email: jo.customer_email || null } : null,
    }
  })

  // Escrever o resumo desta visita, o próximo serviço e linhas novas de «o que ficou por fazer».
  app.put('/os/:joId/customer-page', { preHandler: [guard('reception:create')] }, async (req: any, reply) => {
    const { joId } = req.params
    if (!UUID.test(String(joId))) return reply.code(404).send({ error: 'Carro não encontrado' })
    if (!(await temM0107())) return reply.code(503).send({ error: SEM_MIGRATION })
    const b = ParaOCliente.safeParse(req.body)
    if (!b.success) return reply.code(400).send({ error: ERRO_PARA_O_CLIENTE })
    const r = await withTenant(req.user.tid, async (tx) => {
      const [jo] = await tx`select 1 from job_orders where id = ${joId} and tenant_id = ${req.user.tid}`
      if (!jo) return 404
      const feito = await gravarParaOCliente(tx, req.user.tid, req.user.sub, joId, b.data)
      if (!feito) return 409
      await audit(tx, req.user.tid, req.user.sub, 'garage.update', 'job_order', joId, { campos: Object.keys(b.data) })
      return 200
    })
    if (r === 404) return reply.code(404).send({ error: 'Carro não encontrado' })
    if (r === 409) return reply.code(409).send({ error: 'Esta visita não tem página do cliente.' })
    return { ok: true }
  })

  // Dar uma recomendação por feita (sai da página do cliente), voltar a abri-la, ou corrigir o texto.
  app.patch('/recommendations/:id', { preHandler: [guard('reception:create')] }, async (req: any, reply) => {
    const { id } = req.params
    if (!UUID.test(String(id))) return reply.code(404).send({ error: 'Recomendação não encontrada' })
    if (!(await temM0107())) return reply.code(503).send({ error: SEM_MIGRATION })
    const b = z.object({ done: z.boolean().optional(), text: TEXTO_REC.optional() }).safeParse(req.body)
    if (!b.success || (b.data.done === undefined && b.data.text === undefined)) return reply.code(400).send({ error: 'Escreve a recomendação (2 a 200 letras), ou diz se está feita.' })
    const r = await withTenant(req.user.tid, async (tx) => {
      const [x] = await tx`select id from vehicle_recommendations where id = ${id} and tenant_id = ${req.user.tid}`
      if (!x) return null
      if (b.data.text !== undefined) await tx`update vehicle_recommendations set text = ${b.data.text} where id = ${id} and tenant_id = ${req.user.tid}`
      if (b.data.done === true) await tx`update vehicle_recommendations set done_at = coalesce(done_at, now()), done_by = coalesce(done_by, ${req.user.sub}) where id = ${id} and tenant_id = ${req.user.tid}`
      if (b.data.done === false) await tx`update vehicle_recommendations set done_at = null, done_by = null where id = ${id} and tenant_id = ${req.user.tid}`
      await audit(tx, req.user.tid, req.user.sub, 'garage.recommendation', 'vehicle_recommendation', id, { feito: b.data.done ?? null, texto: b.data.text !== undefined })
      return true
    })
    if (!r) return reply.code(404).send({ error: 'Recomendação não encontrada' })
    return { ok: true }
  })

  app.delete('/recommendations/:id', { preHandler: [guard('reception:create')] }, async (req: any, reply) => {
    const { id } = req.params
    if (!UUID.test(String(id))) return reply.code(404).send({ error: 'Recomendação não encontrada' })
    if (!(await temM0107())) return reply.code(503).send({ error: SEM_MIGRATION })
    const r = await withTenant(req.user.tid, async (tx) => {
      const [x] = await tx`delete from vehicle_recommendations where id = ${id} and tenant_id = ${req.user.tid} returning id`
      if (x) await audit(tx, req.user.tid, req.user.sub, 'garage.recommendation_delete', 'vehicle_recommendation', id, {})
      return !!x
    })
    if (!r) return reply.code(404).send({ error: 'Recomendação não encontrada' })
    return { ok: true }
  })

  // Trocar o link de um carro: o código antigo (e os QR já impressos) deixam de abrir. Serve quando um link foi
  // parar a quem não devia.
  app.post('/os/:joId/customer-page/rotate', { preHandler: [guard('os:manage')] }, async (req: any, reply) => {
    const { joId } = req.params
    if (!UUID.test(String(joId))) return reply.code(404).send({ error: 'Carro não encontrado' })
    if (!(await temM0107())) return reply.code(503).send({ error: SEM_MIGRATION })
    const tid = req.user.tid
    const r = await withTenant(tid, async (tx) => {
      const p = await paginaDaVisita(tx, tid, joId)
      if (!p) return 404
      if (p.motivo) return 409
      await codigoPara(tx, tid, p.vehicleId, p.donos, true)
      await audit(tx, tid, req.user.sub, 'garage.rotate', 'vehicle', p.vehicleId, {})
      return 200
    })
    if (r === 404) return reply.code(404).send({ error: 'Carro não encontrado' })
    if (r === 409) return reply.code(409).send({ error: 'Esta visita não tem página do cliente.' })
    return { ok: true }
  })
}
