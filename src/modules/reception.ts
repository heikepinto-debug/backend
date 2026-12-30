// ============================================================
// OFICINAHUB — Módulo M1: Recepção blindada
// Clientes · Viaturas · Job Orders · Fotos · Assinatura · Sync
// ============================================================
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { withTenant, temM0106, audit, can, supabase, BUCKET, sql, enderecoDaApp } from '../lib/core.js'
import { generateEntryPdf } from '../lib/pdf.js'
import { ParaOCliente, ERRO_PARA_O_CLIENTE, gravarParaOCliente } from './garage.js'
import { pagamentoDoCarro } from './os.js'
import { normPlaca, ligarSoltosAoCarro } from '../lib/placa.js'
import { expirarMarcacoes } from '../lib/marcacoes.js'
import { abrirOS, reabrirQC } from '../lib/fluxo.js'
import { devolverPecas } from '../lib/stock.js'
import { seHouverIdas } from './handover.js'

// Guard: exige permissão + módulo M1 activo
function guard(perm: string) {
  return async (req: any, reply: any) => {
    try { await req.jwtVerify() } catch { return reply.code(401).send({ error: 'Não autenticado' }) }
    if (!can(req.user.perms, perm))
      return reply.code(403).send({ error: 'Sem permissão', needed: perm })
    const [m] = await sql`
      select 1 from tenant_modules
      where tenant_id = ${req.user.tid} and module_code = 'M1' and active`
    if (!m) return reply.code(402).send({ error: 'Módulo M1 não activo neste plano' })
  }
}

// A unidade pode vir em falta: o assistente carrega-a ao abrir e, se esse pedido falhar (rede fraca), segue sem ela.
// Resolve-se no servidor (unidadeDaEntrada) em vez de recusar a entrada inteira (v125).
const UNIDADE = z.string().uuid().or(z.literal('')).nullable().optional()

// Uma hora mandada pela aplicação (ISO). Uma hora que não se consegue ler recusa a entrada com o nome do campo,
// em vez de rebentar na base de dados.
const QUANDO = z.string().max(40).refine(v => !isNaN(Date.parse(v)), 'data').nullable().optional()

const ReceptionSchema = z.object({
  offlineId: z.string().optional(),
  businessUnitId: UNIDADE,
  source: z.enum(['walkin','phone','whatsapp','website','app','manual']).default('walkin'),
  customer: z.object({
    id: z.string().uuid().optional(),          // cliente existente
    fullName: z.string().min(2).optional(),    // ou novo cliente
    phone: z.string().min(6).optional(),
    email: z.string().email().optional().or(z.literal('')),
    nif: z.string().optional(),
  }),
  vehicle: z.object({
    id: z.string().uuid().optional(),
    plate: z.string().min(3),
    brand: z.string().optional(),
    model: z.string().optional(),
    year: z.number().int().optional(),
    color: z.string().optional(),
    vin: z.string().optional(),               // identidade permanente do carro
  }),
  isNonRunner: z.boolean().default(false),    // entrou sem funcionar
  clientPresence: z.enum(['waits','leaves']).optional(),   // cliente espera/deixa (decidido à entrada)
  entryType: z.enum(['full','quick']).default('full'),     // rápida = sem 14 fotos nem checklist
  kmEntry: z.number().int().min(0).optional(),          // pode ficar pendente (bateria em baixo)
  entryPendingReason: z.string().min(3).optional(),    // porquê — obrigatório se o KM ficar por registar
  fuelLevel: z.number().int().min(0).max(8),
  reportedIssues: z.string().optional(),
  declaredValuables: z.string().min(1),        // obrigatório — mesmo "nenhum"
  checklist: z.record(z.boolean()).default({}),
  batteryReference: z.string().optional(),                  // referência da bateria
  systemsCheck: z.record(z.enum(['ok','fail','untested'])).default({}),  // verificação de sistemas
  wantsOldParts: z.boolean().optional(),                    // quer as peças antigas
  docsStatus: z.enum(['kept','client','none']).optional(),  // documentos do carro: ficaram connosco / cliente levou / não tem
  damageZones: z.array(z.object({
    id: z.string(),                 // liga à foto do dano (zone = 'damage-<id>')
    area: z.string(),               // ex: 'Porta esquerda', 'Jante diant. dir.'
    note: z.string().optional(),
  })).default([]),
  // Intenção do cliente: várias, livres, sem trancar sector.
  // O serviço "a sério" define-se depois no diagnóstico.
  intentions: z.array(z.string().min(1)).default([]),   // ex: ['Barulho na frente'] — pode vir vazio se há serviço escolhido (v123)
  services: z.array(z.object({                     // serviços escolhidos (um ou vários)
    // sem tipo quando é um serviço sugerido e aceite na entrada («acompanhamento»): a aplicação manda-o a nulo.
    // Até ao v125 o servidor exigia aqui um tipo e recusava a entrada inteira com «Dados incompletos».
    serviceTypeId: z.string().uuid().nullable().optional(),
    typeName: z.string().min(1),
    notes: z.string().nullable().optional(),
  })).default([]),
  serviceDescription: z.string().optional(),        // notas gerais adicionais
  priority: z.enum(['normal','urgent']).default('normal'),
  estimatedDelivery: z.string().optional(),
  bookingDate: z.string().optional(),               // marcação do cliente (opcional)
  // (v134) Uma oficina sem termos em vigor não tem versão nenhuma para o cliente aceitar: a aplicação manda nulo.
  termsVersion: z.string().max(20).nullable().optional(),
  termsAcceptedAt: QUANDO,
  // O que o cliente autorizou na assinatura, à parte dos termos: a hora de cada visto.
  diagnosisAuthorizedAt: QUANDO,
  dataConsentAt: QUANDO,
  specialNoticeVersion: z.string().max(20).nullable().optional(),      // nulo quando o aviso mostrado foi o texto de reserva
  specialNoticeAcceptedAt: QUANDO,
})

// ── Dizer o que o servidor não aceitou (v125) ─────────────────
// «Dados incompletos», sozinho, não ajuda quem está à frente do cliente nem quem olha para a fila do
// telemóvel: diz-se que campo é. O texto continua a começar por «Dados incompletos».
const NOME_DO_CAMPO: Record<string, string> = {
  businessUnitId: 'a unidade da oficina', customer: 'o cliente (nome e telemóvel)', vehicle: 'a viatura (matrícula, ano)',
  kmEntry: 'os quilómetros (um número inteiro, sem pontos nem vírgulas)', entryPendingReason: 'o motivo de o km ficar por registar',
  fuelLevel: 'o combustível', declaredValuables: 'os objectos declarados pelo cliente', checklist: 'os itens entregues',
  systemsCheck: 'a verificação de sistemas', docsStatus: 'os documentos do carro', damageZones: 'os danos',
  intentions: 'o que o cliente relatou', services: 'os serviços escolhidos', serviceDescription: 'as notas do serviço',
  clientPresence: 'se o cliente espera ou deixa o carro', entryType: 'o tipo de entrada', wantsOldParts: 'as peças antigas',
  batteryReference: 'a referência da bateria', bookingDate: 'a data da marcação', termsVersion: 'os termos', termsAcceptedAt: 'os termos',
  diagnosisAuthorizedAt: 'a autorização do diagnóstico', dataConsentAt: 'o consentimento dos dados',
  specialNoticeVersion: 'o aviso de serviço especial', specialNoticeAcceptedAt: 'o aviso de serviço especial',
  source: 'a origem da entrada', priority: 'a prioridade', estimatedDelivery: 'a data prevista', isNonRunner: 'se o carro entrou sem funcionar',
}
// Dentro do cliente e da viatura diz-se qual é o campo: «o email do cliente» ajuda mais do que «o cliente».
const NOME_DO_SUBCAMPO: Record<string, string> = {
  'customer.fullName': 'o nome do cliente', 'customer.phone': 'o telemóvel do cliente', 'customer.email': 'o email do cliente',
  'vehicle.plate': 'a matrícula', 'vehicle.year': 'o ano da viatura',
}
export function explicaRecusa(err: z.ZodError): { texto: string; campos: string[] } {
  const campos: string[] = [], nomes: string[] = []
  for (const i of err.issues) {
    const k = String(i.path[0] ?? '')
    if (!k) continue
    if (!campos.includes(k)) campos.push(k)
    const nome = NOME_DO_SUBCAMPO[`${k}.${String(i.path[1] ?? '')}`] || NOME_DO_CAMPO[k] || k
    if (!nomes.includes(nome)) nomes.push(nome)
  }
  return { texto: nomes.length ? `Dados incompletos: ${nomes.join('; ')}.` : 'Dados incompletos: o pedido chegou mal formado.', campos }
}

// A unidade da oficina de uma entrada (v125). Tem de ser desta oficina. Se não veio (ou não é daqui), é a
// primeira unidade activa por nome — a mesma que o assistente escolhe quando a consegue carregar.
async function unidadeDaEntrada(tx: any, tid: string, pedida?: string | null): Promise<string | null> {
  if (pedida) {
    const [u] = await tx`select id from business_units where id = ${pedida} and tenant_id = ${tid}`
    if (u) return u.id
  }
  const [primeira] = await tx`select id from business_units where tenant_id = ${tid} and active order by name limit 1`
  return primeira?.id ?? null
}
const SEM_UNIDADE = { error: 'Dados incompletos: a unidade da oficina.', fields: ['businessUnitId'] }

// (v134) Os termos que o cliente aceitou. Só se grava uma versão que exista nesta oficina e que tenha estado em
// vigor: até aqui a aplicação mandava «1.0» quando a oficina não tinha termos nenhuns, e a entrada ficava a dizer
// que o cliente tinha aceitado uma versão que não existia.
async function termosAceites(tx: any, tid: string, versao?: string | null, quando?: string | null): Promise<{ versao: string | null; quando: string | null }> {
  if (!versao) return { versao: null, quando: null }
  const [t] = await tx`select 1 from terms_versions where tenant_id = ${tid} and kind = 'geral' and version = ${versao} and activated_at is not null limit 1`
  return t ? { versao, quando: quando || new Date().toISOString() } : { versao: null, quando: null }
}
// (v134) O resto da assinatura: autorização do diagnóstico, consentimento dos dados e aviso de serviço especial.
// As colunas chegam com a migration 0106; sem ela, a entrada grava-se como até aqui.
async function gravarAssinatura(tx: any, tid: string, joId: string, d: any) {
  if (!(await temM0106())) return
  let avisoVersao: string | null = null
  if (d.specialNoticeAcceptedAt && d.specialNoticeVersion) {
    const [a] = await tx`select 1 from terms_versions where tenant_id = ${tid} and kind = 'servico_especial' and version = ${d.specialNoticeVersion} and activated_at is not null limit 1`
    if (a) avisoVersao = d.specialNoticeVersion
  }
  await tx`update job_orders set diagnosis_authorized_at = ${d.diagnosisAuthorizedAt ?? null}, data_consent_at = ${d.dataConsentAt ?? null},
           special_notice_version = ${avisoVersao}, special_notice_accepted_at = ${d.specialNoticeAcceptedAt ?? null}
           where id = ${joId} and tenant_id = ${tid}`
}

// Rascunho: só cliente + viatura são obrigatórios; o resto é livre.
const DraftSchema = z.object({
  draftId: z.string().uuid().optional(),            // se existe, actualiza
  businessUnitId: UNIDADE,
  source: z.enum(['walkin','phone','whatsapp','website','app','manual']).default('walkin'),
  customer: z.object({
    id: z.string().uuid().optional(),
    fullName: z.string().min(2).optional(),
    phone: z.string().min(6).optional(),
    email: z.string().email().optional().or(z.literal('')),
    nif: z.string().optional(),
  }),
  vehicle: z.object({
    id: z.string().uuid().optional(),
    plate: z.string().min(3),
    brand: z.string().optional(),
    model: z.string().optional(),
    year: z.number().int().optional(),
    color: z.string().optional(),
    vin: z.string().optional(),               // identidade permanente do carro
  }),
  isNonRunner: z.boolean().default(false),    // entrou sem funcionar
  clientPresence: z.enum(['waits','leaves']).optional(),   // cliente espera/deixa (decidido à entrada)
  entryPendingReason: z.string().min(3).optional(),   // km/painel por registar
  kmEntry: z.number().int().min(0).optional(),
  fuelLevel: z.number().int().min(0).max(8).optional(),
  declaredValuables: z.string().optional(),
  checklist: z.record(z.boolean()).default({}),
  batteryReference: z.string().optional(),
  systemsCheck: z.record(z.enum(['ok','fail','untested'])).default({}),
  wantsOldParts: z.boolean().optional(),
  docsStatus: z.enum(['kept','client','none']).optional(),
  damageZones: z.array(z.object({
    id: z.string(), area: z.string(), note: z.string().optional(),
  })).default([]),
  intentions: z.array(z.string()).default([]),
  services: z.array(z.object({
    serviceTypeId: z.string().uuid().nullable().optional(),      // sem tipo: serviço sugerido e aceite na entrada (v125)
    typeName: z.string().min(1),
    notes: z.string().nullable().optional(),
  })).default([]),
  serviceDescription: z.string().optional(),
  bookingDate: z.string().optional(),
})

// Normaliza a matrícula para comparação: só letras e números, maiúsculas.
// ABC-123-MP, ABC 123 MP e abc123mp são o mesmo carro. Espelha a coluna
// gerada plate_norm (migration 0023) — se uma mudar, muda a outra.
const normPlate = normPlaca      // (v126) uma só regra para todas as matrículas: lib/placa.ts

// Sincroniza os serviços de uma entrada. Copia o nome do tipo no momento
// (type_name) para o histórico não mudar se o tipo for renomeado depois.
// Recria a lista — usado ao criar e ao actualizar rascunho.
async function syncJobServices(tx: any, tenantId: string, joId: string, userId: string, services: any[]) {
  await devolverPecas(tx, tenantId, { joId }, userId, 'Serviços da entrada refeitos')      // (v127) peças do stock não se perdem com os serviços
  await tx`delete from job_services where job_order_id = ${joId}`
  for (const s of (services || [])) {
    await tx`
      insert into job_services (tenant_id, job_order_id, service_type_id, type_name, notes, created_by)
      values (${tenantId}, ${joId}, ${s.serviceTypeId || null}, ${s.typeName}, ${s.notes || null}, ${userId})`
  }
}

export async function receptionRoutes(app: FastifyInstance) {

  // ── CLIENTES ────────────────────────────────────────────────
  app.get('/customers/search', { preHandler: [guard('customer:read')] }, async (req: any) => {
    const q = String((req.query as any).q || '').trim()
    if (q.length < 2) return { data: [] }
    return withTenant(req.user.tid, async (tx) => {
      const rows = await tx`
        select id, full_name, phone, email,
          (select count(*) from job_orders jo where jo.customer_id = c.id) as visits
        from customers c
        where unaccent(full_name) ilike unaccent(${'%' + q + '%'}) or phone ilike ${'%' + q + '%'}
        order by full_name limit 10`
      return { data: rows }
    })
  })

  // ── VIATURAS de um cliente (atalho p/ cliente recorrente) ──
  app.get('/customers/:customerId/vehicles', { preHandler: [guard('customer:read')] },
    async (req: any) => {
      const { customerId } = req.params
      return withTenant(req.user.tid, async (tx) => {
        // Com a última entrega de cada carro e a garantia que ficou registada nela:
        // é o que deixa avisar, logo na entrada, se o carro volta dentro da garantia.
        const rows = await tx`
          select v.id, v.plate, v.brand, v.model, v.year, v.color,
            (select max(jo.received_at) from job_orders jo where jo.vehicle_id = v.id) as last_visit,
            lv.id as last_jo_id, lv.number as last_number, lv.delivered_at as last_delivered_at,
            lv.warranty_until::text as warranty_until, lv.warranty_km_until
          from vehicles v
          left join lateral (
            select jo.id, jo.number, jo.delivered_at, jo.warranty_until, jo.warranty_km_until
            from job_orders jo
            where jo.vehicle_id = v.id and jo.tenant_id = ${req.user.tid} and jo.status = 'delivered' and jo.delivered_at is not null
            order by jo.delivered_at desc limit 1
          ) lv on true
          where v.customer_id = ${customerId}
          order by last_visit desc nulls last`
        return { data: rows }
      })
    })

  // ── JOB ORDER: criação completa da recepção blindada ───────
  app.post('/receptions', { preHandler: [guard('reception:create')] }, async (req: any, reply) => {
    const body = ReceptionSchema.safeParse(req.body)
    if (!body.success) {
      const r = explicaRecusa(body.error)
      return reply.code(400).send({ error: r.texto, fields: r.campos, details: body.error.flatten() })
    }
    const d = body.data
    // tem de se saber ao que o carro vem: um serviço escolhido, ou o que o cliente relatou
    if (!d.services.length && !d.intentions.length)
      return reply.code(400).send({ error: 'Escolhe pelo menos um tipo de serviço, ou escreve o que o cliente relatou.' })

    return withTenant(req.user.tid, async (tx) => {
      // Idempotência offline: se offlineId já existe, devolve a JO existente
      if (d.offlineId) {
        const [existing] = await tx`
          select id, number from job_orders where offline_id = ${d.offlineId} and tenant_id = ${req.user.tid}`
        if (existing) return reply.send({ id: existing.id, number: existing.number, duplicate: true })
      }

      const termos = await termosAceites(tx, req.user.tid, d.termsVersion, d.termsAcceptedAt)

      // Finalizar um rascunho existente? (mantém o mesmo registo e número)
      const draftId = (req.body as any).draftId as string | undefined
      // O mesmo pedido outra vez (a resposta do primeiro perdeu-se pelo caminho): o rascunho já foi finalizado.
      // Devolve-se esse carro em vez de se criar outro igual (v125).
      if (draftId && /^[0-9a-f-]{36}$/i.test(draftId)) {
        const [ja] = await tx`select id, number, status from job_orders where id = ${draftId} and tenant_id = ${req.user.tid}`
        if (ja && ja.status !== 'draft' && ja.status !== 'cancelled') return reply.send({ id: ja.id, number: ja.number, duplicate: true })
      }
      const unidade = await unidadeDaEntrada(tx, req.user.tid, d.businessUnitId)
      if (!unidade) return reply.code(400).send(SEM_UNIDADE)

      // Cliente: usar existente ou criar
      let customerId = d.customer.id
      if (!customerId) {
        if (!d.customer.fullName || !d.customer.phone)
          return reply.code(400).send({ error: 'Nome e telemóvel do cliente são obrigatórios' })
        const [c] = await tx`
          insert into customers (tenant_id, full_name, phone, email, nif, created_by)
          values (${req.user.tid}, ${d.customer.fullName}, ${d.customer.phone},
                  ${d.customer.email || null}, ${d.customer.nif || null}, ${req.user.sub})
          returning id`
        customerId = c.id
      }
      if (!customerId) return reply.code(400).send({ error: 'Cliente inválido' })

      // Viatura: usar existente, encontrar por matrícula, ou criar
      let vehicleId = d.vehicle.id
      if (!vehicleId) {
        const plate = d.vehicle.plate.toUpperCase().trim()
        // Procura pelo formato normalizado: o mesmo carro escrito com ou sem
        // hífens é o mesmo carro, e tem de cair na mesma ficha.
        const [existente] = await tx`
          select id from vehicles
          where tenant_id = ${req.user.tid} and plate_norm = ${normPlate(plate)}
          limit 1`
        if (existente) {
          await tx`
            update vehicles set customer_id = ${customerId},
              vin = coalesce(${d.vehicle.vin || null}, vin),
              brand = coalesce(brand, ${d.vehicle.brand || null}),
              model = coalesce(model, ${d.vehicle.model || null}),
              color = coalesce(color, ${d.vehicle.color || null})
            where id = ${existente.id}`
          vehicleId = existente.id
        } else {
          const [v] = await tx`
            insert into vehicles (tenant_id, customer_id, plate, brand, model, year, color, vin)
            values (${req.user.tid}, ${customerId}, ${plate},
                    ${d.vehicle.brand || null}, ${d.vehicle.model || null},
                    ${d.vehicle.year || null}, ${d.vehicle.color || null},
                    ${d.vehicle.vin || null})
            on conflict (tenant_id, plate) do update set customer_id = ${customerId},
              vin = coalesce(excluded.vin, vehicles.vin)
            returning id`
          vehicleId = v.id
        }
      }
      if (!vehicleId) return reply.code(400).send({ error: 'Viatura inválida' })

      // Caso A: finalizar um rascunho existente → actualiza e sela
      if (draftId) {
        const [existing] = await tx`
          select id, number, status from job_orders where id = ${draftId} and tenant_id = ${req.user.tid}`
        if (existing && existing.status === 'draft') {
          // km_entry a nulo quando os quilómetros ficam por registar: sem o «?? null» o servidor dava erro 500 (até ao v125)
          const [jo] = await tx`
            update job_orders set
              business_unit_id = ${unidade}, customer_id = ${customerId}, vehicle_id = ${vehicleId},
              status = 'awaiting_diagnosis', source = ${d.source},
              km_entry = ${d.kmEntry ?? null}, fuel_level = ${d.fuelLevel},
              offline_id = coalesce(offline_id, ${d.offlineId || null}),
              declared_valuables = ${d.declaredValuables},
              checklist = ${JSON.stringify(d.checklist)}, damage_zones = ${JSON.stringify(d.damageZones)},
              battery_reference = ${d.batteryReference || null}, systems_check = ${JSON.stringify(d.systemsCheck)},
              wants_old_parts = ${d.wantsOldParts ?? null}, docs_status = ${d.docsStatus ?? null},
              is_non_runner = ${d.isNonRunner},
              non_runner_accepted_at = ${d.isNonRunner ? new Date().toISOString() : null},
              entry_pending_reason = ${d.entryPendingReason || null},
              client_presence = ${d.clientPresence || null},
              intentions = ${JSON.stringify(d.intentions)}, service_description = ${d.serviceDescription || null},
              priority = ${d.priority}, booking_date = ${d.bookingDate || null},
              received_by = ${req.user.sub}, received_at = now(),
              terms_version = ${termos.versao}, terms_accepted_at = ${termos.quando},
              updated_at = now()
            where id = ${draftId}
            returning id, number, draft_created_by`
          await gravarAssinatura(tx, req.user.tid, jo.id, d)
          await syncJobServices(tx, req.user.tid, jo.id, req.user.sub, d.services)
          await audit(tx, req.user.tid, req.user.sub, 'reception.finalize_draft', 'job_order', jo.id, {
            number: jo.number, started_by: jo.draft_created_by, finalized_by: req.user.sub,
          })
          // (v126) O que já foi lançado com a matrícula deste carro (um sinal, por exemplo) passa a ser dele.
          await ligarSoltosAoCarro(tx, req.user.tid, jo.id)
          // (v126) Um carro só com serviços directos vai direito ao orçamento também quando a entrada nasce de um
          // rascunho ou de uma marcação. Desde o v123 isto só acontecia nas entradas feitas de raiz.
          const directoA = await abrirOS(tx, req.user.tid, jo.id, req.user.sub, { soDirecto: true })
          return reply.code(201).send({ id: jo.id, number: jo.number, status: directoA || 'awaiting_diagnosis' })
        }
      }

      // Caso B: nova entrada de raiz
      const [{ next_jo_number: number }] = await tx`
        select next_jo_number(${req.user.tid})`

      const [jo] = await tx`
        insert into job_orders (
          tenant_id, business_unit_id, number, customer_id, vehicle_id,
          status, source, km_entry, fuel_level, reported_issues,
          declared_valuables, checklist, damage_zones,
          battery_reference, systems_check, wants_old_parts, docs_status,
          intentions, service_description, priority, estimated_delivery,
          booking_date, received_by, offline_id, terms_version, terms_accepted_at,
          is_non_runner, non_runner_accepted_at, entry_pending_reason, client_presence, entry_type
        ) values (
          ${req.user.tid}, ${unidade}, ${number}, ${customerId}, ${vehicleId},
          'awaiting_diagnosis', ${d.source ?? 'walkin'}, ${d.kmEntry ?? null}, ${d.fuelLevel ?? null},
          ${d.reportedIssues || null}, ${d.declaredValuables ?? ''},
          ${JSON.stringify(d.checklist ?? {})}, ${JSON.stringify(d.damageZones ?? [])},
          ${d.batteryReference || null}, ${JSON.stringify(d.systemsCheck ?? {})}, ${d.wantsOldParts ?? null}, ${d.docsStatus ?? null},
          ${JSON.stringify(d.intentions ?? [])}, ${d.serviceDescription || null}, ${d.priority ?? 'normal'},
          ${d.estimatedDelivery || null}, ${d.bookingDate || null}, ${req.user.sub}, ${d.offlineId || null},
          ${termos.versao}, ${termos.quando},
          ${d.isNonRunner ?? false}, ${d.isNonRunner ? new Date().toISOString() : null},
          ${d.entryPendingReason || null}, ${d.clientPresence || null}, ${d.entryType ?? 'full'}
        ) returning id, number`

      await gravarAssinatura(tx, req.user.tid, jo.id, d)
      await syncJobServices(tx, req.user.tid, jo.id, req.user.sub, d.services)

      await audit(tx, req.user.tid, req.user.sub, 'reception.create', 'job_order', jo.id, {
        number: jo.number, source: d.source, km: d.kmEntry,
      })
      // Um carro que vem só para serviços directos (um remap, por exemplo) não espera por diagnóstico:
      // vai já para o orçamento (v123). Os outros ficam à espera de quem os diagnostica, como sempre.
      // (v126) O que já foi lançado com a matrícula deste carro (um sinal, por exemplo) passa a ser dele.
      await ligarSoltosAoCarro(tx, req.user.tid, jo.id)
      const directo = await abrirOS(tx, req.user.tid, jo.id, req.user.sub, { soDirecto: true })

      return reply.code(201).send({ id: jo.id, number: jo.number, status: directo || 'awaiting_diagnosis' })
    })
  })

  // ── GUARDAR RASCUNHO (cliente+viatura mínimo; resto livre) ──
  app.post('/receptions/draft', { preHandler: [guard('reception:create')] }, async (req: any, reply) => {
    const body = DraftSchema.safeParse(req.body)
    if (!body.success) {
      // «Cliente e viatura são o mínimo» só quando é isso que falta; senão diz-se o campo (v125)
      const r = explicaRecusa(body.error)
      const minimo = r.campos.some(c => c === 'customer' || c === 'vehicle')
      return reply.code(400).send({ error: minimo ? 'Cliente e viatura são o mínimo para guardar' : r.texto, fields: r.campos, details: body.error.flatten() })
    }
    const d = body.data
    return withTenant(req.user.tid, async (tx) => {
      const unidade = await unidadeDaEntrada(tx, req.user.tid, d.businessUnitId)
      if (!unidade) return reply.code(400).send(SEM_UNIDADE)
      // Cliente
      let customerId = d.customer.id
      if (!customerId) {
        if (!d.customer.fullName || !d.customer.phone)
          return reply.code(400).send({ error: 'Nome e telemóvel do cliente são obrigatórios' })
        const [c] = await tx`
          insert into customers (tenant_id, full_name, phone, email, created_by)
          values (${req.user.tid}, ${d.customer.fullName}, ${d.customer.phone}, ${d.customer.email || null}, ${req.user.sub})
          returning id`
        customerId = c.id
      }
      // Viatura
      let vehicleId = d.vehicle.id
      if (!vehicleId) {
        const plate = d.vehicle.plate.toUpperCase().trim()
        const [existente] = await tx`
          select id from vehicles
          where tenant_id = ${req.user.tid} and plate_norm = ${normPlate(plate)}
          limit 1`
        if (existente) {
          await tx`update vehicles set customer_id = ${customerId},
            vin = coalesce(${d.vehicle.vin || null}, vin) where id = ${existente.id}`
          vehicleId = existente.id
        } else {
          const [v] = await tx`
            insert into vehicles (tenant_id, customer_id, plate, brand, model, year, vin)
            values (${req.user.tid}, ${customerId}, ${plate}, ${d.vehicle.brand || null}, ${d.vehicle.model || null}, ${d.vehicle.year || null}, ${d.vehicle.vin || null})
            on conflict (tenant_id, plate) do update set customer_id = ${customerId},
              vin = coalesce(excluded.vin, vehicles.vin)
            returning id`
          vehicleId = v.id
        }
      }

      // Actualiza rascunho existente ou cria novo
      if (d.draftId) {
        const [existing] = await tx`
          select id, number, status, booking_status,
                 (booking_date is distinct from ${d.bookingDate || null}::timestamptz) as mudou_data
          from job_orders where id = ${d.draftId} and tenant_id = ${req.user.tid}`
        if (existing && existing.status === 'draft') {
          await tx`
            update job_orders set
              business_unit_id = ${unidade}, customer_id = ${customerId}, vehicle_id = ${vehicleId},
              source = ${d.source}, km_entry = ${d.kmEntry ?? null}, fuel_level = ${d.fuelLevel ?? 4},
              declared_valuables = ${d.declaredValuables || ''},
              checklist = ${JSON.stringify(d.checklist)}, damage_zones = ${JSON.stringify(d.damageZones)},
              battery_reference = ${d.batteryReference || null}, systems_check = ${JSON.stringify(d.systemsCheck)},
              wants_old_parts = ${d.wantsOldParts ?? null}, docs_status = ${d.docsStatus ?? null},
              is_non_runner = ${d.isNonRunner ?? false},
              entry_pending_reason = ${d.entryPendingReason || null},
              client_presence = ${d.clientPresence || null},
              intentions = ${JSON.stringify(d.intentions)}, service_description = ${d.serviceDescription || null},
              booking_date = ${d.bookingDate || null}, updated_at = now()
            where id = ${d.draftId}`
          // Uma marcação cancelada ou expirada volta a contar quando a ficha é guardada com outra data (v122).
          if (d.bookingDate && existing.booking_status === 'cancelled' && existing.mudou_data)
            await tx`update job_orders set booking_status = 'scheduled', cancel_reason = null, cancel_reason_note = null,
                     cancelled_by = null, cancelled_at = null where id = ${existing.id} and tenant_id = ${req.user.tid}`
          await syncJobServices(tx, req.user.tid, existing.id, req.user.sub, d.services)
          return reply.send({ id: existing.id, number: existing.number, draft: true })
        }
      }
      const [{ next_jo_number: number }] = await tx`select next_jo_number(${req.user.tid})`
      const [jo] = await tx`
        insert into job_orders (
          tenant_id, business_unit_id, number, customer_id, vehicle_id, status, source,
          km_entry, fuel_level, declared_valuables, checklist, damage_zones,
          battery_reference, systems_check, wants_old_parts, docs_status,
          is_non_runner, entry_pending_reason, client_presence,
          intentions, service_description, booking_date, draft_created_by, draft_created_at
        ) values (
          ${req.user.tid}, ${unidade}, ${number}, ${customerId}, ${vehicleId}, 'draft', ${d.source},
          ${d.kmEntry ?? null}, ${d.fuelLevel ?? 4}, ${d.declaredValuables || ''},
          ${JSON.stringify(d.checklist)}, ${JSON.stringify(d.damageZones)},
          ${d.batteryReference || null}, ${JSON.stringify(d.systemsCheck)}, ${d.wantsOldParts ?? null}, ${d.docsStatus ?? null},
          ${d.isNonRunner ?? false}, ${d.entryPendingReason || null}, ${d.clientPresence || null},
          ${JSON.stringify(d.intentions)}, ${d.serviceDescription || null}, ${d.bookingDate || null},
          ${req.user.sub}, now()
        ) returning id, number`
      if (d.bookingDate) await tx`update job_orders set booking_status = 'scheduled' where id = ${jo.id} and tenant_id = ${req.user.tid}`
      await syncJobServices(tx, req.user.tid, jo.id, req.user.sub, d.services)
      await audit(tx, req.user.tid, req.user.sub, 'reception.draft_save', 'job_order', jo.id, { number: jo.number })
      return reply.send({ id: jo.id, number: jo.number, draft: true })
    })
  })

  // ── CARREGAR RASCUNHO para retomar ──────────────────────────
  app.get('/receptions/:joId/draft', { preHandler: [guard('reception:read')] }, async (req: any, reply) => {
    const { joId } = req.params
    return withTenant(req.user.tid, async (tx) => {
      const [jo] = await tx`
        select j.*, c.id as customer_id, c.full_name as customer_name, c.phone as customer_phone, c.email as customer_email,
          v.id as vehicle_id, v.plate, v.brand, v.model, v.year
        from job_orders j
        join customers c on c.id = j.customer_id
        join vehicles v on v.id = j.vehicle_id
        where j.id = ${joId}`
      if (!jo) return reply.code(404).send({ error: 'Rascunho não encontrado' })

      const servicos = await tx`
        select service_type_id, type_name, notes from job_services
        where job_order_id = ${joId} order by created_at`

      // Fotos já carregadas neste rascunho. Sem isto, quem retoma não sabe
      // o que já fez e volta a fotografar tudo (ou perde o trabalho todo).
      const photos = await tx`
        select id, zone, storage_path, is_required from reception_photos
        where job_order_id = ${joId}`
      const comUrl = await Promise.all(photos.map(async (p: any) => {
        const { data } = await supabase.storage.from(BUCKET).createSignedUrl(p.storage_path, 3600)
        return { id: p.id, zone: p.zone, isRequired: p.is_required, url: data?.signedUrl || null }
      }))
      return reply.send({ data: jo, photos: comUrl, servicos })
    })
  })

  // ── ENTREGA — com QC obrigatório e assinatura opcional ─────
  // Fecha o ciclo: não entrega sem QC aprovado; a assinatura do
  // cliente é opcional (nem sempre é o dono que levanta o carro).
  app.post('/receptions/:joId/deliver', { preHandler: [guard('reception:create')] }, async (req: any, reply) => {
    const { joId } = req.params
    const body = z.object({
      signatureBase64: z.string().min(100).nullable().optional(),  // opcional
      receiverName: z.string().max(160).nullable().optional(),     // quem levantou, se não o dono
      kmExit: z.number().int().min(0).max(3_000_000).nullable().optional(),   // quilómetros à saída (a garantia conta daqui)
      today: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),            // o dia de hoje no relógio da oficina
      forCustomer: z.unknown().optional(),                                  // (v135) o que a oficina escreve para a página do cliente
    }).safeParse(req.body || {})
    if (!body.success) return reply.code(400).send({ error: 'Dados inválidos. Confirma os quilómetros.' })
    // O bloco «Para o cliente» é opcional. Se vier mal escrito, não se entrega nada: corrige-se primeiro.
    const paraCliente = body.data.forCustomer == null ? null : ParaOCliente.safeParse(body.data.forCustomer)
    if (paraCliente && !paraCliente.success) return reply.code(400).send({ error: ERRO_PARA_O_CLIENTE })
    // O dia da entrega é o da oficina (o servidor conta em UTC); aceita-se um dia de diferença, não mais.
    const agoraUtc = new Date().toISOString().slice(0, 10)
    const perto = (dia: string) => Math.abs(Date.parse(dia) - Date.parse(agoraUtc)) <= 86400000
    const dia = body.data.today && perto(body.data.today) ? body.data.today : agoraUtc

    // Barreira: QC aprovado é obrigatório.
    const bloqueio = await withTenant(req.user.tid, async (tx) => {
      const [jo] = await tx`select status from job_orders where id = ${joId} and tenant_id = ${req.user.tid}`
      if (!jo) return { code: 404, error: 'Entrada não encontrada' }
      // Entregar duas vezes mudaria a data da entrega e, com ela, a garantia.
      if (jo.status === 'delivered') return { code: 409, error: 'Este carro já foi entregue.' }
      const [qc] = await tx`select status from qc_checks where job_order_id = ${joId} and tenant_id = ${req.user.tid}`
      if (!qc || qc.status !== 'approved') return { code: 409, error: 'Não pode entregar sem o controlo de qualidade aprovado.', needsQc: true }
      // Barreira (v122): o cliente paga antes de levar o carro, a menos que o dono autorize a entrega sem pagamento.
      const pg = await pagamentoDoCarro(tx, req.user.tid, joId)
      if (pg && !pg.podeSair) return { code: 409, needsPayment: true,
        error: 'Falta confirmar o pagamento do cliente. Sem pagamento, o carro só sai com autorização do dono.' }
      return null
    })
    if (bloqueio) return reply.code(bloqueio.code).send(bloqueio)

    // Assinatura, se veio.
    let sigPath: string | null = null
    if (body.data.signatureBase64) {
      sigPath = `${req.user.tid}/${joId}/delivery-signature-${Date.now()}.png`
      const buffer = Buffer.from(body.data.signatureBase64, 'base64')
      const { error } = await supabase.storage.from(BUCKET).upload(sigPath, buffer, { contentType: 'image/png' })
      if (error) return reply.code(500).send({ error: 'Falha ao guardar assinatura' })
    }

    return withTenant(req.user.tid, async (tx) => {
      // Garantia: fica gravada na entrega, com os prazos que a oficina tem hoje.
      // Mão-de-obra: N dias ou N km depois da entrega, o que vier primeiro.
      const [cfg] = await tx`select warranty_labor_days as d, warranty_labor_km as k, warranty_parts_months as m from tenants where id = ${req.user.tid}`
      const [atual] = await tx`select km_entry from job_orders where id = ${joId} and tenant_id = ${req.user.tid}`
      const kmExit = body.data.kmExit ?? null
      const kmBase = kmExit ?? (atual?.km_entry ?? null)
      const dias = Number(cfg?.d) > 0 ? Number(cfg.d) : null
      const kms = dias && Number(cfg?.k) > 0 ? Number(cfg.k) : null
      const meses = Number(cfg?.m) > 0 ? Number(cfg.m) : null
      const [w] = await tx`update job_orders set
        status = 'delivered',
        delivered_at = now(),
        delivered_by = ${req.user.sub},
        delivery_signature_url = ${sigPath},
        delivery_receiver_name = ${body.data.receiverName ?? null},
        km_exit = ${kmExit},
        warranty_until = ${dias}::int + ${dia}::date,
        warranty_km_until = ${kms != null && kmBase != null ? kmBase + kms : null},
        warranty_parts_until = (${dia}::date + make_interval(months => ${meses}::int))::date,
        updated_at = now()
        where id = ${joId}
        returning warranty_until::text as until, warranty_km_until as km_until, warranty_parts_until::text as parts_until`
      // (v135) o resumo, as recomendações e o próximo serviço, para a página do cliente deste carro
      const escreveu = paraCliente?.success ? await gravarParaOCliente(tx, req.user.tid, req.user.sub, joId, paraCliente.data) : false
      await audit(tx, req.user.tid, req.user.sub, 'reception.deliver', 'job_order', joId,
        { comAssinatura: !!sigPath, receiver: body.data.receiverName ?? null, kmExit, garantiaAte: w?.until ?? null, garantiaKm: w?.km_until ?? null,
          ...(escreveu ? { paraOCliente: true } : {}) })
      return reply.send({ ok: true, warranty: { until: w?.until ?? null, kmUntil: w?.km_until ?? null, partsUntil: w?.parts_until ?? null }, forCustomer: escreveu })
    })
  })

  // ── MUDAR ESTADO MANUALMENTE — só o dono (temporário) ───────
  app.post('/receptions/:joId/status', { preHandler: [guard('jobdelete:any')] }, async (req: any, reply) => {
    const { joId } = req.params
    let status = String((req.body as any).status || '')
    const force = (req.body as any).force === true   // atalho de testes do dono
    const allowed = ['awaiting_diagnosis','awaiting_quote','quote_sent','approved','in_progress','quality_check','ready','delivered']
    if (!allowed.includes(status)) return reply.code(400).send({ error: 'Estado inválido' })
    return withTenant(req.user.tid, async (tx) => {
      const [jo] = await tx`select number, status, os_opened_at from job_orders where id = ${joId} and tenant_id = ${req.user.tid}`
      if (!jo) return reply.code(404).send({ error: 'Entrada não encontrada' })
      if (jo.status === 'draft') return reply.code(409).send({ error: 'Esta entrada ainda é um rascunho: acaba-a primeiro.' })
      // (v123) Voltar ao diagnóstico de um carro cuja ordem já foi aberta é voltar a diagnosticar, não ficar
      // «à espera»; e passar à frente um carro que ainda ninguém abriu abre-lhe a ordem (sem diagnóstico).
      if (status === 'awaiting_diagnosis' && jo.os_opened_at) {
        status = 'in_diagnosis'
        await tx`update job_orders set diag_submitted_at = null, diag_submitted_by = null where id = ${joId} and tenant_id = ${req.user.tid}`
      }
      if (status !== 'awaiting_diagnosis' && !jo.os_opened_at) await abrirOS(tx, req.user.tid, joId, req.user.sub, { estado: status })
      // BARREIRA: não se entrega sem QC de saída aprovado.
      // Fecha o buraco que deixou um carro sair sem controlo de qualidade.
      // O dono pode FORÇAR (force:true) — atalho de testes enquanto o
      // circuito completo não está montado. Fica registado na auditoria.
      if (status === 'delivered' && !force) {
        const [qc] = await tx`select status from qc_checks where job_order_id = ${joId} and tenant_id = ${req.user.tid}`
        if (!qc || qc.status !== 'approved') {
          return reply.code(409).send({ error: 'Não pode entregar sem o controlo de qualidade aprovado. Faça o QC de saída primeiro.', needsQc: true })
        }
      }
      // Ao FORÇAR a finalização, arrumar o que ficaria pendurado, para o
      // carro não ficar incoerente (ex.: diagnóstico por autorizar preso,
      // serviços a meio). Fica tudo com rasto de que foi fechado à força.
      let arrumados = { servicos: 0, achados: 0, diagnostico: false }
      if (status === 'delivered' && force) {
        // serviços que não estão num estado terminal → fechados à força
        // (job_services não tem updated_at — o rasto fica em job_service_transitions)
        const svc = await tx`
          with alvo as (
            select id, status from job_services
            where job_order_id = ${joId} and tenant_id = ${req.user.tid}
              and status not in ('done','not_done')
            for update
          ), fechados as (
            update job_services s set status = 'done'
            from alvo where s.id = alvo.id
            returning s.id, alvo.status as de
          )
          insert into job_service_transitions (tenant_id, job_service_id, from_status, to_status, reason, changed_by)
          select ${req.user.tid}, id, de, 'done', 'Fechado à força na finalização do carro', ${req.user.sub}
          from fechados
          returning job_service_id as id`
        arrumados.servicos = svc.length
        // achados de diagnóstico ainda por decidir → dispensados
        const ach = await tx`
          update problems set status = 'dismissed', updated_at = now()
          where job_order_id = ${joId} and tenant_id = ${req.user.tid}
            and status not in ('converted','dismissed')
          returning id`
        arrumados.achados = ach.length
        // se o carro estava num limbo de diagnóstico, limpar os marcadores
        if (['diagnosis_review','in_diagnosis','awaiting_diagnosis'].includes(jo.status)) {
          await tx`update job_orders set diag_submitted_at = null, diag_submitted_by = null where id = ${joId} and tenant_id = ${req.user.tid}`
          arrumados.diagnostico = true
        }
      }
      await tx`update job_orders set status = ${status}::jo_status, updated_at = now() where id = ${joId} and tenant_id = ${req.user.tid}`
      // (v123) Um carro que sai da entrega para trás (ou volta ao controlo de qualidade) perde a aprovação do QC
      // que tinha: quando lá voltar, o QC aprova-se de novo.
      const qcReaberto = !['ready', 'delivered'].includes(status)
        ? await reabrirQC(tx, req.user.tid, joId, req.user.sub, `O dono passou o carro para «${status}».`) : false
      await audit(tx, req.user.tid, req.user.sub, 'reception.status_change', 'job_order', joId, { from: jo.status, to: status, forced: force && status === 'delivered', arrumados: (force && status === 'delivered') ? arrumados : undefined, ...(qcReaberto ? { qcReaberto: true } : {}) })
      return reply.send({ ok: true, status, arrumados: (force && status === 'delivered') ? arrumados : undefined, ...(qcReaberto ? { qcReopened: true } : {}) })
    })
  })

  // ── FOTOS: gerar URL assinada para upload directo ao Storage ──
  // O tablet faz upload directo para o Supabase Storage (não passa pelo backend
  // — mais rápido, menos carga). O backend só gera a autorização e regista.
  app.post('/receptions/:joId/photos/presign', { preHandler: [guard('reception:create')] },
    async (req: any, reply) => {
      const body = z.object({
        zone: z.string(),
        isRequired: z.boolean().default(false),
        latitude: z.number().optional(),
        longitude: z.number().optional(),
        offlineId: z.string().optional(),
        contentType: z.string().default('image/jpeg'),
      }).safeParse(req.body)
      if (!body.success) return reply.code(400).send({ error: 'Dados inválidos' })
      const { joId } = req.params
      const d = body.data

      const path = `${req.user.tid}/${joId}/${d.zone}-${Date.now()}.jpg`
      const { data: signed, error } = await supabase.storage
        .from(BUCKET).createSignedUploadUrl(path)
      if (error) return reply.code(500).send({ error: 'Falha ao preparar upload' })

      // Regista metadados imediatamente (a foto chega directo ao Storage)
      return withTenant(req.user.tid, async (tx) => {
        // Uma zona = uma foto. Se já houver foto nesta zona (rascunho retomado
        // e refotografado), a nova substitui — senão acumulavam-se duplicados
        // e o retomar não saberia qual mostrar.
        const antigas = await tx`
          select id, storage_path from reception_photos
          where job_order_id = ${joId} and zone = ${d.zone}`
        if (antigas.length) {
          await tx`delete from reception_photos where job_order_id = ${joId} and zone = ${d.zone}`
          // Limpa também o ficheiro, para não deixar lixo no Storage.
          const paths = antigas.map((a: any) => a.storage_path).filter(Boolean)
          if (paths.length) await supabase.storage.from(BUCKET).remove(paths).catch(() => {})
        }
        const [photo] = await tx`
          insert into reception_photos
            (tenant_id, job_order_id, zone, is_required, storage_path,
             latitude, longitude, offline_id)
          values (${req.user.tid}, ${joId}, ${d.zone}, ${d.isRequired}, ${path},
                  ${d.latitude || null}, ${d.longitude || null}, ${d.offlineId || null})
          returning id`
        return reply.send({
          photoId: photo.id,
          uploadUrl: signed.signedUrl,
          token: signed.token,
          path,
        })
      })
    })

  // ── ASSINATURA: guarda o PNG da assinatura e sela a JO ──────
  // ── BI: verificar se já temos este número na base ───────────
  app.get('/identity/:biNumber', { preHandler: [guard('reception:create')] }, async (req: any) => {
    const biNumber = String(req.params.biNumber || '').trim()
    if (!biNumber) return { found: false }
    return withTenant(req.user.tid, async (tx) => {
      const [doc] = await tx`select full_name, doc_path from identity_docs
        where bi_number = ${biNumber} limit 1`
      return doc ? { found: true, fullName: doc.full_name, hasPhoto: !!doc.doc_path } : { found: false }
    })
  })

  app.post('/receptions/:joId/sign', { preHandler: [guard('reception:create')] },
    async (req: any, reply) => {
      const body = z.object({
        signatureBase64: z.string().min(100),   // PNG data-url sem prefixo
        signerIsOwner: z.boolean().default(true),
        signerName: z.string().optional(),
        signerRelation: z.string().optional(),
        signerBiNumber: z.string().optional(),
      }).safeParse(req.body)
      if (!body.success) return reply.code(400).send({ error: 'Assinatura em falta' })
      const { joId } = req.params

      const path = `${req.user.tid}/${joId}/signature-${Date.now()}.png`
      const buffer = Buffer.from(body.data.signatureBase64, 'base64')
      const { error } = await supabase.storage.from(BUCKET)
        .upload(path, buffer, { contentType: 'image/png' })
      if (error) return reply.code(500).send({ error: 'Falha ao guardar assinatura' })

      return withTenant(req.user.tid, async (tx) => {
        // Validação de integridade: exige as fotos obrigatórias antes de selar.
        // O frontend já garante todas as fotos; isto é uma rede de segurança
        // contra selar uma JO sem fotos nenhumas.
        // Uma JO não sela sem as fotos obrigatórias. O limite era 9 (rede de
        // segurança mínima) e isso deixou passar a JO-2026-0019 com 11 de 14:
        // até cinco podiam faltar sem ninguém saber. Agora exigem-se as 14 —
        // ou 11, se a entrada ficou pendente (as 3 do painel exigem ignição).
        const [{ count }] = await tx`
          select count(*) from reception_photos
          where job_order_id = ${joId} and is_required = true`
        const [joInfo] = await tx`select entry_pending_reason, entry_type from job_orders where id = ${joId} and tenant_id = ${req.user.tid}`
        // Entrada rápida não tem as 14 fotos — é enxuta por desenho (PPI,
        // diagnóstico, serviços rápidos). Só a completa exige o conjunto.
        if (joInfo?.entry_type !== 'quick') {
          const minimo = joInfo?.entry_pending_reason ? 11 : 14
          if (Number(count) < minimo)
            return reply.code(422).send({
              error: `Faltam fotos obrigatórias: ${count} de ${minimo}. A entrada não pode ser selada sem elas.`,
              code: 'FOTOS_EM_FALTA',
            })
        }

        await tx`
          update job_orders
          set signature_url = ${path}, signed_at = now(),
              signer_is_owner = ${body.data.signerIsOwner},
              signer_name = ${body.data.signerName || null},
              signer_relation = ${body.data.signerRelation || null},
              signer_bi_number = ${body.data.signerBiNumber || null}
          where id = ${joId}`

        await audit(tx, req.user.tid, req.user.sub, 'reception.sign', 'job_order', joId, {
          requiredPhotos: Number(count), signerIsOwner: body.data.signerIsOwner,
        })
        // O PDF de entrada é gerado sob procura (quando alguém o abre), não aqui —
        // gerá-lo agora obrigava a descarregar as 14 fotos e bloqueava a finalização
        // durante muito tempo. A resposta volta imediatamente após selar a assinatura.
        return reply.send({ ok: true, sealed: true })
      })
    })

  // ── FOTO DO DOCUMENTO DE IDENTIFICAÇÃO ─────────────────────
  app.post('/receptions/:joId/id-document', { preHandler: [guard('reception:create')] },
    async (req: any, reply) => {
      const body = z.object({
        imageBase64: z.string().min(100),
        biNumber: z.string().optional(),
        fullName: z.string().optional(),
      }).safeParse(req.body)
      if (!body.success) return reply.code(400).send({ error: 'Imagem em falta' })
      const { joId } = req.params
      const path = `${req.user.tid}/${joId}/id-document-${Date.now()}.jpg`
      const buffer = Buffer.from(body.data.imageBase64, 'base64')
      const { error } = await supabase.storage.from(BUCKET)
        .upload(path, buffer, { contentType: 'image/jpeg' })
      if (error) return reply.code(500).send({ error: 'Falha ao guardar documento' })
      return withTenant(req.user.tid, async (tx) => {
        await tx`update job_orders set id_document_path = ${path} where id = ${joId} and tenant_id = ${req.user.tid}`
        // guarda na base de BIs (uma vez por número), se veio o número
        if (body.data.biNumber) {
          await tx`insert into identity_docs (tenant_id, bi_number, full_name, doc_path)
            values (${req.user.tid}, ${body.data.biNumber}, ${body.data.fullName || ''}, ${path})
            on conflict (tenant_id, bi_number) do update set doc_path = excluded.doc_path,
              full_name = case when identity_docs.full_name = '' then excluded.full_name else identity_docs.full_name end`
        }
        await audit(tx, req.user.tid, req.user.sub, 'reception.id_document', 'job_order', joId, {})
        return reply.send({ ok: true })
      })
    })

  // ── EXPORTAR / DESCARREGAR O PDF DE ENTRADA ────────────────
  app.get('/receptions/:joId/pdf', { preHandler: [guard('reception:read')] },
    async (req: any, reply) => {
      const { joId } = req.params
      return withTenant(req.user.tid, async (tx) => {
        const [jo] = await tx`select entry_pdf_path from job_orders where id = ${joId} and tenant_id = ${req.user.tid}`
        if (!jo) return reply.code(404).send({ error: 'Entrada não encontrada' })
        let path = jo.entry_pdf_path
        if (!path) {                                  // ainda não gerado — gera agora
          try { path = await generateEntryPdf(req.user.tid, joId, enderecoDaApp(req)) }
          catch { return reply.code(500).send({ error: 'Falha ao gerar o PDF' }) }
        }
        const { data, error } = await supabase.storage.from(BUCKET).createSignedUrl(path, 3600)
        if (error || !data) return reply.code(500).send({ error: 'Falha ao obter o PDF' })
        return reply.send({ url: data.signedUrl })
      })
    })

  // ── LISTAR / DETALHE ───────────────────────────────────────
  app.get('/receptions', { preHandler: [guard('reception:read')] }, async (req: any) => {
    const q = req.query as any
    const search = String(q.search || '').trim()
    const like = search ? `%${search}%` : null
    const sn = normPlate(search)
    const likeNorm = sn ? `%${sn}%` : null
    const novo = await temM0106()
    return withTenant(req.user.tid, async (tx) => {
      // (v134) É uma inspeção antes da compra quando o tipo de serviço escolhido tem essa marca, ou quando a inspeção
      // já foi começada. Sem a migration 0106 ainda se reconhece pelo nome, como até aqui.
      const temPpi = novo
        ? tx`(exists(select 1 from job_services js join service_types st on st.id = js.service_type_id
                     where js.job_order_id = jo.id and st.ppi_level is not null)
              or exists(select 1 from ppi_inspections i where i.job_order_id = jo.id))`
        : tx`exists(select 1 from job_services js where js.job_order_id = jo.id and js.type_name ilike '%PPI%')`
      const rows = await tx`
        select jo.id, jo.number, jo.status, jo.priority, jo.source,
               jo.km_entry, jo.received_at, jo.signed_at, jo.deletion_status,
               jo.is_non_runner, jo.entry_pending_reason, jo.entry_completed_at, jo.entry_type,
               jo.payment_status, jo.paid_amount, jo.unpaid_delivery_ok,
               (select qc.status from qc_checks qc where qc.job_order_id = jo.id limit 1) as qc_status,
               jo.scan_status,
               floor(extract(epoch from (now() - greatest(jo.updated_at,
                 coalesce((select max(l.changed_at) from jo_state_log l where l.job_order_id = jo.id), jo.updated_at),
                 coalesce((select max(t.changed_at) from job_service_transitions t join job_services s on s.id = t.job_service_id
                           where s.job_order_id = jo.id), jo.updated_at)))) / 86400)::int as idle_days,
               (select count(*) from reception_photos rp
                where rp.job_order_id = jo.id and rp.is_required = true) as req_photos,
               ${temPpi} as has_ppi,
               (select i.id from ppi_inspections i where i.job_order_id = jo.id limit 1) as ppi_id,
               (select i.status from ppi_inspections i where i.job_order_id = jo.id limit 1) as ppi_status,
               jo.deletion_reason,
               jo.priority_level, jo.priority_reason, jo.priority_rank,
               jo.os_opened_at,
               v.plate, v.brand, v.model,
               c.full_name as customer_name, c.phone as customer_phone,
               u.full_name as received_by_name,
               ur.full_name as deletion_requested_by_name,
               (select count(*) from reception_photos p where p.job_order_id = jo.id) as photo_count
        from job_orders jo
        join vehicles v on v.id = jo.vehicle_id
        join customers c on c.id = jo.customer_id
        left join users u on u.id = jo.received_by
        left join users ur on ur.id = jo.deletion_requested_by
        where jo.status <> 'cancelled'
          and (${q.status || null}::text is null or jo.status = ${q.status || null})
          and (${like}::text is null
               or v.plate ilike ${like}
               or v.plate_norm like ${likeNorm}
               or unaccent(c.full_name) ilike unaccent(${like})
               or jo.number ilike ${like})
        order by jo.received_at desc
        limit ${Math.min(Number(q.limit) || 50, 100)}`
      // (v129) o carro está num fornecedor? em qual e desde quando. Lê-se à parte, para a lista nunca depender disto.
      const fora: any[] = await seHouverIdas(tx, (sp) => sp`select job_order_id, provider_name, out_at from car_handovers where tenant_id = ${req.user.tid} and status = 'out'`, [])
      const ondeEsta = new Map<string, any>(fora.map((h: any) => [h.job_order_id, h] as [string, any]))
      return { data: rows.map((r: any) => ({ ...r, out_provider: ondeEsta.get(r.id)?.provider_name ?? null, out_since: ondeEsta.get(r.id)?.out_at ?? null })) }
    })
  })

  // ── APAGAR entrada — só o dono ─────────────────────────────
  // Modo seguro (default): marca como cancelada, fica no audit trail.
  // Modo definitivo (?hard=true): remove mesmo da base de dados.
  app.delete('/receptions/:joId', { preHandler: [guard('jobdelete:any')] },
    async (req: any, reply) => {
      const { joId } = req.params
      const hard = String((req.query as any).hard || '') === 'true'
      return withTenant(req.user.tid, async (tx) => {
        const [jo] = await tx`select number, entry_pdf_path from job_orders where id = ${joId} and tenant_id = ${req.user.tid}`
        if (!jo) return reply.code(404).send({ error: 'Entrada não encontrada' })

        if (hard) {
          // apaga fotos do storage
          const photos = await tx`select storage_path from reception_photos where job_order_id = ${joId}`
          const paths = photos.map((p: any) => p.storage_path).filter(Boolean)
          if (jo.entry_pdf_path) paths.push(jo.entry_pdf_path)
          // (v129) e as fotografias e assinaturas das idas deste carro a fornecedores (os registos vão com o carro, em cascata)
          paths.push(...await seHouverIdas(tx, async (sp) => {
            const f = await sp`select p.storage_path from car_handover_photos p join car_handovers h on h.id = p.handover_id where h.job_order_id = ${joId} and h.tenant_id = ${req.user.tid}`
            const a = await sp`select out_signature_path, back_signature_path from car_handovers where job_order_id = ${joId} and tenant_id = ${req.user.tid}`
            return [...f.map((x: any) => x.storage_path), ...a.flatMap((x: any) => [x.out_signature_path, x.back_signature_path])].filter(Boolean) as string[]
          }, [] as string[]))
          if (paths.length) { try { await supabase.storage.from(BUCKET).remove(paths) } catch {} }
          await tx`delete from reception_photos where job_order_id = ${joId}`
          // (v127) as peças que este carro tinha tirado do stock voltam para lá antes de o carro desaparecer
          const devolvidas = await devolverPecas(tx, req.user.tid, { joId }, req.user.sub, `Carro ${jo.number} apagado`)
          await tx`delete from job_orders where id = ${joId} and tenant_id = ${req.user.tid}`
          await audit(tx, req.user.tid, req.user.sub, 'reception.hard_delete', 'job_order', joId, { number: jo.number, ...(devolvidas ? { pecasDevolvidasAoStock: devolvidas } : {}) })
        } else {
          // (v127) um carro arquivado não fica com peças do stock: voltam para lá e ficam no carro só como texto
          const devolvidas = await devolverPecas(tx, req.user.tid, { joId }, req.user.sub, 'Carro arquivado', true)
          await tx`update job_orders set status = 'cancelled', updated_at = now() where id = ${joId} and tenant_id = ${req.user.tid}`
          await audit(tx, req.user.tid, req.user.sub, 'reception.cancel', 'job_order', joId, { number: jo.number, ...(devolvidas ? { pecasDevolvidasAoStock: devolvidas } : {}) })
        }
        return reply.send({ ok: true, deleted: hard })
      })
    })

  // ── MARCAÇÕES: lista os rascunhos com data de marcação ──────
  app.get('/bookings', { preHandler: [guard('reception:read')] }, async (req: any) => {
    return withTenant(req.user.tid, async (tx) => {
      await expirarMarcacoes(tx, req.user.tid)
      const [cfg] = await tx`select booking_expiry_days from tenants where id = ${req.user.tid}`
      const rows = await tx`
        select jo.id, jo.number, jo.booking_date, jo.booking_status, jo.status,
               jo.cancel_reason, jo.intentions,
               v.plate, v.brand, v.model,
               c.full_name as customer_name, c.phone as customer_phone
        from job_orders jo
        join vehicles v on v.id = jo.vehicle_id
        join customers c on c.id = jo.customer_id
        where jo.tenant_id = ${req.user.tid}
          and jo.booking_date is not null
          and jo.status = 'draft'
          and coalesce(jo.booking_status, '') <> 'cancelled'
        order by jo.booking_date asc`
      return { data: rows, expiryDays: Number(cfg?.booking_expiry_days) || null }
    })
  })

  // ── MARCAÇÕES: remarcar (mudar a data) ──────────────────────
  app.post('/bookings/:joId/reschedule', { preHandler: [guard('reception:read')] }, async (req: any, reply) => {
    const { joId } = req.params
    const newDate = String((req.body as any).bookingDate || '')
    if (!newDate) return reply.code(400).send({ error: 'Nova data em falta' })
    return withTenant(req.user.tid, async (tx) => {
      const [jo] = await tx`select number, booking_date from job_orders where id = ${joId} and status = 'draft'`
      if (!jo) return reply.code(404).send({ error: 'Marcação não encontrada' })
      await tx`update job_orders set booking_date = ${newDate}, booking_status = 'scheduled', updated_at = now() where id = ${joId} and tenant_id = ${req.user.tid}`
      await audit(tx, req.user.tid, req.user.sub, 'booking.reschedule', 'job_order', joId, {
        number: jo.number, from: jo.booking_date, to: newDate,
      })
      return reply.send({ ok: true })
    })
  })

  // ── MARCAÇÕES: cancelar (com motivo obrigatório) ────────────
  app.post('/bookings/:joId/cancel', { preHandler: [guard('reception:read')] }, async (req: any, reply) => {
    const { joId } = req.params
    const reason = String((req.body as any).reason || '')
    const note = String((req.body as any).note || '')
    if (!reason) return reply.code(400).send({ error: 'Motivo obrigatório' })
    return withTenant(req.user.tid, async (tx) => {
      const [jo] = await tx`select number from job_orders where id = ${joId} and status = 'draft'`
      if (!jo) return reply.code(404).send({ error: 'Marcação não encontrada' })
      await tx`update job_orders set booking_status = 'cancelled', cancel_reason = ${reason},
        cancel_reason_note = ${note || null}, cancelled_by = ${req.user.sub}, cancelled_at = now(),
        updated_at = now() where id = ${joId}`
      await audit(tx, req.user.tid, req.user.sub, 'booking.cancel', 'job_order', joId, {
        number: jo.number, reason, note,
      })
      return reply.send({ ok: true })
    })
  })

  // ── ELIMINAÇÃO: pedir (qualquer recepção, com motivo) ───────
  app.post('/receptions/:joId/request-deletion', { preHandler: [guard('reception:read')] }, async (req: any, reply) => {
    const { joId } = req.params
    const reason = String((req.body as any).reason || '')
    if (!reason) return reply.code(400).send({ error: 'Motivo obrigatório' })
    return withTenant(req.user.tid, async (tx) => {
      const [jo] = await tx`select number, deletion_status from job_orders where id = ${joId} and tenant_id = ${req.user.tid}`
      if (!jo) return reply.code(404).send({ error: 'Entrada não encontrada' })
      if (jo.deletion_status === 'pending') return reply.code(409).send({ error: 'Já existe um pedido pendente' })
      await tx`update job_orders set deletion_status = 'pending', deletion_reason = ${reason},
        deletion_requested_by = ${req.user.sub}, deletion_requested_at = now(), updated_at = now()
        where id = ${joId}`
      await audit(tx, req.user.tid, req.user.sub, 'deletion.request', 'job_order', joId, { number: jo.number, reason })
      return reply.send({ ok: true })
    })
  })

  // ── ELIMINAÇÃO: lista de pedidos pendentes (só dono) ────────
  app.get('/deletion-requests', { preHandler: [guard('jobdelete:any')] }, async (req: any) => {
    return withTenant(req.user.tid, async (tx) => {
      const rows = await tx`
        select jo.id, jo.number, jo.deletion_reason, jo.deletion_requested_at,
               u.full_name as requested_by_name,
               v.plate, c.full_name as customer_name
        from job_orders jo
        join vehicles v on v.id = jo.vehicle_id
        join customers c on c.id = jo.customer_id
        left join users u on u.id = jo.deletion_requested_by
        where jo.tenant_id = ${req.user.tid} and jo.deletion_status = 'pending'
        order by jo.deletion_requested_at asc`
      return { data: rows }
    })
  })

  // ── ELIMINAÇÃO: aprovar ou recusar (só dono) ────────────────
  app.post('/receptions/:joId/decide-deletion', { preHandler: [guard('jobdelete:any')] }, async (req: any, reply) => {
    const { joId } = req.params
    const approve = (req.body as any).approve === true
    const note = String((req.body as any).note || '')
    return withTenant(req.user.tid, async (tx) => {
      const [jo] = await tx`select number, deletion_status from job_orders where id = ${joId} and tenant_id = ${req.user.tid}`
      if (!jo) return reply.code(404).send({ error: 'Entrada não encontrada' })
      if (jo.deletion_status !== 'pending') return reply.code(409).send({ error: 'Sem pedido pendente' })
      if (approve) {
        await devolverPecas(tx, req.user.tid, { joId }, req.user.sub, 'Carro arquivado', true)      // (v127)
        await tx`update job_orders set status = 'cancelled', deletion_status = 'approved',
          deletion_decided_by = ${req.user.sub}, deletion_decided_at = now(),
          deletion_decision_note = ${note || null}, updated_at = now() where id = ${joId}`
        await audit(tx, req.user.tid, req.user.sub, 'deletion.approve', 'job_order', joId, { number: jo.number, note })
      } else {
        await tx`update job_orders set deletion_status = 'rejected',
          deletion_decided_by = ${req.user.sub}, deletion_decided_at = now(),
          deletion_decision_note = ${note || null}, updated_at = now() where id = ${joId}`
        await audit(tx, req.user.tid, req.user.sub, 'deletion.reject', 'job_order', joId, { number: jo.number, note })
      }
      return reply.send({ ok: true, approved: approve })
    })
  })

  app.get('/receptions/:joId', { preHandler: [guard('reception:read')] }, async (req: any, reply) => {
    const { joId } = req.params
    return withTenant(req.user.tid, async (tx) => {
      const [jo] = await tx`
        select jo.*, v.plate, v.brand, v.model, v.year, v.color, v.vin,
               c.full_name as customer_name, c.phone as customer_phone,
               u.full_name as received_by_name,
               ub.full_name as draft_created_by_name,
               ur.full_name as deletion_requested_by_name,
               uc.full_name as entry_completed_by_name
        from job_orders jo
        join vehicles v on v.id = jo.vehicle_id
        join customers c on c.id = jo.customer_id
        left join users uc on uc.id = jo.entry_completed_by
        left join users u on u.id = jo.received_by
        left join users ub on ub.id = jo.draft_created_by
        left join users ur on ur.id = jo.deletion_requested_by
        where jo.id = ${joId}`
      if (!jo) return reply.code(404).send({ error: 'JO não encontrada' })

      const photos = await tx`
        select id, zone, is_required, storage_path, latitude, longitude, taken_at
        from reception_photos where job_order_id = ${joId} order by taken_at`

      // URLs temporárias de visualização (1h)
      const withUrls = await Promise.all(photos.map(async (p: any) => {
        const { data } = await supabase.storage.from(BUCKET)
          .createSignedUrl(p.storage_path, 3600)
        return { ...p, url: data?.signedUrl }
      }))

      let signatureUrl = null
      if (jo.signature_url) {
        const { data } = await supabase.storage.from(BUCKET)
          .createSignedUrl(jo.signature_url, 3600)
        signatureUrl = data?.signedUrl
      }

      // Serviços desta entrada (um ou vários).
      const servicos = await tx`
        select id, service_type_id, type_name, status, notes
        from job_services where job_order_id = ${joId} order by created_at`

      // Outras visitas do mesmo carro. É a semente da ficha viva do veículo:
      // quem abre um carro passa a ver o que já lá foi feito, sem procurar.
      const historico = await tx`
        select h.id, h.number, h.status, h.received_at, h.km_entry, h.intentions,
               h.os_opened_at, h.signed_at,
               h.delivered_at, h.km_exit, h.warranty_until::text as warranty_until, h.warranty_km_until
        from job_orders h
        where h.tenant_id = ${req.user.tid}
          and h.vehicle_id = ${jo.vehicle_id}
          and h.id <> ${joId}
          and h.status <> 'cancelled'
        order by coalesce(h.received_at, h.created_at) desc
        limit 20`

      // Documento de identificação: está guardado desde sempre e nunca foi
      // mostrado em lado nenhum. Faz parte do que se registou à entrada.
      let idDocUrl = null
      if (jo.id_document_path) {
        const { data } = await supabase.storage.from(BUCKET).createSignedUrl(jo.id_document_path, 3600)
        idDocUrl = data?.signedUrl || null
      }
      return { ...jo, photos: withUrls, signatureViewUrl: signatureUrl, idDocViewUrl: idDocUrl, historico, servicos }
    })
  })

  // ── COMPLETAR ENTRADA (KM + painel que ficaram pendentes) ──
  // A entrada fechou e assinou sem o KM porque o carro não ligava.
  // Aqui completa-se o que faltava. As fotos do painel sobem pelo
  // caminho normal das fotos; isto sela o número e marca como completa.
  app.post('/receptions/:joId/complete-entry', { preHandler: [guard('reception:create')] }, async (req: any, reply) => {
    const { joId } = req.params
    const body = z.object({ kmEntry: z.number().int().min(0).optional() }).safeParse(req.body)
    if (!body.success) return reply.code(400).send({ error: 'Quilometragem inválida' })

    return withTenant(req.user.tid, async (tx) => {
      const [jo] = await tx`
        select id, entry_pending_reason, entry_completed_at from job_orders
        where id = ${joId} and tenant_id = ${req.user.tid}`
      if (!jo) return reply.code(404).send({ error: 'Entrada não encontrada' })
      if (jo.entry_completed_at) return reply.code(409).send({ error: 'Entrada já foi completada.' })
      // Não exige entry_pending_reason: uma entrada pode ter ficado sem as
      // fotos do painel por outra razão que não a bateria (versão antiga da
      // app, envio interrompido). Se faltam fotos obrigatórias, tem de haver
      // caminho para as pôr — senão o registo fica coxo para sempre.

      // As três fotos do painel têm de estar lá — são o que exigia a ignição.
      const [{ count }] = await tx`
        select count(*) from reception_photos
        where job_order_id = ${joId} and zone in ('dash_ign','dash_run','km')`
      if (Number(count) < 3)
        return reply.code(400).send({
          error: `Faltam fotos do painel (${count} de 3). Tira as três antes de completar.`,
        })

      await tx`
        update job_orders set
          km_entry = coalesce(${body.data.kmEntry ?? null}, km_entry),
          entry_completed_at = now(), entry_completed_by = ${req.user.sub}
        where id = ${joId}`
      await audit(tx, req.user.tid, req.user.sub, 'reception.complete_entry', 'job_order', joId, {
        km: body.data.kmEntry, motivo_original: jo.entry_pending_reason,
      })
      // a entrada ficou completa: se o carro vem só para serviços directos, segue já para o orçamento
      await abrirOS(tx, req.user.tid, joId, req.user.sub, { soDirecto: true })
      return reply.send({ ok: true })
    })
  })

  // ── TERMOS ACTIVOS (para o tablet mostrar) ─────────────────
  app.get('/terms/active', { preHandler: [guard('reception:read')] }, async (req: any) => {
    return withTenant(req.user.tid, async (tx) => {
      const [t] = await tx`
        select version, content, parking_fee, parking_grace_days,
               quote_approval_days, pickup_days, advance_threshold, advance_percent
        from terms_versions
        where active and kind = 'geral'
        order by created_at desc limit 1`
      if (!t) return null
      const [g] = await tx`select warranty_labor_days, warranty_labor_km, warranty_parts_months from tenants where id = ${req.user.tid}`
      return { ...t, warranty: { laborDays: g?.warranty_labor_days ?? null, laborKm: g?.warranty_labor_km ?? null, partsMonths: g?.warranty_parts_months ?? null } }
    })
  })

  // ── TERMOS POR TIPO (non_runner, dyno, marcacao...) ────────
  // Os textos vivem como dados: mudá-los é editar a linha, não fazer deploy.
  app.get('/terms/:kind', { preHandler: [guard('reception:read')] }, async (req: any) => {
    const kind = String(req.params.kind || '').trim()
    return withTenant(req.user.tid, async (tx) => {
      const [t] = await tx`
        select version, content from terms_versions
        where active and kind = ${kind}
        order by created_at desc limit 1`
      return t || null
    })
  })

  // ── UNIDADES do tenant ─────────────────────────────────────
  app.get('/business-units', { preHandler: [guard('reception:read')] }, async (req: any) => {
    return withTenant(req.user.tid, async (tx) => {
      const rows = await tx`
        select id, type, name from business_units where active order by name`
      return { data: rows }
    })
  })

  // ── CONFIG da recepção (flags do tenant) ────────────────────
  app.get('/reception-config', { preHandler: [guard('reception:read')] }, async (req: any) => {
    return withTenant(req.user.tid, async (tx) => {
      const [t] = await tx`select diagnosis_notice_on from tenants where id = ${req.user.tid}`
      const criteria = await tx`select id, label from priority_criteria where active order by sort_order`
      return { diagnosisNoticeOn: t?.diagnosis_notice_on ?? true, priorityCriteria: criteria }
    })
  })

  // ── PRIORIDADE: definir nível + razão ───────────────────────
  app.post('/receptions/:joId/priority', { preHandler: [guard('os:manage')] }, async (req: any, reply) => {
    const { joId } = req.params
    const b = req.body as any
    const level = String(b.level || '')
    if (!['urgent', 'high', 'normal', 'low'].includes(level))
      return reply.code(400).send({ error: 'Nível inválido' })
    if (!b.reason) return reply.code(400).send({ error: 'Razão obrigatória' })
    return withTenant(req.user.tid, async (tx) => {
      const [jo] = await tx`select number, priority_set_by from job_orders where id = ${joId} and tenant_id = ${req.user.tid}`
      if (!jo) return reply.code(404).send({ error: 'Entrada não encontrada' })
      // é uma correcção do dono? (alguém já tinha definido, e quem altera é diferente)
      const isOwner = can(req.user.perms, 'jobdelete:any')
      const isCorrection = isOwner && jo.priority_set_by && jo.priority_set_by !== req.user.sub
      await tx`update job_orders set
        priority_level = ${level}, priority_reason = ${b.reason},
        priority_reason_note = ${b.note || null}, priority_rank = ${b.rank ?? 0},
        priority_set_by = ${req.user.sub}, priority_set_at = now(),
        updated_at = now() where id = ${joId}`
      if (isCorrection) {
        await tx`update job_orders set priority_corrected_by = ${req.user.sub}, priority_corrected_at = now() where id = ${joId} and tenant_id = ${req.user.tid}`
      }
      await audit(tx, req.user.tid, req.user.sub, isCorrection ? 'priority.correct' : 'priority.set', 'job_order', joId, {
        number: jo.number, level, reason: b.reason, corrected: isCorrection,
      })
      return reply.send({ ok: true, corrected: isCorrection })
    })
  })

  // ── SERVIÇOS de uma unidade (catálogo por sector) ──────────
  app.get('/services', { preHandler: [guard('reception:read')] }, async (req: any, reply) => {
    const unitId = String((req.query as any).unitId || '')
    if (!unitId) return reply.code(400).send({ error: 'unitId em falta' })
    return withTenant(req.user.tid, async (tx) => {
      const rows = await tx`
        select id, name, category, est_hours
        from service_catalog
        where business_unit_id = ${unitId} and active
        order by sort, name`
      return { data: rows }
    })
  })

  // ── SYNC OFFLINE: recebe lote do tablet ────────────────────
  app.post('/sync/push', { preHandler: [guard('reception:create')] }, async (req: any, reply) => {
    const body = z.object({
      items: z.array(z.object({
        offlineId: z.string(),
        entityType: z.literal('reception'),
        payload: z.record(z.unknown()),
      })).max(50),
    }).safeParse(req.body)
    if (!body.success) return reply.code(400).send({ error: 'Lote inválido' })

    const results: any[] = []
    for (const item of body.data.items) {
      try {
        // Reaproveitar a rota de criação via injecção interna
        const res = await app.inject({
          method: 'POST', url: '/api/v1/receptions',
          headers: { authorization: req.headers.authorization },
          payload: { ...item.payload, offlineId: item.offlineId },
        })
        const data = res.json()
        results.push({
          offlineId: item.offlineId,
          status: res.statusCode < 300 ? 'ok' : 'error',
          joId: data.id, number: data.number, error: data.error,
          // (v125) para a fila saber se foi o servidor a recusar os dados (não adianta insistir) e que campos
          httpStatus: res.statusCode, fields: data.fields,
        })
      } catch (e: any) {
        results.push({ offlineId: item.offlineId, status: 'error', error: e.message })
      }
    }
    return reply.send({ results })
  })

  // ── MARCAÇÃO RÁPIDA (tabela própria) ────────────────────────
  // A dona lança o mínimo (do WhatsApp); o Yury completa depois.
  // Nada obrigatório — guarda o que houver.
  app.post('/bookings/quick', { preHandler: [guard('reception:create')] }, async (req: any, reply) => {
    const b = z.object({
      customerName: z.string().max(160).nullable().optional(),
      customerPhone: z.string().max(40).nullable().optional(),
      make: z.string().max(80).nullable().optional(),
      model: z.string().max(80).nullable().optional(),
      note: z.string().max(600).nullable().optional(),
      plate: z.string().max(20).nullable().optional(),
      bookingDate: z.string().nullable().optional(),
      assignTo: z.string().uuid().nullable().optional(),
    }).safeParse(req.body)
    if (!b.success) return reply.code(400).send({ error: 'Dados inválidos' })
    const d = b.data
    // Nada é obrigatório — mas uma marcação totalmente vazia não serve a ninguém.
    if (![d.customerName, d.customerPhone, d.make, d.model, d.note, d.plate].some(x => (x || '').trim()))
      return reply.code(400).send({ error: 'Escreve pelo menos uma coisa: um nome, um contacto, o carro ou o que precisa.' })
    return withTenant(req.user.tid, async (tx) => {
      let assignTo = d.assignTo ?? null
      if (!assignTo) {
        const [sup] = await tx`
          select u.id from users u
          join user_roles ur on ur.user_id = u.id
          join roles r on r.id = ur.role_id
          where u.tenant_id = ${req.user.tid} and u.active = true and r.code = 'manager'
          order by u.created_at limit 1`
        assignTo = sup?.id ?? null
      }
      const [qb] = await tx`
        insert into quick_bookings (tenant_id, customer_name, customer_phone, make, model, note, plate, booking_date, assigned_to, created_by)
        values (${req.user.tid}, ${d.customerName?.trim() || null}, ${d.customerPhone?.trim() || null},
                ${d.make?.trim() || null}, ${d.model?.trim() || null}, ${d.note?.trim() || null}, ${d.plate?.trim().toUpperCase() || null},
                ${d.bookingDate || null}, ${assignTo}, ${req.user.sub})
        returning id`
      await audit(tx, req.user.tid, req.user.sub, 'booking.quick_create', 'quick_booking', qb.id, { customer: d.customerName || d.customerPhone })
      return reply.send({ ok: true, id: qb.id, assignedTo: assignTo })
    })
  })

  // Lista de marcações "a tratar". O Yury vê as dele; o dono vê todas.
  app.get('/bookings/leads', { preHandler: [guard('reception:read')] }, async (req: any) => {
    return withTenant(req.user.tid, async (tx) => {
      await expirarMarcacoes(tx, req.user.tid)
      const podeVerTudo = can(req.user.perms, 'jobdelete:any') || can(req.user.perms, 'reception:create')
      const rows = await tx`
        select qb.id, qb.customer_name, qb.customer_phone, qb.make, qb.model, qb.note, qb.plate,
               qb.booking_date, qb.assigned_to, qb.created_at, qb.updated_at,
               cu.full_name as created_by_name, au.full_name as assigned_to_name
        from quick_bookings qb
        left join users cu on cu.id = qb.created_by
        left join users au on au.id = qb.assigned_to
        where qb.tenant_id = ${req.user.tid} and qb.status = 'pending'
          and (${podeVerTudo} or qb.assigned_to = ${req.user.sub})
        order by qb.booking_date nulls last, qb.created_at`
      return { data: rows }
    })
  })

  app.get('/bookings/leads/count', { preHandler: [guard('reception:read')] }, async (req: any) => {
    return withTenant(req.user.tid, async (tx) => {
      await expirarMarcacoes(tx, req.user.tid)
      const podeVerTudo = can(req.user.perms, 'jobdelete:any') || can(req.user.perms, 'reception:create')
      const [r] = await tx`
        select count(*)::int as n from quick_bookings
        where tenant_id = ${req.user.tid} and status = 'pending'
          and (${podeVerTudo} or assigned_to = ${req.user.sub})`
      return { count: r?.n || 0 }
    })
  })

  // Corrigir ou remarcar uma marcação simples.
  app.post('/bookings/leads/:id/update', { preHandler: [guard('reception:create')] }, async (req: any, reply) => {
    const b = z.object({
      customerName: z.string().max(160).nullable().optional(), customerPhone: z.string().max(40).nullable().optional(),
      make: z.string().max(80).nullable().optional(), model: z.string().max(80).nullable().optional(),
      note: z.string().max(600).nullable().optional(), plate: z.string().max(20).nullable().optional(),
      bookingDate: z.string().nullable().optional(),
    }).safeParse(req.body)
    if (!b.success) return reply.code(400).send({ error: 'Dados inválidos' })
    const d = b.data
    return withTenant(req.user.tid, async (tx) => {
      const [q] = await tx`select * from quick_bookings where id = ${req.params.id} and tenant_id = ${req.user.tid} and status = 'pending'`
      if (!q) return reply.code(404).send({ error: 'Marcação não encontrada' })
      const v = (novo: any, velho: any) => novo === undefined ? velho : (String(novo ?? '').trim() || null)
      await tx`update quick_bookings set customer_name = ${v(d.customerName, q.customer_name)}, customer_phone = ${v(d.customerPhone, q.customer_phone)},
               make = ${v(d.make, q.make)}, model = ${v(d.model, q.model)}, note = ${v(d.note, q.note)},
               plate = ${d.plate === undefined ? q.plate : (String(d.plate ?? '').trim().toUpperCase() || null)},
               booking_date = ${d.bookingDate === undefined ? q.booking_date : (d.bookingDate || null)}, updated_at = now()
               where id = ${q.id} and tenant_id = ${req.user.tid}`
      await audit(tx, req.user.tid, req.user.sub, 'booking.quick_update', 'quick_booking', q.id, {})
      return reply.send({ ok: true })
    })
  })

  // Cancelar uma marcação simples (com motivo).
  app.post('/bookings/leads/:id/cancel', { preHandler: [guard('reception:create')] }, async (req: any, reply) => {
    const reason = String((req.body as any)?.reason || '').trim().slice(0, 200)
    if (reason.length < 2) return reply.code(400).send({ error: 'Indica o motivo.' })
    return withTenant(req.user.tid, async (tx) => {
      const r = await tx`update quick_bookings set status = 'cancelled', cancel_reason = ${reason}, updated_at = now()
                         where id = ${req.params.id} and tenant_id = ${req.user.tid} and status = 'pending' returning id`
      if (!r.length) return reply.code(404).send({ error: 'Marcação não encontrada' })
      await audit(tx, req.user.tid, req.user.sub, 'booking.quick_cancel', 'quick_booking', req.params.id, { motivo: reason })
      return reply.send({ ok: true })
    })
  })

  // Marcar uma marcação como tratada (quando o Yury a converte em recepção).
  app.post('/bookings/leads/:id/done', { preHandler: [guard('reception:read')] }, async (req: any, reply) => {
    return withTenant(req.user.tid, async (tx) => {
      await tx`update quick_bookings set status = 'done', updated_at = now()
               where id = ${req.params.id} and tenant_id = ${req.user.tid}`
      return reply.send({ ok: true })
    })
  })
}
