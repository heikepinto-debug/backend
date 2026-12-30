// ============================================================
// Módulo PPI — Inspeção Pré-Compra
//   · modelo (secções/pontos/campos) filtrado por nível
//   · iniciar inspeção a partir de uma entrada
//   · guardar respostas CAMPO A CAMPO (autosave — nada se perde)
//   · anexos (foto/ficheiro PDF) via presign, como as fotos da entrada
// O PPI vive à parte da OS: é inspeção, não reparação.
// ============================================================
import { FastifyInstance } from 'fastify'
import { exemploDoSite } from './demo.js'
import { z } from 'zod'
import { sql, withTenant, audit, can, supabase, BUCKET, temM0106 } from '../lib/core.js'
import { generatePpiReport } from '../lib/pdf.js'

function guard(perm: string) {
  return async (req: any, reply: any) => {
    try { await req.jwtVerify() } catch { return reply.code(401).send({ error: 'Não autenticado' }) }
    if (!can(req.user.perms, perm)) return reply.code(403).send({ error: 'Sem permissão', needed: perm })
  }
}

// Ordem dos níveis para o filtro cumulativo: um PPI 'premium' mostra
// tudo o que é 'basic', 'standard' e 'premium'.
const LEVEL_RANK: Record<string, number> = { basic: 1, standard: 2, premium: 3 }
const includesLevel = (chosen: string, min: string) =>
  (LEVEL_RANK[chosen] || 1) >= (LEVEL_RANK[min] || 1)

// URLs assinadas para muitos ficheiros num só pedido ao Storage. O relatório
// do cliente pode ter dezenas de fotos — um pedido por foto tornava-o lento.
async function signMany(paths: (string | null | undefined)[], seconds = 21600): Promise<Map<string, string>> {
  const out = new Map<string, string>()
  const uniq = [...new Set(paths.filter(Boolean) as string[])]
  for (let i = 0; i < uniq.length; i += 100) {
    const { data } = await supabase.storage.from(BUCKET).createSignedUrls(uniq.slice(i, i + 100), seconds)
    for (const d of (data || []) as any[]) if (d?.signedUrl && d.path) out.set(d.path, d.signedUrl)
  }
  return out
}

// Monta os dados do relatório (modelo + respostas) para uma inspeção.
// Partilhado pelo endpoint /report e pela geração de PDF.
async function buildPpiReportData(tenantId: string, id: string) {
  return withTenant(tenantId, async (tx) => {
    const [insp] = await tx`
      select i.id, i.job_order_id, i.level, i.status, i.started_at, i.done_at,
             jo.number as jo_number, jo.km_entry, v.plate, v.brand, v.model, v.year,
             c.full_name as customer_name, c.phone as customer_phone
      from ppi_inspections i
      join job_orders jo on jo.id = i.job_order_id
      join vehicles v on v.id = jo.vehicle_id
      join customers c on c.id = jo.customer_id
      where i.id = ${id} and i.tenant_id = ${tenantId}`
    if (!insp) return null
    const sections = await tx`select id, name, min_level, sort_order from ppi_sections where tenant_id = ${tenantId} and active = true order by sort_order, name`
    const points = await tx`select id, section_id, name, min_level, sort_order from ppi_points where tenant_id = ${tenantId} and active = true order by sort_order, name`
    const fields = await tx`select id, point_id, label, field_type, unit, sort_order from ppi_fields where tenant_id = ${tenantId} and active = true order by sort_order, label`
    const answers = await tx`select field_id, point_id, custom_label, value_state, value_number, value_text, value_path from ppi_answers where inspection_id = ${id}`
    const extraAtts = await tx`select field_id, path from ppi_attachments where inspection_id = ${id} order by sort_order`
    const extrasByField: Record<string, string[]> = {}
    for (const a of extraAtts) { if (a.field_id) (extrasByField[a.field_id] ||= []).push(a.path) }
    const ansByField: Record<string, any> = {}
    const openByPoint: Record<string, any[]> = {}
    for (const a of answers) { if (a.field_id) ansByField[a.field_id] = a; else if (a.point_id) (openByPoint[a.point_id] ||= []).push(a) }
    const signUrl = async (p: string | null) => {
      if (!p) return null
      const { data } = await supabase.storage.from(BUCKET).createSignedUrl(p, 3600)
      return data?.signedUrl || null
    }
    const tree = []
    for (const s of sections) {
      const pts = []
      for (const p of points.filter((x: any) => x.section_id === s.id)) {
        const respostas = []
        let tem = false
        for (const f of fields.filter((x: any) => x.point_id === p.id)) {
          const a = ansByField[f.id]
          const ok = a && (a.value_state || a.value_number != null || a.value_text || a.value_path)
          if (ok) tem = true
          respostas.push({ label: f.label, type: f.field_type, unit: f.unit,
            state: a?.value_state ?? null, number: a?.value_number ?? null, text: a?.value_text ?? null,
            url: a?.value_path ? await signUrl(a.value_path) : null,
            extras: await Promise.all((extrasByField[f.id] || []).map((pp: string) => signUrl(pp))) })
        }
        for (const o of (openByPoint[p.id] || [])) {
          tem = true
          respostas.push({ label: o.custom_label || 'Nota', type: 'open', unit: null,
            state: o.value_state ?? null, number: o.value_number ?? null, text: o.value_text ?? null,
            url: o.value_path ? await signUrl(o.value_path) : null })
        }
        if (tem) pts.push({ name: p.name, respostas })
      }
      if (pts.length) tree.push({ name: s.name, points: pts })
    }
    return { inspection: insp, sections: tree }
  })
}

export async function ppiRoutes(app: FastifyInstance) {

  // ══ ROTA PÚBLICA — relatório partilhado (SEM autenticação) ══
  // Acesso por token aleatório. Verifica expiração. Devolve APENAS
  // dados seguros: estado do carro e fotos — NUNCA dados pessoais
  // do cliente (nome, telefone). É um link partilhável.
  // O token aleatório é a credencial. Resolve token → inspeção com a ligação
  // directa (sem RLS, só para este passo); tudo o resto corre dentro do tenant.
  const porToken = async (token: string): Promise<{ erro: 404 | 410 | null; insp: any }> => {
    if (!token || token.length < 16 || token.length > 200) return { erro: 404, insp: null }
    const [row] = await sql`
      select id, tenant_id, level, status, done_at, started_at, share_expires_at, job_order_id,
             fuel_type, drivetrain, gearbox, summary_note, repair_requested_at, repair_lead_id
      from ppi_inspections where share_token = ${token}`
    if (!row) return { erro: 404, insp: null }
    if (!row.share_expires_at || new Date(row.share_expires_at) < new Date()) return { erro: 410, insp: null }
    return { erro: null, insp: row }
  }

  app.get('/public/ppi/:token', async (req: any, reply) => {
    // «exemplo» é o relatório de exemplo do site: uma fotografia da oficina de exemplo, e não dados ao vivo (ver demo.ts)
    if (req.params.token === 'exemplo') {
      const ex = await exemploDoSite('report')
      if (!ex) return reply.code(404).send({ error: 'Relatório não encontrado' })
      return reply.send({ ...ex, expiresAt: null, repairRequestedAt: null })
    }
    const r = await porToken(req.params.token)
    if (r.erro === 404) return reply.code(404).send({ error: 'Relatório não encontrado' })
    if (r.erro === 410) return reply.code(410).send({ error: 'Este link expirou', expired: true })
    const insp: any = r.insp

    return withTenant(insp.tenant_id, async (tx) => {
      const [extra] = await tx`
        select v.plate, v.brand, v.model, v.year, jo.km_entry,
               t.name as tenant_name, t.brand_primary_color as brand_primary, t.logo_url,
               t.phone as tenant_phone, t.address as tenant_address
        from job_orders jo
        join vehicles v on v.id = jo.vehicle_id
        join tenants t on t.id = jo.tenant_id
        where jo.id = ${insp.job_order_id}`
      Object.assign(insp, extra || {})
      const sections = await tx`select id, name, sort_order from ppi_sections where tenant_id = ${insp.tenant_id} and active = true order by sort_order, name`
      const points = await tx`select id, section_id, name, sort_order from ppi_points where tenant_id = ${insp.tenant_id} and active = true order by sort_order, name`
      const fields = await tx`select id, point_id, label, field_type, unit, sort_order from ppi_fields where tenant_id = ${insp.tenant_id} and active = true order by sort_order, label`
      const answers = await tx`select field_id, point_id, custom_label, value_state, value_number, value_text, value_path from ppi_answers where inspection_id = ${insp.id}`
      const extraAtts = await tx`select field_id, path from ppi_attachments where inspection_id = ${insp.id} order by sort_order`
      const urls = await signMany([...answers.map((a: any) => a.value_path), ...extraAtts.map((a: any) => a.path)])
      const extrasByField: Record<string, string[]> = {}
      for (const a of extraAtts) { const u = urls.get(a.path); if (a.field_id && u) (extrasByField[a.field_id] ||= []).push(u) }
      const ansByField: Record<string, any> = {}
      const openByPoint: Record<string, any[]> = {}
      for (const a of answers) { if (a.field_id) ansByField[a.field_id] = a; else if (a.point_id) (openByPoint[a.point_id] ||= []).push(a) }
      // O estado de um ponto é o pior dos seus estados (um «Mau» manda).
      const ORDEM = ['mau', 'aceitavel', 'bom', 'na']
      const tree = []
      for (const s of sections) {
        const pts = []
        for (const p of points.filter((x: any) => x.section_id === s.id)) {
          const respostas = []
          const estados: string[] = []
          for (const f of fields.filter((x: any) => x.point_id === p.id)) {
            const a = ansByField[f.id]
            const extras = extrasByField[f.id] || []
            const texto = (a?.value_text || '').trim()
            if (!(a?.value_state || a?.value_number != null || texto || a?.value_path || extras.length)) continue
            if (f.field_type === 'state' && a?.value_state) estados.push(a.value_state)
            respostas.push({ label: f.label, type: f.field_type, unit: f.unit,
              state: a?.value_state ?? null, number: a?.value_number ?? null, text: texto || null,
              url: a?.value_path ? (urls.get(a.value_path) || null) : null, extras })
          }
          for (const o of (openByPoint[p.id] || [])) {
            if (o.value_state) estados.push(o.value_state)
            respostas.push({ label: o.custom_label || 'Nota', type: 'open', unit: null,
              state: o.value_state ?? null, number: o.value_number ?? null, text: (o.value_text || '').trim() || null,
              url: o.value_path ? (urls.get(o.value_path) || null) : null, extras: [] })
          }
          if (respostas.length) pts.push({ id: p.id, name: p.name, state: ORDEM.find(v => estados.includes(v)) || null, respostas })
        }
        if (pts.length) tree.push({ id: s.id, name: s.name, points: pts })
      }
      // Só dados seguros — nada de cliente.
      return reply.send({
        vehicle: { plate: insp.plate, brand: insp.brand, model: insp.model, year: insp.year, km: insp.km_entry,
                   fuel: insp.fuel_type, drivetrain: insp.drivetrain, gearbox: insp.gearbox },
        level: insp.level, status: insp.status,
        date: insp.done_at || insp.started_at,
        expiresAt: insp.share_expires_at,
        tenant: { name: insp.tenant_name, brand: insp.brand_primary, logo: insp.logo_url, phone: insp.tenant_phone, address: insp.tenant_address },
        summary: insp.summary_note || null,
        repairRequestedAt: insp.repair_requested_at || null,
        sections: tree,
      })
    })
  })

  // ── Pedido de reparação a partir do relatório (SEM autenticação) ──
  // O PPI não se transforma sozinho em trabalho: o cliente pode PEDIR e a
  // oficina decide. O pedido entra nas Marcações como marcação simples
  // (o fluxo que já existe). Um pedido por inspeção: repetir actualiza-o.
  app.post('/public/ppi/:token/repair-request', { config: { rateLimit: { max: 6, timeWindow: '10 minutes' } } }, async (req: any, reply) => {
    const exemplo = req.params.token === 'exemplo'
    const r: any = exemplo ? { erro: (await exemploDoSite('report')) ? 0 : 404 } : await porToken(req.params.token)
    if (r.erro === 404) return reply.code(404).send({ error: 'Relatório não encontrado' })
    if (r.erro === 410) return reply.code(410).send({ error: 'Este link expirou', expired: true })
    const b = z.object({
      name: z.string().trim().min(2).max(120),
      phone: z.string().trim().min(6).max(30).regex(/\d{6,}/),
      note: z.string().trim().max(500).nullable().optional(),
    }).safeParse({ ...(req.body || {}), phone: String((req.body || {}).phone || '').replace(/[^\d+]/g, '') })
    if (!b.success) return reply.code(400).send({ error: 'Escreva o seu nome e um telefone para a oficina lhe ligar.' })
    // no exemplo do site o pedido não vai para lado nenhum: o que o visitante escreveu não se guarda
    if (exemplo) return reply.send({ ok: true, demo: true })
    const insp: any = r.insp
    return withTenant(insp.tenant_id, async (tx) => {
      const [car] = await tx`select v.plate, v.brand, v.model from job_orders jo join vehicles v on v.id = jo.vehicle_id where jo.id = ${insp.job_order_id}`
      const nota = 'Pedido pelo relatório do PPI: quer reparar na oficina os problemas encontrados.' + (b.data.note ? ` Mensagem: ${b.data.note}` : '')
      let leadId: string | null = insp.repair_lead_id
      const [aberto] = leadId ? await tx`select id from quick_bookings where id = ${leadId} and tenant_id = ${insp.tenant_id} and status = 'pending'` : []
      if (aberto) {
        await tx`update quick_bookings set customer_name = ${b.data.name}, customer_phone = ${b.data.phone}, note = ${nota}, updated_at = now()
                 where id = ${aberto.id} and tenant_id = ${insp.tenant_id}`
      } else {
        const [novo] = await tx`
          insert into quick_bookings (tenant_id, customer_name, customer_phone, make, model, plate, note, status)
          values (${insp.tenant_id}, ${b.data.name}, ${b.data.phone}, ${car?.brand ?? null}, ${car?.model ?? null}, ${car?.plate ?? null}, ${nota}, 'pending')
          returning id`
        leadId = novo.id
      }
      await tx`update ppi_inspections set repair_requested_at = now(), repair_lead_id = ${leadId} where id = ${insp.id} and tenant_id = ${insp.tenant_id}`
      await audit(tx, insp.tenant_id, null, 'ppi.repair_request', 'ppi_inspection', insp.id, { lead: leadId })
      return reply.send({ ok: true })
    })
  })


  // ── Modelo completo (para gestão e para montar o circuito) ──
  // Devolve secções → pontos → campos. Se vier ?level=, filtra ao nível.
  app.get('/ppi/template', { preHandler: [guard('reception:read')] }, async (req: any) => {
    const level = String(req.query?.level || '')
    // Caracterização do carro: se vier, esconde o que não se aplica.
    // Se não vier (ainda não caracterizado), mostra tudo — nunca
    // esconder por falta de informação.
    const fuel = String(req.query?.fuel || '')
    const drive = String(req.query?.drivetrain || '')
    return withTenant(req.user.tid, async (tx) => {
      const sections = await tx`
        select id, name, min_level, sort_order from ppi_sections
        where tenant_id = ${req.user.tid} and active = true order by sort_order, name`
      const points = await tx`
        select id, section_id, name, min_level, hint, applies_fuel, applies_drivetrain, sort_order from ppi_points
        where tenant_id = ${req.user.tid} and active = true order by sort_order, name`
      const fields = await tx`
        select id, point_id, label, field_type, unit, required, hint, sort_order from ppi_fields
        where tenant_id = ${req.user.tid} and active = true order by sort_order, label`

      // Aplica-se? Lista vazia/nula = aplica-se a tudo.
      const aplica = (lista: string[] | null, valor: string) =>
        !lista || lista.length === 0 || !valor || lista.includes(valor)

      // Montar árvore, filtrando por nível e pela caracterização.
      const okSec = (s: any) => !level || includesLevel(level, s.min_level)
      const okPt = (p: any) => (!level || includesLevel(level, p.min_level))
        && aplica(p.applies_fuel, fuel)
        && aplica(p.applies_drivetrain, drive)
      const tree = sections.filter(okSec).map((s: any) => ({
        ...s,
        points: points.filter((p: any) => p.section_id === s.id && okPt(p)).map((p: any) => ({
          ...p,
          fields: fields.filter((f: any) => f.point_id === p.id),
        })),
      })).filter((s: any) => s.points.length > 0)
      return { sections: tree }
    })
  })

  // ── Iniciar (ou obter) a inspeção de uma entrada ────────────
  app.post('/ppi/start', { preHandler: [guard('reception:read')] }, async (req: any, reply) => {
    const body = z.object({
      jobOrderId: z.string().uuid(),
      level: z.enum(['basic', 'standard', 'premium']).default('standard'),
    }).safeParse(req.body)
    if (!body.success) return reply.code(400).send({ error: 'Dados inválidos' })
    const { jobOrderId, level } = body.data
    return withTenant(req.user.tid, async (tx) => {
      // Uma inspeção por entrada — se já existe, devolve-a (não duplica).
      const [existe] = await tx`
        select id, level, status from ppi_inspections
        where job_order_id = ${jobOrderId} and tenant_id = ${req.user.tid} limit 1`
      if (existe) return reply.send(existe)
      // (v134) O nível é o do tipo de serviço de inspeção escolhido na entrada (a marca do tipo, e não o nome).
      // Sem tipo marcado, usa-se o nível pedido (por omissão, standard). Sem a migration 0106, ainda se lê do nome.
      let lvl = level
      if (await temM0106()) {
        const [svc] = await tx`
          select st.ppi_level from job_services js join service_types st on st.id = js.service_type_id and st.tenant_id = js.tenant_id
          where js.job_order_id = ${jobOrderId} and js.tenant_id = ${req.user.tid} and st.ppi_level is not null limit 1`
        if (svc?.ppi_level) lvl = svc.ppi_level
      } else {
        const [svc] = await tx`
          select type_name from job_services
          where job_order_id = ${jobOrderId} and type_name ilike '%PPI%' limit 1`
        const nome = (svc?.type_name || '').toLowerCase()
        if (nome.includes('premium')) lvl = 'premium'
        else if (nome.includes('básico') || nome.includes('basico')) lvl = 'basic'
        else if (nome.includes('standard')) lvl = 'standard'
      }
      const [insp] = await tx`
        insert into ppi_inspections (tenant_id, job_order_id, level, started_by)
        values (${req.user.tid}, ${jobOrderId}, ${lvl}, ${req.user.sub})
        returning id, level, status`
      await audit(tx, req.user.tid, req.user.sub, 'ppi.start', 'ppi_inspection', insp.id, { level: lvl })
      return reply.send(insp)
    })
  })

  // ── Mudar o nível (upgrade a meio) ──────────────────────────
  app.patch('/ppi/:id/level', { preHandler: [guard('reception:read')] }, async (req: any, reply) => {
    const { id } = req.params
    const body = z.object({ level: z.enum(['basic', 'standard', 'premium']) }).safeParse(req.body)
    if (!body.success) return reply.code(400).send({ error: 'Nível inválido' })
    return withTenant(req.user.tid, async (tx) => {
      await tx`update ppi_inspections set level = ${body.data.level} where id = ${id} and tenant_id = ${req.user.tid}`
      await audit(tx, req.user.tid, req.user.sub, 'ppi.level_change', 'ppi_inspection', id, { level: body.data.level })
      return reply.send({ ok: true })
    })
  })

  // ── Lista de todas as inspeções (o menu de PPIs) ────────────
  app.get('/ppi', { preHandler: [guard('reception:read')] }, async (req: any) => {
    const filtro = String(req.query?.status || '')  // '', 'in_progress', 'done'
    return withTenant(req.user.tid, async (tx) => {
      const base = tx`
        select i.id, i.job_order_id, i.level, i.status, i.started_at, i.done_at,
               jo.number as jo_number, v.plate, v.brand, v.model,
               c.full_name as customer_name,
               (select count(*) from ppi_answers a where a.inspection_id = i.id
                  and (a.value_state is not null or a.value_number is not null
                       or a.value_text is not null or a.value_path is not null)) as answered
        from ppi_inspections i
        join job_orders jo on jo.id = i.job_order_id
        join vehicles v on v.id = jo.vehicle_id
        join customers c on c.id = jo.customer_id
        where i.tenant_id = ${req.user.tid}`
      const rows = (filtro === 'in_progress' || filtro === 'done')
        ? await tx`
            select i.id, i.job_order_id, i.level, i.status, i.started_at, i.done_at,
                   jo.number as jo_number, v.plate, v.brand, v.model,
                   c.full_name as customer_name
            from ppi_inspections i
            join job_orders jo on jo.id = i.job_order_id
            join vehicles v on v.id = jo.vehicle_id
            join customers c on c.id = jo.customer_id
            where i.tenant_id = ${req.user.tid} and i.status = ${filtro}
            order by i.started_at desc`
        : await tx`
            select i.id, i.job_order_id, i.level, i.status, i.started_at, i.done_at,
                   jo.number as jo_number, v.plate, v.brand, v.model,
                   c.full_name as customer_name
            from ppi_inspections i
            join job_orders jo on jo.id = i.job_order_id
            join vehicles v on v.id = jo.vehicle_id
            join customers c on c.id = jo.customer_id
            where i.tenant_id = ${req.user.tid}
            order by (i.status = 'done'), i.started_at desc`
      return { inspections: rows }
    })
  })

  // ── Obter uma inspeção com as respostas já guardadas ────────
  app.get('/ppi/:id', { preHandler: [guard('reception:read')] }, async (req: any, reply) => {
    const { id } = req.params
    return withTenant(req.user.tid, async (tx) => {
      const [insp] = await tx`
        select i.id, i.job_order_id, i.level, i.status, i.started_at, i.done_at,
               i.share_token, i.share_expires_at,
               i.fuel_type, i.drivetrain, i.gearbox, i.characterised_at,
               i.summary_note, i.repair_requested_at,
               jo.number as jo_number, v.plate, v.brand, v.model, c.full_name as customer_name
        from ppi_inspections i
        join job_orders jo on jo.id = i.job_order_id
        join vehicles v on v.id = jo.vehicle_id
        join customers c on c.id = jo.customer_id
        where i.id = ${id} and i.tenant_id = ${req.user.tid}`
      if (!insp) return reply.code(404).send({ error: 'Inspeção não encontrada' })
      const answers = await tx`
        select field_id, point_id, custom_label, value_state, value_number, value_text, value_path
        from ppi_answers where inspection_id = ${id}`
      // URLs assinadas para anexos guardados.
      const withUrls = await Promise.all(answers.map(async (a: any) => {
        let url = null
        if (a.value_path) {
          const { data } = await supabase.storage.from(BUCKET).createSignedUrl(a.value_path, 3600)
          url = data?.signedUrl || null
        }
        return { ...a, value_url: url }
      }))
      // Anexos extra (várias fotos por campo).
      const atts = await tx`select id, field_id, point_id, path, caption, sort_order from ppi_attachments where inspection_id = ${id} order by field_id, sort_order`
      const attsWithUrls = await Promise.all(atts.map(async (a: any) => {
        const { data } = await supabase.storage.from(BUCKET).createSignedUrl(a.path, 3600)
        return { ...a, url: data?.signedUrl || null }
      }))
      const [regras] = await tx`select ppi_require_states, ppi_evidence from tenants where id = ${req.user.tid}`
      return reply.send({ ...insp, answers: withUrls, attachments: attsWithUrls,
        rules: { requireStates: !!regras?.ppi_require_states, evidence: regras?.ppi_evidence || 'none' } })
    })
  })

  // ── AUTOSAVE de uma resposta (campo a campo) ────────────────
  // O coração do "nada se perde": cada valor sobe assim que se mete.
  // Upsert por (inspection_id, field_id) — a última resposta manda.
  // ── Caracterização do veículo (primeiro passo do workflow) ──
  app.put('/ppi/:id/characterise', { preHandler: [guard('reception:read')] }, async (req: any, reply) => {
    const { id } = req.params
    const body = z.object({
      fuelType: z.enum(['gasolina', 'diesel', 'hibrido', 'eletrico']).nullable().optional(),
      drivetrain: z.enum(['2wd', '4x4_desligavel', '4x4_permanente', '4x4']).nullable().optional(),  // '4x4' = legado
      gearbox: z.enum(['manual', 'automatica']).nullable().optional(),
    }).safeParse(req.body || {})
    if (!body.success) return reply.code(400).send({ error: 'Dados inválidos' })
    const d = body.data
    return withTenant(req.user.tid, async (tx) => {
      const [insp] = await tx`select id from ppi_inspections where id = ${id} and tenant_id = ${req.user.tid}`
      if (!insp) return reply.code(404).send({ error: 'Inspeção não encontrada' })
      await tx`
        update ppi_inspections set
          fuel_type = ${d.fuelType ?? null},
          drivetrain = ${d.drivetrain ?? null},
          gearbox = ${d.gearbox ?? null},
          characterised_at = now()
        where id = ${id}`
      return reply.send({ ok: true })
    })
  })

  app.put('/ppi/:id/answer', { preHandler: [guard('reception:read')] }, async (req: any, reply) => {
    const { id } = req.params
    const body = z.object({
      fieldId: z.string().uuid().optional(),      // ausente = campo aberto
      pointId: z.string().uuid().optional(),
      customLabel: z.string().optional(),          // para campos abertos
      valueState: z.enum(['bom', 'aceitavel', 'mau', 'na']).nullable().optional(),
      valueNumber: z.number().nullable().optional(),
      valueText: z.string().nullable().optional(),
      valuePath: z.string().nullable().optional(), // caminho do anexo já subido
    }).safeParse(req.body)
    if (!body.success) return reply.code(400).send({ error: 'Dados inválidos' })
    const d = body.data
    return withTenant(req.user.tid, async (tx) => {
      if (d.fieldId) {
        // Campo do modelo: upsert pela chave única (inspection, field).
        await tx`
          insert into ppi_answers (tenant_id, inspection_id, field_id, point_id, value_state, value_number, value_text, value_path, updated_by, updated_at)
          values (${req.user.tid}, ${id}, ${d.fieldId}, ${d.pointId || null},
                  ${d.valueState ?? null}, ${d.valueNumber ?? null}, ${d.valueText ?? null}, ${d.valuePath ?? null},
                  ${req.user.sub}, now())
          on conflict (inspection_id, field_id) do update set
            value_state = ${d.valueState ?? null}, value_number = ${d.valueNumber ?? null},
            value_text = ${d.valueText ?? null},
            value_path = coalesce(${d.valuePath ?? null}, ppi_answers.value_path),
            updated_by = ${req.user.sub}, updated_at = now()`
      } else {
        // Campo aberto (sem field_id): insere sempre um novo registo.
        await tx`
          insert into ppi_answers (tenant_id, inspection_id, point_id, custom_label, value_state, value_number, value_text, value_path, updated_by)
          values (${req.user.tid}, ${id}, ${d.pointId || null}, ${d.customLabel || null},
                  ${d.valueState ?? null}, ${d.valueNumber ?? null}, ${d.valueText ?? null}, ${d.valuePath ?? null}, ${req.user.sub})`
      }
      return reply.send({ ok: true })
    })
  })

  // ── Presign para anexo (foto ou ficheiro PDF) ───────────────
  // ── Anexos múltiplos: registar uma foto extra num campo ────
  app.post('/ppi/:id/attachments', { preHandler: [guard('reception:read')] }, async (req: any, reply) => {
    const { id } = req.params
    const body = z.object({
      fieldId: z.string().uuid(),
      pointId: z.string().uuid().nullable().optional(),
      path: z.string().min(3),
      caption: z.string().max(200).nullable().optional(),
    }).safeParse(req.body)
    if (!body.success) return reply.code(400).send({ error: 'Dados inválidos' })
    const d = body.data
    return withTenant(req.user.tid, async (tx) => {
      const [insp] = await tx`select id from ppi_inspections where id = ${id} and tenant_id = ${req.user.tid}`
      if (!insp) return reply.code(404).send({ error: 'Inspeção não encontrada' })
      const [{ n }] = await tx`select coalesce(max(sort_order),0)+1 as n from ppi_attachments where inspection_id = ${id} and field_id = ${d.fieldId}`
      const [row] = await tx`
        insert into ppi_attachments (tenant_id, inspection_id, field_id, point_id, path, caption, sort_order)
        values (${req.user.tid}, ${id}, ${d.fieldId}, ${d.pointId ?? null}, ${d.path}, ${d.caption ?? null}, ${n})
        returning id, path, caption, sort_order`
      const { data } = await supabase.storage.from(BUCKET).createSignedUrl(row.path, 3600)
      return reply.send({ ...row, url: data?.signedUrl || null })
    })
  })

  // ── Apagar uma foto extra ──────────────────────────────────
  app.delete('/ppi/:id/attachments/:attId', { preHandler: [guard('reception:read')] }, async (req: any, reply) => {
    const { id, attId } = req.params
    return withTenant(req.user.tid, async (tx) => {
      await tx`delete from ppi_attachments where id = ${attId} and inspection_id = ${id} and tenant_id = ${req.user.tid}`
      return reply.send({ ok: true })
    })
  })

  // ── Resumo para o cliente (aparece no topo do relatório) ────
  app.put('/ppi/:id/summary', { preHandler: [guard('reception:read')] }, async (req: any, reply) => {
    const b = z.object({ text: z.string().max(1500).nullable() }).safeParse(req.body)
    if (!b.success) return reply.code(400).send({ error: 'O resumo é demasiado comprido (máximo 1500 caracteres).' })
    return withTenant(req.user.tid, async (tx) => {
      const r = await tx`update ppi_inspections set summary_note = ${b.data.text?.trim() || null}
                         where id = ${req.params.id} and tenant_id = ${req.user.tid} returning id`
      if (!r.length) return reply.code(404).send({ error: 'Inspeção não encontrada' })
      return reply.send({ ok: true })
    })
  })

  app.post('/ppi/:id/attach/presign', { preHandler: [guard('reception:read')] }, async (req: any, reply) => {
    const { id } = req.params
    const body = z.object({
      fieldId: z.string().uuid(),
      contentType: z.string().default('image/jpeg'),
    }).safeParse(req.body)
    if (!body.success) return reply.code(400).send({ error: 'Dados inválidos' })
    const ext = body.data.contentType.includes('pdf') ? 'pdf'
      : body.data.contentType.includes('png') ? 'png' : 'jpg'
    const path = `${req.user.tid}/ppi/${id}/${body.data.fieldId}-${Date.now()}.${ext}`
    const { data, error } = await supabase.storage.from(BUCKET).createSignedUploadUrl(path)
    if (error) return reply.code(500).send({ error: 'Falha ao preparar upload' })
    return reply.send({ uploadUrl: data.signedUrl, path })
  })

  // ── Concluir a inspeção ─────────────────────────────────────
  // ── Relatório estruturado (modelo + respostas) para o cliente ─
  // Junta a árvore secções→pontos→campos com as respostas, já com
  // URLs de fotos/anexos, e só os pontos que têm alguma resposta —
  // é o que se apresenta ao comprador.
  app.get('/ppi/:id/report', { preHandler: [guard('reception:read')] }, async (req: any, reply) => {
    const { id } = req.params
    const data = await buildPpiReportData(req.user.tid, id)
    if (!data) return reply.code(404).send({ error: 'Inspeção não encontrada' })
    return reply.send(data)
  })

  // ── Gerar o PDF do relatório e devolver o link ──────────────
  app.get('/ppi/:id/pdf', { preHandler: [guard('reception:read')] }, async (req: any, reply) => {
    const { id } = req.params
    const reportData = await buildPpiReportData(req.user.tid, id)
    if (!reportData) return reply.code(404).send({ error: 'Inspeção não encontrada' })
    try {
      const path = await generatePpiReport(req.user.tid, id, reportData)
      const { data, error } = await supabase.storage.from(BUCKET).createSignedUrl(path, 3600)
      if (error || !data) return reply.code(500).send({ error: 'Falha ao obter o PDF' })
      return reply.send({ url: data.signedUrl })
    } catch (e: any) {
      req.log?.error({ err: e }, 'ppi pdf falhou')
      return reply.code(500).send({ error: 'Falha ao gerar o relatório', detail: String(e?.message || e) })
    }
  })

  // ── Gerar (ou obter) o link público de partilha ────────────
  app.post('/ppi/:id/share', { preHandler: [guard('config:manage')] }, async (req: any, reply) => {
    const { id } = req.params
    const body = z.object({ days: z.number().min(1).max(365).default(30) }).safeParse(req.body || {})
    const days = body.success ? body.data.days : 30
    return withTenant(req.user.tid, async (tx) => {
      const [insp] = await tx`select id, share_token from ppi_inspections where id = ${id} and tenant_id = ${req.user.tid}`
      if (!insp) return reply.code(404).send({ error: 'Inspeção não encontrada' })
      // Token aleatório longo e não adivinhável.
      const token = insp.share_token || (await import('crypto')).randomBytes(24).toString('base64url')
      const expires = new Date(Date.now() + days * 24 * 60 * 60 * 1000).toISOString()
      await tx`update ppi_inspections set share_token = ${token}, share_expires_at = ${expires} where id = ${id} and tenant_id = ${req.user.tid}`
      await audit(tx, req.user.tid, req.user.sub, 'ppi.share', 'ppi_inspection', id, { days })
      return reply.send({ token, expiresAt: expires })
    })
  })

  // ── Revogar o link público ──────────────────────────────────
  app.delete('/ppi/:id/share', { preHandler: [guard('config:manage')] }, async (req: any, reply) => {
    const { id } = req.params
    return withTenant(req.user.tid, async (tx) => {
      await tx`update ppi_inspections set share_token = null, share_expires_at = null where id = ${id} and tenant_id = ${req.user.tid}`
      return reply.send({ ok: true })
    })
  })

  app.post('/ppi/:id/done', { preHandler: [guard('reception:read')] }, async (req: any, reply) => {
    const { id } = req.params
    return withTenant(req.user.tid, async (tx) => {
      const [insp] = await tx`select id, level, fuel_type, drivetrain from ppi_inspections where id = ${id} and tenant_id = ${req.user.tid}`
      if (!insp) return reply.code(404).send({ error: 'Inspeção não encontrada' })

      // O que falta para fechar (v112): obrigatórios, estados por responder
      // e problemas sem prova — conforme as regras da oficina.
      const [regras] = await tx`select ppi_require_states, ppi_evidence from tenants where id = ${req.user.tid}`
      const campos = await tx`
        select f.id, f.label, f.field_type, f.required, p.id as point_id, p.name as point_name, s.name as section_name,
               p.min_level as p_level, s.min_level as s_level, p.applies_fuel, p.applies_drivetrain
        from ppi_fields f
        join ppi_points p on p.id = f.point_id
        join ppi_sections s on s.id = p.section_id
        where f.tenant_id = ${req.user.tid} and f.active = true and p.active = true and s.active = true
        order by s.sort_order, p.sort_order, f.sort_order`
      const aplica = (lista: string[] | null, valor: string | null) =>
        !lista || lista.length === 0 || !valor || lista.includes(valor)
      const doCarro = campos.filter((f: any) =>
        includesLevel(insp.level, f.s_level) && includesLevel(insp.level, f.p_level)
        && aplica(f.applies_fuel, insp.fuel_type)
        && aplica(f.applies_drivetrain, insp.drivetrain))
      const resp = await tx`
        select field_id, value_state, value_number, value_text, value_path from ppi_answers
        where inspection_id = ${id} and field_id is not null`
      const extras = await tx`select distinct field_id from ppi_attachments where inspection_id = ${id}`
      const R = new Map<string, any>(resp.map((a: any) => [a.field_id, a] as [string, any]))
      const comExtra = new Set(extras.map((a: any) => a.field_id))
      const cheio = (f: any) => { const a = R.get(f.id); return !!(a && (a.value_path || a.value_state || a.value_number != null || (a.value_text || '').trim())) }
      const faltam: any[] = []
      const porPonto = new Map<string, any[]>()
      for (const f of doCarro) { if (!porPonto.has(f.point_id)) porPonto.set(f.point_id, []); porPonto.get(f.point_id)!.push(f) }
      const exigeProva = regras?.ppi_evidence === 'bad' ? ['mau'] : regras?.ppi_evidence === 'bad_fair' ? ['mau', 'aceitavel'] : []
      for (const fs of porPonto.values()) {
        for (const f of fs) {
          if (f.required && !cheio(f)) faltam.push({ section: f.section_name, point: f.point_name, label: f.label, kind: 'required' })
          else if (regras?.ppi_require_states && f.field_type === 'state' && !R.get(f.id)?.value_state)
            faltam.push({ section: f.section_name, point: f.point_name, label: f.label, kind: 'state' })
        }
        const problema = fs.some((f: any) => f.field_type === 'state' && exigeProva.includes(R.get(f.id)?.value_state))
        const deProva = fs.filter((f: any) => ['photo', 'file', 'text'].includes(f.field_type))
        if (problema && deProva.length && !deProva.some((f: any) => comExtra.has(f.id) || R.get(f.id)?.value_path || (R.get(f.id)?.value_text || '').trim()))
          faltam.push({ section: fs[0].section_name, point: fs[0].point_name, label: 'Foto ou nota do problema', kind: 'evidence' })
      }
      if (faltam.length) {
        return reply.code(400).send({
          error: faltam.length === 1 ? 'Falta 1 item para fechar a inspeção' : `Faltam ${faltam.length} itens para fechar a inspeção`,
          missing: faltam,
        })
      }

      await tx`update ppi_inspections set status = 'done', done_at = now() where id = ${id} and tenant_id = ${req.user.tid}`
      await audit(tx, req.user.tid, req.user.sub, 'ppi.done', 'ppi_inspection', id, {})
      return reply.send({ ok: true })
    })
  })
}
