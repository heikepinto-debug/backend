// ============================================================
// O carro num fornecedor (v129): como foi deixado e como voltou
//
// Pedido do dono (16 Dez 2026): quando o gerente deixa um carro num
// fornecedor (outra oficina, por exemplo), regista-se o estado em que o
// carro vai — «como um processo de entrada de viatura na oficina, mas para
// quando formos deixar» — e, ao levantá-lo, confere-se «se está tudo em
// ordem» e «se o problema que é para resolver foi efectivamente resolvido».
//
// Aproveita o que já havia: os fornecedores e os serviços «feitos por
// fora» (suppliers.ts). Aqui regista-se o CARRO quando é ele que sai.
//
// O PERCURSO DE UMA IDA
//   draft   a entrega está a ser preenchida (as fotografias guardam-se logo,
//           para nada se perder se o telemóvel fechar a página)
//   out     o carro ficou no fornecedor
//   back    o carro foi levantado e conferido — «ok» ou «problems»
// Um carro só pode ter uma ida em aberto (draft ou out).
//
// QUEM FAZ O QUÊ
//   reception:read   ver as idas de um carro (toda a equipa que vê o carro)
//   os:manage        deixar e levantar (quem gere o carro)
//   jobdelete:any    apagar uma ida já concluída (o dono): é uma prova
//   config:manage    a lista do que se confere (o dono)
//
// O cliente não vê nada disto. O que o fornecedor cobra não se escreve
// aqui: lança-se no Lançar. A aplicação não muda a fase do carro sozinha.
// As fotografias ficam no espaço PRIVADO dos carros e saem só por
// endereços assinados, com validade.
// ============================================================
import { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { withTenant, audit, can, supabase, BUCKET } from '../lib/core.js'

function guard(perm: string) {
  return async (req: any, reply: any) => {
    try { await req.jwtVerify() } catch { return reply.code(401).send({ error: 'Não autenticado' }) }
    if (!can(req.user.perms, perm)) return reply.code(403).send({ error: 'Sem permissão', needed: perm })
  }
}

// O que se confere ao deixar um carro, quando a oficina ainda não escolheu a sua lista.
export const ITENS_DE_ORIGEM = ['Chave do carro', 'Chave de rodas', 'Macaco', 'Pneu suplente', 'Chave da tranca das jantes',
  'Triângulo e colete', 'Rádio / multimédia', 'Tapetes', 'Documentos do carro']
// As fotografias sem as quais uma entrega não se conclui, e o nome de cada uma.
const ZONAS_DA_ENTREGA = ['dash', 'front', 'rear', 'left', 'right']
const NOME_DA_ZONA: Record<string, string> = { dash: 'painel', front: 'frente', rear: 'traseira', left: 'lado esquerdo', right: 'lado direito', damage: 'dano', extra: 'outra' }
const ZONAS = [...ZONAS_DA_ENTREGA, 'damage', 'extra']
const SOLTAS_POR_MOMENTO = 12            // fotografias de danos e outras, em cada momento

const eJpeg = (b: Buffer) => b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff
const ePng = (b: Buffer) => b.length > 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47
const limpo = (s: unknown) => { const t = String(s ?? '').trim(); return t || null }
const comoObj = (v: any) => { try { return typeof v === 'string' ? JSON.parse(v) : (v || {}) } catch { return {} } }
const comoLista = (v: any): any[] => { try { const x = typeof v === 'string' ? JSON.parse(v) : v; return Array.isArray(x) ? x : [] } catch { return [] } }
const dias = (d: any) => (d ? Math.max(0, Math.floor((Date.now() - new Date(d).getTime()) / 86400000)) : 0)

// A lista de carros e o «Hoje» são os ecrãs de todos os dias: não podem cair por causa disto. Se a migration 0102
// ainda não tiver sido aplicada (as tabelas das idas não existem), quem pergunta por elas recebe `senao` e segue;
// qualquer outro erro continua a ser um erro. O ponto de salvaguarda deixa a transacção de quem chama utilizável.
export async function seHouverIdas<T>(tx: any, fn: (sp: any) => Promise<T>, senao: T): Promise<T> {
  try { return await tx.savepoint((sp: any) => fn(sp)) }
  catch (e: any) { if (e?.code === '42P01') return senao; throw e }
}

export async function itensDaOficina(tx: any, tid: string): Promise<{ items: string[]; custom: boolean }> {
  const [t] = await tx`select handover_items from tenants where id = ${tid}`
  const seus: string[] = Array.isArray(t?.handover_items) ? t.handover_items.filter((x: any) => typeof x === 'string' && x.trim()) : []
  return seus.length ? { items: seus, custom: true } : { items: ITENS_DE_ORIGEM, custom: false }
}

// Endereços assinados (uma hora) para vários ficheiros de uma vez.
async function assinar(paths: string[]): Promise<Map<string, string>> {
  const m = new Map<string, string>()
  const uniq = [...new Set(paths.filter(Boolean))]
  for (let i = 0; i < uniq.length; i += 100) {
    try {
      const { data } = await supabase.storage.from(BUCKET).createSignedUrls(uniq.slice(i, i + 100), 3600)
      for (const d of data || []) if (d?.path && d.signedUrl) m.set(d.path, d.signedUrl)
    } catch { /* sem endereço: a fotografia aparece como indisponível */ }
  }
  return m
}

const txt = (max: number) => z.string().max(max).nullable().optional()
const campos = {
  supplierId: z.string().uuid().nullable().optional(), providerName: txt(160), workNote: txt(2000),
  tasks: z.array(z.object({ serviceId: z.string().uuid().nullable().optional(), label: z.string().max(200).nullable().optional() })).max(20).optional(),
  km: z.number().int().min(0).max(9999999).nullable().optional(), fuel: z.number().int().min(0).max(8).nullable().optional(),
  warnings: z.boolean().nullable().optional(), warningsNote: txt(1000),
  items: z.array(z.object({ label: z.string().min(1).max(60), with: z.boolean() })).max(40).optional(), itemsNote: txt(1000),
  damageNote: txt(2000), receiver: txt(160), note: txt(2000),
  // o levantamento
  taskResults: z.array(z.object({ id: z.string().uuid(), result: z.enum(['done', 'partial', 'not_done']).nullable(), resultNote: txt(1000) })).max(20).optional(),
  backKm: z.number().int().min(0).max(9999999).nullable().optional(), backFuel: z.number().int().min(0).max(8).nullable().optional(),
  backWarnings: z.boolean().nullable().optional(), backWarningsNote: txt(1000),
  backItems: z.array(z.object({ label: z.string().min(1).max(60), ok: z.boolean() })).max(40).optional(),
  backNewDamage: z.boolean().nullable().optional(), backDamageNote: txt(2000), backGiver: txt(160),
  backProblem: z.boolean().optional(), backNote: txt(2000),
  signatureBase64: z.string().min(100).max(700_000).nullable().optional(),
}
const corpo = z.object(campos)
type Corpo = z.infer<typeof corpo>

// Guarda o que veio preenchido, conforme o momento em que a ida está. Devolve uma recusa, ou null.
async function guardar(tx: any, tid: string, h: any, d: Corpo): Promise<string | null> {
  if (h.status === 'draft') {
    if (d.supplierId !== undefined || d.providerName !== undefined) {
      let sid: string | null = null, nome: string | null
      if (d.supplierId) {                                                                  // um da lista da oficina
        const [s] = await tx`select id, name from suppliers where id = ${d.supplierId} and tenant_id = ${tid}`
        if (!s) return 'Esse fornecedor não existe nesta oficina.'
        sid = s.id; nome = s.name
      } else if (d.providerName !== undefined) nome = limpo(d.providerName)                // escrito à mão: deixa de estar ligado à lista
      else nome = h.supplier_id ? null : h.provider_name                                   // só «sem fornecedor da lista»: fica o nome escrito à mão, se havia
      if (!nome) return 'Escolhe o fornecedor, ou escreve o nome dele.'
      await tx`update car_handovers set supplier_id = ${sid}, provider_name = ${nome} where id = ${h.id} and tenant_id = ${tid}`
    }
    if (d.tasks !== undefined) {
      const ids = d.tasks.map(t => t.serviceId).filter(Boolean) as string[]
      const svcs = ids.length ? await tx`select id, type_name from job_services where tenant_id = ${tid} and job_order_id = ${h.job_order_id} and id = any(${ids})` : []
      const nomeDe = new Map<string, string>((svcs as any[]).map((s: any) => [s.id, s.type_name] as [string, string]))
      if (ids.some(i => !nomeDe.has(i))) return 'Um dos serviços escolhidos não é deste carro.'
      const linhas: { sid: string | null; label: string }[] = []
      const vistos = new Set<string>()
      for (const t of d.tasks) {
        if (t.serviceId) { if (vistos.has(t.serviceId)) continue; vistos.add(t.serviceId); linhas.push({ sid: t.serviceId, label: (nomeDe.get(t.serviceId) || 'Serviço').slice(0, 200) }) }
        else { const l = limpo(t.label); if (l) linhas.push({ sid: null, label: l }) }
      }
      await tx`delete from car_handover_tasks where handover_id = ${h.id} and tenant_id = ${tid}`
      for (const [i, l] of linhas.entries())
        await tx`insert into car_handover_tasks (tenant_id, handover_id, job_service_id, label, position) values (${tid}, ${h.id}, ${l.sid}, ${l.label}, ${i})`
    }
    await tx`
      update car_handovers set
        work_note = ${d.workNote !== undefined ? limpo(d.workNote) : h.work_note},
        out_km = ${d.km !== undefined ? d.km : h.out_km}, out_fuel = ${d.fuel !== undefined ? d.fuel : h.out_fuel},
        out_warnings = ${d.warnings !== undefined ? d.warnings : h.out_warnings},
        out_warnings_note = ${d.warningsNote !== undefined ? limpo(d.warningsNote) : h.out_warnings_note},
        out_items = ${d.items !== undefined ? JSON.stringify(d.items.map(i => ({ label: i.label.trim(), with: i.with }))) : JSON.stringify(comoLista(h.out_items))}::jsonb,
        out_items_note = ${d.itemsNote !== undefined ? limpo(d.itemsNote) : h.out_items_note},
        out_damage_note = ${d.damageNote !== undefined ? limpo(d.damageNote) : h.out_damage_note},
        out_receiver = ${d.receiver !== undefined ? limpo(d.receiver) : h.out_receiver},
        out_note = ${d.note !== undefined ? limpo(d.note) : h.out_note}, updated_at = now()
      where id = ${h.id} and tenant_id = ${tid}`
    return null
  }
  if (h.status === 'out') {
    if (d.taskResults !== undefined) {
      for (const r of d.taskResults)
        await tx`update car_handover_tasks set result = ${r.result}, result_note = ${limpo(r.resultNote)} where id = ${r.id} and handover_id = ${h.id} and tenant_id = ${tid}`
    }
    await tx`
      update car_handovers set
        back_km = ${d.backKm !== undefined ? d.backKm : h.back_km}, back_fuel = ${d.backFuel !== undefined ? d.backFuel : h.back_fuel},
        back_warnings = ${d.backWarnings !== undefined ? d.backWarnings : h.back_warnings},
        back_warnings_note = ${d.backWarningsNote !== undefined ? limpo(d.backWarningsNote) : h.back_warnings_note},
        back_items = ${d.backItems !== undefined ? JSON.stringify(d.backItems.map(i => ({ label: i.label.trim(), ok: i.ok }))) : JSON.stringify(comoLista(h.back_items))}::jsonb,
        back_new_damage = ${d.backNewDamage !== undefined ? d.backNewDamage : h.back_new_damage},
        back_damage_note = ${d.backDamageNote !== undefined ? limpo(d.backDamageNote) : h.back_damage_note},
        back_giver = ${d.backGiver !== undefined ? limpo(d.backGiver) : h.back_giver},
        back_problem = ${d.backProblem !== undefined ? d.backProblem : h.back_problem},
        back_note = ${d.backNote !== undefined ? limpo(d.backNote) : h.back_note}, updated_at = now()
      where id = ${h.id} and tenant_id = ${tid}`
    return null
  }
  return 'Esta ida ao fornecedor já está fechada.'
}

// Guarda a assinatura (PNG) no espaço privado. Devolve o caminho, null se não veio, ou false se não é uma imagem.
async function guardarAssinatura(tid: string, h: any, b64: string | null | undefined, momento: 'out' | 'back'): Promise<string | null | false> {
  if (!b64) return null
  const buf = Buffer.from(b64, 'base64')
  if (!ePng(buf)) return false
  const path = `${tid}/${h.job_order_id}/fornecedor/${h.id}/assinatura-${momento}-${Date.now()}.png`
  const { error } = await supabase.storage.from(BUCKET).upload(path, buf, { contentType: 'image/png' })
  return error ? false : path
}

export async function handoverRoutes(app: FastifyInstance) {

  // ── A lista do que se confere ao deixar um carro ───────────
  app.get('/handover-config', { preHandler: [guard('reception:read')] }, async (req: any) => {
    return withTenant(req.user.tid, async (tx) => ({ ...(await itensDaOficina(tx, req.user.tid)), defaults: ITENS_DE_ORIGEM }))
  })

  app.put('/handover-config', { preHandler: [guard('config:manage')] }, async (req: any, reply) => {
    const b = z.object({ items: z.array(z.string().max(60)).max(30) }).safeParse(req.body)
    if (!b.success) return reply.code(400).send({ error: 'A lista leva até 30 linhas, cada uma com 60 letras no máximo.' })
    const vistos = new Set<string>(), lista: string[] = []
    for (const x of b.data.items) { const t = x.trim().replace(/\s+/g, ' '); const k = t.toLowerCase(); if (t && !vistos.has(k)) { vistos.add(k); lista.push(t) } }
    const tid = req.user.tid
    return withTenant(tid, async (tx) => {
      await tx`update tenants set handover_items = ${lista.length ? lista : null} where id = ${tid}`
      await audit(tx, tid, req.user.sub, 'handover.config', 'tenant', tid, { linhas: lista.length })
      return reply.send({ ok: true, ...(await itensDaOficina(tx, tid)), defaults: ITENS_DE_ORIGEM })
    })
  })

  // ── As idas de um carro a fornecedores ─────────────────────
  app.get('/os/:joId/handovers', { preHandler: [guard('reception:read')] }, async (req: any, reply) => {
    const tid = req.user.tid, joId = req.params.joId
    const r: any = await withTenant(tid, async (tx) => {
      const [jo] = await tx`select id, status, km_entry, fuel_level, checklist from job_orders where id = ${joId} and tenant_id = ${tid}`
      if (!jo) return null
      const hs = await tx`
        select h.*, uo.full_name as out_by_name, ub.full_name as back_by_name
        from car_handovers h left join users uo on uo.id = h.out_by left join users ub on ub.id = h.back_by
        where h.tenant_id = ${tid} and h.job_order_id = ${joId} and h.status <> 'cancelled'
        order by h.created_at desc`
      const ids = hs.map((h: any) => h.id)
      const tasks = ids.length ? await tx`select id, handover_id, job_service_id, label, result, result_note from car_handover_tasks where tenant_id = ${tid} and handover_id = any(${ids}) order by handover_id, position, id` : []
      const photos = ids.length ? await tx`select id, handover_id, moment, zone, storage_path from car_handover_photos where tenant_id = ${tid} and handover_id = any(${ids}) order by created_at, id` : []
      const services = await tx`select id, type_name, status, outsourced, supplier_id from job_services where tenant_id = ${tid} and job_order_id = ${joId} order by created_at`
      const suppliers = await tx`select id, name from suppliers where tenant_id = ${tid} and active = true order by name`
      const lista = await itensDaOficina(tx, tid)
      return { jo, hs, tasks, photos, services, suppliers, lista }
    })
    if (!r) return reply.code(404).send({ error: 'Carro não encontrado' })
    const url = await assinar([...r.photos.map((p: any) => p.storage_path), ...r.hs.flatMap((h: any) => [h.out_signature_path, h.back_signature_path])])
    const entrada = comoObj(r.jo.checklist)
    const handovers = r.hs.map((h: any) => {
      const fotos = (m: string) => r.photos.filter((p: any) => p.handover_id === h.id && p.moment === m).map((p: any) => ({ id: p.id, zone: p.zone, url: url.get(p.storage_path) || null }))
      return {
        id: h.id, status: h.status, supplierId: h.supplier_id, providerName: h.provider_name, workNote: h.work_note, createdAt: h.created_at,
        days: h.status === 'out' ? dias(h.out_at) : null,
        tasks: r.tasks.filter((t: any) => t.handover_id === h.id).map((t: any) => ({ id: t.id, label: t.label, serviceId: t.job_service_id, result: t.result, resultNote: t.result_note })),
        out: { at: h.out_at, by: h.out_by_name || null, km: h.out_km, fuel: h.out_fuel, warnings: h.out_warnings, warningsNote: h.out_warnings_note,
               items: comoLista(h.out_items), itemsNote: h.out_items_note, damageNote: h.out_damage_note, receiver: h.out_receiver,
               signatureUrl: h.out_signature_path ? (url.get(h.out_signature_path) || null) : null, signed: !!h.out_signature_path, note: h.out_note, photos: fotos('out') },
        back: { at: h.back_at, by: h.back_by_name || null, km: h.back_km, fuel: h.back_fuel, warnings: h.back_warnings, warningsNote: h.back_warnings_note,
                items: comoLista(h.back_items), newDamage: h.back_new_damage, damageNote: h.back_damage_note, giver: h.back_giver,
                signatureUrl: h.back_signature_path ? (url.get(h.back_signature_path) || null) : null, signed: !!h.back_signature_path,
                problem: h.back_problem, result: h.back_result, note: h.back_note, photos: fotos('back') },
        seenAt: h.seen_at,
      }
    })
    return reply.send({
      handovers, items: r.lista.items,
      canManage: can(req.user.perms, 'os:manage'), canDelete: can(req.user.perms, 'jobdelete:any'), canSee: can(req.user.perms, 'pricing:manage'),
      carOpen: !['draft', 'delivered', 'cancelled'].includes(r.jo.status),
      entry: { km: r.jo.km_entry ?? null, fuel: r.jo.fuel_level ?? null, checklist: Object.keys(entrada).filter(k => entrada[k] === true) },
      services: r.services.map((s: any) => ({ id: s.id, name: s.type_name, status: s.status, outsourced: s.outsourced, supplierId: s.supplier_id })),
      suppliers: r.suppliers, requiredPhotos: ZONAS_DA_ENTREGA,
    })
  })

  // ── Começar uma entrega (fica em rascunho até se concluir) ──
  app.post('/handovers', { preHandler: [guard('os:manage')] }, async (req: any, reply) => {
    const b = z.object({ jobOrderId: z.string().uuid(), supplierId: z.string().uuid().nullable().optional(), providerName: txt(160) }).safeParse(req.body)
    if (!b.success) return reply.code(400).send({ error: 'Dados inválidos' })
    const tid = req.user.tid, d = b.data
    return withTenant(tid, async (tx) => {
      const [jo] = await tx`select id, status from job_orders where id = ${d.jobOrderId} and tenant_id = ${tid} for update`
      if (!jo) return reply.code(404).send({ error: 'Carro não encontrado' })
      if (['draft', 'delivered', 'cancelled'].includes(jo.status)) return reply.code(409).send({ error: jo.status === 'delivered' ? 'Este carro já foi entregue ao cliente.' : jo.status === 'cancelled' ? 'Este carro foi arquivado.' : 'A entrada deste carro ainda não está concluída.' })
      const [ja] = await tx`select id, status, provider_name from car_handovers where tenant_id = ${tid} and job_order_id = ${jo.id} and status in ('draft', 'out')`
      if (ja) return reply.code(409).send({ error: ja.status === 'out' ? `Este carro já está registado como estando em ${ja.provider_name}. Regista primeiro o levantamento.` : 'Este carro já tem uma entrega a um fornecedor por concluir.', handoverId: ja.id })
      let nome = limpo(d.providerName), sid: string | null = null
      if (d.supplierId) {
        const [s] = await tx`select id, name from suppliers where id = ${d.supplierId} and tenant_id = ${tid}`
        if (!s) return reply.code(400).send({ error: 'Esse fornecedor não existe nesta oficina.' })
        sid = s.id; nome = s.name
      }
      if (!nome) return reply.code(400).send({ error: 'Escolhe o fornecedor, ou escreve o nome dele.' })
      const lista = await itensDaOficina(tx, tid)
      const [h] = await tx`
        insert into car_handovers (tenant_id, job_order_id, supplier_id, provider_name, status, out_items, created_by)
        values (${tid}, ${jo.id}, ${sid}, ${nome}, 'draft', ${JSON.stringify(lista.items.map(l => ({ label: l, with: false })))}::jsonb, ${req.user.sub})
        returning id`
      await audit(tx, tid, req.user.sub, 'handover.start', 'job_order', jo.id, { fornecedor: nome })
      return reply.code(201).send({ ok: true, id: h.id })
    })
  })

  // ── Guardar o que já se preencheu (entrega ou levantamento) ─
  app.patch('/handovers/:id', { preHandler: [guard('os:manage')] }, async (req: any, reply) => {
    const b = corpo.safeParse(req.body)
    if (!b.success) return reply.code(400).send({ error: 'Valores inválidos. Os quilómetros são um número inteiro e o combustível vai de 0 a 8.' })
    const tid = req.user.tid
    return withTenant(tid, async (tx) => {
      const [h] = await tx`select * from car_handovers where id = ${req.params.id} and tenant_id = ${tid} for update`
      if (!h || h.status === 'cancelled') return reply.code(404).send({ error: 'Não encontrei essa ida ao fornecedor.' })
      const recusa = await guardar(tx, tid, h, b.data)
      if (recusa) return reply.code(h.status === 'back' ? 409 : 400).send({ error: recusa })
      return reply.send({ ok: true })
    })
  })

  // ── Fotografias: guardam-se logo que são tiradas ───────────
  app.post('/handovers/:id/photos', { bodyLimit: 6 * 1024 * 1024, preHandler: [guard('os:manage')] }, async (req: any, reply) => {
    const b = z.object({ moment: z.enum(['out', 'back']), zone: z.enum(ZONAS as [string, ...string[]]), imageBase64: z.string().min(100).max(4_200_000) }).safeParse(req.body)
    if (!b.success) return reply.code(400).send({ error: 'Fotografia em falta ou grande demais.' })
    const tid = req.user.tid, d = b.data
    const img = Buffer.from(d.imageBase64, 'base64')
    if (!eJpeg(img)) return reply.code(400).send({ error: 'A fotografia tem de ser uma imagem JPEG.' })
    const h: any = await withTenant(tid, async (tx) => {
      const [x] = await tx`select id, job_order_id, status from car_handovers where id = ${req.params.id} and tenant_id = ${tid}`
      return x || null
    })
    if (!h || h.status === 'cancelled') return reply.code(404).send({ error: 'Não encontrei essa ida ao fornecedor.' })
    const aberto = (h.status === 'draft' && d.moment === 'out') || (h.status === 'out' && d.moment === 'back')
    if (!aberto) return reply.code(409).send({ error: d.moment === 'out' ? 'A entrega já foi concluída: as fotografias dela já não se mudam.' : h.status === 'draft' ? 'O carro ainda não foi deixado no fornecedor.' : 'O levantamento já foi concluído: as fotografias dele já não se mudam.' })
    const path = `${tid}/${h.job_order_id}/fornecedor/${h.id}/${d.moment}-${d.zone}-${Date.now()}.jpg`
    const up = await supabase.storage.from(BUCKET).upload(path, img, { contentType: 'image/jpeg' })
    if (up.error) return reply.code(500).send({ error: 'Não foi possível guardar a fotografia. Tenta outra vez.' })
    const fixa = ZONAS_DA_ENTREGA.includes(d.zone)
    const fim: any = await withTenant(tid, async (tx) => {
      const [x] = await tx`select id, status from car_handovers where id = ${h.id} and tenant_id = ${tid} for update`
      if (!x || x.status !== h.status) return { code: 409, error: 'Esta ida ao fornecedor mudou entretanto. Abre-a outra vez.' }
      let fora: any[] = []
      if (fixa) fora = await tx`delete from car_handover_photos where tenant_id = ${tid} and handover_id = ${h.id} and moment = ${d.moment} and zone = ${d.zone} returning storage_path`
      else {
        const [c] = await tx`select count(*)::int as n from car_handover_photos where tenant_id = ${tid} and handover_id = ${h.id} and moment = ${d.moment} and zone in ('damage', 'extra')`
        if ((c?.n || 0) >= SOLTAS_POR_MOMENTO) return { code: 409, error: `Já estão ${SOLTAS_POR_MOMENTO} fotografias soltas, que é o máximo. Tira uma para juntar outra.` }
      }
      const [p] = await tx`insert into car_handover_photos (tenant_id, handover_id, moment, zone, storage_path, created_by)
                           values (${tid}, ${h.id}, ${d.moment}, ${d.zone}, ${path}, ${req.user.sub}) returning id`
      await tx`update car_handovers set updated_at = now() where id = ${h.id} and tenant_id = ${tid}`
      return { code: 201, id: p.id, fora: fora.map((f: any) => f.storage_path) }
    })
    if (fim.code !== 201) { try { await supabase.storage.from(BUCKET).remove([path]) } catch { /* fica órfão */ } return reply.code(fim.code).send({ error: fim.error }) }
    if (fim.fora.length) { try { await supabase.storage.from(BUCKET).remove(fim.fora) } catch { /* fica órfão */ } }
    const url = await assinar([path])
    return reply.code(201).send({ ok: true, photo: { id: fim.id, moment: d.moment, zone: d.zone, url: url.get(path) || null } })
  })

  app.delete('/handovers/photos/:pid', { preHandler: [guard('os:manage')] }, async (req: any, reply) => {
    const tid = req.user.tid
    let fora: string[] = []
    const fim = await withTenant(tid, async (tx) => {
      const [p] = await tx`select p.id, p.moment, p.storage_path, h.status from car_handover_photos p join car_handovers h on h.id = p.handover_id
                           where p.id = ${req.params.pid} and p.tenant_id = ${tid}`
      if (!p) return reply.code(404).send({ error: 'Fotografia não encontrada' })
      if (!((p.status === 'draft' && p.moment === 'out') || (p.status === 'out' && p.moment === 'back')))
        return reply.code(409).send({ error: 'Esta fotografia já faz parte de um registo concluído e não se tira.' })
      await tx`delete from car_handover_photos where id = ${p.id} and tenant_id = ${tid}`
      fora = [p.storage_path]
      return reply.send({ ok: true })
    })
    if (fora.length) { try { await supabase.storage.from(BUCKET).remove(fora) } catch { /* fica órfão */ } }
    return fim
  })

  // ── Concluir a ENTREGA: o carro fica no fornecedor ─────────
  app.post('/handovers/:id/out', { bodyLimit: 2 * 1024 * 1024, preHandler: [guard('os:manage')] }, async (req: any, reply) => {
    const b = corpo.safeParse(req.body ?? {})
    if (!b.success) return reply.code(400).send({ error: 'Valores inválidos. Os quilómetros são um número inteiro e o combustível vai de 0 a 8.' })
    const tid = req.user.tid
    const antes: any = await withTenant(tid, async (tx) => { const [x] = await tx`select id, job_order_id, status from car_handovers where id = ${req.params.id} and tenant_id = ${tid}`; return x || null })
    if (!antes || antes.status === 'cancelled') return reply.code(404).send({ error: 'Não encontrei essa ida ao fornecedor.' })
    if (antes.status !== 'draft') return reply.code(409).send({ error: 'Esta entrega já foi concluída.' })
    const assinatura = await guardarAssinatura(tid, antes, b.data.signatureBase64, 'out')
    if (assinatura === false) return reply.code(400).send({ error: 'Não foi possível guardar a assinatura. Tenta outra vez.' })
    const fim: any = await withTenant(tid, async (tx) => {
      const [h0] = await tx`select * from car_handovers where id = ${antes.id} and tenant_id = ${tid} for update`
      if (!h0 || h0.status !== 'draft') return { code: 409, error: 'Esta entrega já foi concluída.' }
      const recusa = await guardar(tx, tid, h0, b.data)
      if (recusa) return { code: 400, error: recusa }
      const [h] = await tx`select * from car_handovers where id = ${antes.id} and tenant_id = ${tid}`
      const [jo] = await tx`select id, status from job_orders where id = ${h.job_order_id} and tenant_id = ${tid}`
      if (!jo || ['draft', 'delivered', 'cancelled'].includes(jo.status)) return { code: 409, error: 'Este carro já não está na oficina.' }
      const tasks = await tx`select id, job_service_id from car_handover_tasks where tenant_id = ${tid} and handover_id = ${h.id}`
      const zonas = new Set<string>((await tx`select zone from car_handover_photos where tenant_id = ${tid} and handover_id = ${h.id} and moment = 'out'`).map((p: any) => p.zone))
      const falta: string[] = []
      if (!tasks.length) falta.push('o que é para fazer')
      if (h.out_km == null) falta.push('os quilómetros')
      if (h.out_fuel == null) falta.push('o combustível')
      if (h.out_warnings == null) falta.push('se há luzes de avaria no painel')
      else if (h.out_warnings && !h.out_warnings_note) falta.push('que luzes de avaria estão acesas')
      if (!h.out_receiver || h.out_receiver.length < 2) falta.push('o nome de quem recebeu o carro')
      for (const zn of ZONAS_DA_ENTREGA) if (!zonas.has(zn)) falta.push(`a fotografia: ${NOME_DA_ZONA[zn]}`)
      if (falta.length) return { code: 400, error: `Para concluir a entrega falta: ${falta.join('; ')}.`, missing: falta }
      await tx`update car_handovers set status = 'out', out_at = now(), out_by = ${req.user.sub}, out_signature_path = ${assinatura || null}, updated_at = now()
               where id = ${h.id} and tenant_id = ${tid}`
      // os serviços do carro que foram pedidos ficam «no fornecedor» — é o que a equipa já vê em cada serviço
      const svcIds = tasks.map((t: any) => t.job_service_id).filter(Boolean)
      if (svcIds.length) await tx`update job_services set outsourced = true, outsource_status = 'at_supplier', supplier_id = coalesce(${h.supplier_id}, supplier_id)
                                  where tenant_id = ${tid} and id = any(${svcIds})`
      await audit(tx, tid, req.user.sub, 'handover.out', 'job_order', h.job_order_id, { fornecedor: h.provider_name, tarefas: tasks.length, assinado: !!assinatura })
      return { code: 200 }
    })
    if (fim.code !== 200) {
      if (assinatura) { try { await supabase.storage.from(BUCKET).remove([assinatura]) } catch { /* fica órfão */ } }
      return reply.code(fim.code).send({ error: fim.error, missing: fim.missing })
    }
    return reply.send({ ok: true, status: 'out' })
  })

  // ── Concluir o LEVANTAMENTO: conferir o carro e o trabalho ─
  app.post('/handovers/:id/back', { bodyLimit: 2 * 1024 * 1024, preHandler: [guard('os:manage')] }, async (req: any, reply) => {
    const b = corpo.safeParse(req.body ?? {})
    if (!b.success) return reply.code(400).send({ error: 'Valores inválidos. Os quilómetros são um número inteiro e o combustível vai de 0 a 8.' })
    const tid = req.user.tid
    const antes: any = await withTenant(tid, async (tx) => { const [x] = await tx`select id, job_order_id, status from car_handovers where id = ${req.params.id} and tenant_id = ${tid}`; return x || null })
    if (!antes || antes.status === 'cancelled') return reply.code(404).send({ error: 'Não encontrei essa ida ao fornecedor.' })
    if (antes.status === 'draft') return reply.code(409).send({ error: 'O carro ainda não foi deixado no fornecedor: conclui primeiro a entrega.' })
    if (antes.status !== 'out') return reply.code(409).send({ error: 'Este levantamento já foi concluído.' })
    const assinatura = await guardarAssinatura(tid, antes, b.data.signatureBase64, 'back')
    if (assinatura === false) return reply.code(400).send({ error: 'Não foi possível guardar a assinatura. Tenta outra vez.' })
    const fim: any = await withTenant(tid, async (tx) => {
      const [h0] = await tx`select * from car_handovers where id = ${antes.id} and tenant_id = ${tid} for update`
      if (!h0 || h0.status !== 'out') return { code: 409, error: 'Este levantamento já foi concluído.' }
      const recusa = await guardar(tx, tid, h0, b.data)
      if (recusa) return { code: 400, error: recusa }
      const [h] = await tx`select * from car_handovers where id = ${antes.id} and tenant_id = ${tid}`
      const tasks = await tx`select id, job_service_id, label, result from car_handover_tasks where tenant_id = ${tid} and handover_id = ${h.id} order by position, id`
      const fotos = await tx`select zone from car_handover_photos where tenant_id = ${tid} and handover_id = ${h.id} and moment = 'back'`
      const foram: string[] = comoLista(h.out_items).filter((i: any) => i?.with === true).map((i: any) => String(i.label))
      const voltou = new Map<string, boolean>(comoLista(h.back_items).map((i: any) => [String(i.label), i.ok === true] as [string, boolean]))
      const falta: string[] = []
      if (tasks.some((t: any) => !t.result)) falta.push('dizer como ficou cada trabalho pedido')
      if (h.back_km == null) falta.push('os quilómetros')
      else if (h.out_km != null && h.back_km < h.out_km) falta.push(`os quilómetros certos (à entrega tinha ${h.out_km})`)
      if (h.back_fuel == null) falta.push('o combustível')
      if (h.back_warnings == null) falta.push('se há luzes de avaria no painel')
      else if (h.back_warnings && !h.back_warnings_note) falta.push('que luzes de avaria estão acesas')
      if (foram.some(l => !voltou.has(l))) falta.push('conferir tudo o que foi com o carro')
      if (h.back_new_damage == null) falta.push('se há danos novos')
      else if (h.back_new_damage) {
        if (!h.back_damage_note) falta.push('descrever os danos novos')
        if (!fotos.some((p: any) => p.zone === 'damage')) falta.push('a fotografia dos danos novos')
      }
      if (!fotos.some((p: any) => p.zone === 'dash')) falta.push('a fotografia: painel')
      if (h.back_problem && !h.back_note) falta.push('dizer nas observações qual é o problema')
      if (falta.length) return { code: 400, error: `Para concluir o levantamento falta: ${falta.join('; ')}.`, missing: falta }
      // o que não bate com o que ficou registado à entrega
      const porque: string[] = []
      const nao = tasks.filter((t: any) => t.result === 'not_done').length, parte = tasks.filter((t: any) => t.result === 'partial').length
      if (nao) porque.push(nao === 1 ? '1 trabalho não resolvido' : `${nao} trabalhos não resolvidos`)
      if (parte) porque.push(parte === 1 ? '1 trabalho resolvido só em parte' : `${parte} trabalhos resolvidos só em parte`)
      const emFalta = foram.filter(l => voltou.get(l) === false)
      if (emFalta.length) porque.push(`falta: ${emFalta.join(', ')}`)
      if (h.back_new_damage) porque.push('danos novos')
      if (h.back_warnings && !h.out_warnings) porque.push('luzes de avaria que não estavam acesas à entrega')
      if (h.back_problem) porque.push('quem levantou o carro assinalou um problema')
      const resultado = porque.length ? 'problems' : 'ok'
      await tx`update car_handovers set status = 'back', back_at = now(), back_by = ${req.user.sub}, back_signature_path = ${assinatura || null},
               back_result = ${resultado}, updated_at = now() where id = ${h.id} and tenant_id = ${tid}`
      const svcIds = tasks.map((t: any) => t.job_service_id).filter(Boolean)
      if (svcIds.length) await tx`update job_services set outsource_status = 'returned' where tenant_id = ${tid} and id = any(${svcIds}) and outsourced = true`
      await audit(tx, tid, req.user.sub, 'handover.back', 'job_order', h.job_order_id, { fornecedor: h.provider_name, resultado, porque })
      return { code: 200, resultado, porque, km: h.out_km != null ? h.back_km - h.out_km : null }
    })
    if (fim.code !== 200) {
      if (assinatura) { try { await supabase.storage.from(BUCKET).remove([assinatura]) } catch { /* fica órfão */ } }
      return reply.code(fim.code).send({ error: fim.error, missing: fim.missing })
    }
    return reply.send({ ok: true, status: 'back', result: fim.resultado, reasons: fim.porque, kmDriven: fim.km })
  })

  // ── O dono dá por visto um levantamento com problemas ──────
  app.post('/handovers/:id/seen', { preHandler: [guard('pricing:manage')] }, async (req: any, reply) => {
    const tid = req.user.tid
    return withTenant(tid, async (tx) => {
      const [h] = await tx`update car_handovers set seen_at = coalesce(seen_at, now()), seen_by = coalesce(seen_by, ${req.user.sub})
                           where id = ${req.params.id} and tenant_id = ${tid} and status = 'back' returning id`
      if (!h) return reply.code(404).send({ error: 'Não encontrei esse levantamento.' })
      return reply.send({ ok: true })
    })
  })

  // ── Desistir de uma entrega por concluir, ou apagar uma ida ─
  // Um rascunho apaga-o quem gere o carro. Uma ida já concluída (entrega ou levantamento) é uma prova: só o dono a apaga.
  app.delete('/handovers/:id', { preHandler: [guard('os:manage')] }, async (req: any, reply) => {
    const tid = req.user.tid
    let fora: string[] = []
    const fim = await withTenant(tid, async (tx) => {
      const [h] = await tx`select * from car_handovers where id = ${req.params.id} and tenant_id = ${tid} for update`
      if (!h) return reply.code(404).send({ error: 'Não encontrei essa ida ao fornecedor.' })
      if (h.status !== 'draft' && !can(req.user.perms, 'jobdelete:any'))
        return reply.code(403).send({ error: 'Só o dono apaga uma ida ao fornecedor que já foi registada.', needed: 'jobdelete:any' })
      const fotos = await tx`select storage_path from car_handover_photos where tenant_id = ${tid} and handover_id = ${h.id}`
      fora = [...fotos.map((f: any) => f.storage_path), h.out_signature_path, h.back_signature_path].filter(Boolean)
      await tx`delete from car_handovers where id = ${h.id} and tenant_id = ${tid}`
      await audit(tx, tid, req.user.sub, h.status === 'draft' ? 'handover.discard' : 'handover.delete', 'job_order', h.job_order_id, { fornecedor: h.provider_name, estado: h.status })
      return reply.send({ ok: true })
    })
    if (fora.length) { try { await supabase.storage.from(BUCKET).remove(fora) } catch { /* ficam órfãos */ } }
    return fim
  })
}
