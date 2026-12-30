// ============================================================
// Orçamento — novo workflow, passo 3 (v110)
//
// O orçamento "vivo" são os próprios serviços, peças e linhas do
// carro. Enviar ao cliente grava uma FOTOGRAFIA (versão). O cliente
// aprova o orçamento inteiro ou pede alterações — nunca linha a
// linha, porque mexer nas linhas obriga a refazer a mão-de-obra.
//
// Preços: só quem tem pricing:manage. A gestão (os:manage) vê o
// estado, regista a resposta do cliente e anexa cotações de
// fornecedores, mas não vê valores de venda.
// ============================================================
import { FastifyInstance } from 'fastify'
import { z } from 'zod'
import PDFDocument from 'pdfkit'
import { withTenant, audit, can, supabase, BUCKET, fusoDe, FUSO_PADRAO, dataSo } from '../lib/core.js'

function guard(perm: string) {
  return async (req: any, reply: any) => {
    try { await req.jwtVerify() } catch { return reply.code(401).send({ error: 'Não autenticado' }) }
    if (!can(req.user.perms, perm)) return reply.code(403).send({ error: 'Sem permissão', needed: perm })
  }
}
const TIPOS: Record<string, string> = { 'application/pdf': 'pdf', 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' }
const ENVIADO = 'O orçamento já foi enviado ao cliente. Para mexer nos valores, regista primeiro que o cliente pediu alterações.'
const n2 = (v: any) => Math.round((Number(v) || 0) * 100) / 100
const VIAS = ['WhatsApp', 'Telefone', 'Presencial', 'Email', 'Outro']

// O IVA de um carro (v123). Nem todo o trabalho é cobrado com IVA: cada orçamento diz se leva
// (job_orders.charge_vat); enquanto ninguém disser, segue o que a oficina escolheu em Definições
// (tenants.quote_vat_default). Uma oficina com a taxa a zero nunca cobra.
//   cobra        este carro leva IVA
//   taxa         a taxa a aplicar a este carro (0 se não leva)
//   taxaOficina  a taxa da oficina, leve o carro IVA ou não
export async function ivaDoCarro(tx: any, tid: string, joId: string): Promise<{ cobra: boolean; taxa: number; taxaOficina: number }> {
  const [r] = await tx`select t.vat_rate, t.quote_vat_default, jo.charge_vat
                       from job_orders jo join tenants t on t.id = jo.tenant_id where jo.id = ${joId} and jo.tenant_id = ${tid}`
  const taxaOficina = Number(r?.vat_rate || 0)
  const cobra = taxaOficina > 0 && ((r?.charge_vat ?? r?.quote_vat_default ?? true) === true)
  return { cobra, taxa: cobra ? taxaOficina : 0, taxaOficina }
}

// Monta o orçamento vivo de um carro: serviços (mão-de-obra), peças, outras
// linhas, total, e o que ainda falta para poder ser enviado.
export async function buildQuote(tx: any, tid: string, joId: string) {
  const [t] = await tx`select labor_rate, quote_reminders, vat_rate from tenants where id = ${tid}`
  const iva = await ivaDoCarro(tx, tid, joId)
  const services = await tx`
    select s.id, s.type_name, s.price, s.labor_hours, s.labor_rate, s.status, s.cause_id, s.outsourced
    from job_services s where s.job_order_id = ${joId} and s.tenant_id = ${tid} and s.status <> 'not_done' order by s.created_at`
  const items = services.length ? await tx`
    select i.id, i.job_service_id, i.kind, i.label, i.qty, i.unit, i.price, i.unit_price, i.stock_item_id
    from job_service_items i where i.tenant_id = ${tid} and i.job_service_id = any(${services.map((s: any) => s.id)}) order by i.created_at` : []
  const lines = await tx`select id, label, amount, skipped from job_quote_lines where job_order_id = ${joId} and tenant_id = ${tid} order by created_at`
  const reminders: string[] = t?.quote_reminders || []

  const pending: string[] = []
  if (services.length === 0) pending.push('Ainda não há serviços neste carro.')
  for (const s of services as any[]) if (s.price == null) pending.push(`Falta a mão-de-obra de "${s.type_name}" (põe 0 se não tiver).`)
  const semPreco = (items as any[]).filter(i => i.price == null).length
  if (semPreco) pending.push(semPreco === 1 ? 'Há 1 peça sem preço.' : `Há ${semPreco} peças sem preço.`)
  for (const r of reminders) {
    const l = (lines as any[]).find(x => x.label.toLowerCase() === r.toLowerCase())
    if (!l || (!l.skipped && l.amount == null)) pending.push(`Falta "${r}": põe o valor ou marca que não se aplica.`)
  }
  let total = 0
  for (const s of services as any[]) total += Number(s.price) || 0
  for (const i of items as any[]) total += Number(i.price) || 0
  for (const l of lines as any[]) if (!l.skipped) total += Number(l.amount) || 0
  // Os preços dão-se sempre sem IVA; o IVA soma-se no fim — se este orçamento levar IVA (vatRate fica a 0 se não leva).
  const vatRate = iva.taxa, subtotal = n2(total), vat = n2(subtotal * vatRate / 100)
  return { laborRate: Number(t?.labor_rate || 0), reminders, services, items, lines, pending, subtotal, vatRate, vat, total: n2(subtotal + vat),
           chargeVat: iva.cobra, workshopVatRate: iva.taxaOficina }
}

// Soma das outras linhas do orçamento (para o total a cobrar).
export async function quoteLinesTotal(tx: any, tid: string, joIds: string[]): Promise<number> {
  if (!joIds.length) return 0
  const [r] = await tx`select coalesce(sum(amount), 0) as t from job_quote_lines where tenant_id = ${tid} and job_order_id = any(${joIds}) and skipped = false`
  return Number(r?.t || 0)
}


const joDe = (tx: any, tid: string, joId: string) => tx`select id, number, status from job_orders where id = ${joId} and tenant_id = ${tid}`

export async function quoteRoutes(app: FastifyInstance) {

  // ── Ver ─────────────────────────────────────────────────────
  // Dono: tudo. Gestão: estado, versões (sem valores) e cotações.
  app.get('/os/:joId/quote', { preHandler: [guard('reception:read')] }, async (req: any, reply) => {
    const { joId } = req.params
    const dono = can(req.user.perms, 'pricing:manage'), gestao = can(req.user.perms, 'os:manage')
    if (!dono && !gestao) return reply.code(403).send({ error: 'Sem permissão', needed: 'os:manage' })
    const r = await withTenant(req.user.tid, async (tx) => {
      const [jo] = await joDe(tx, req.user.tid, joId)
      if (!jo) return null
      const versions = await tx`
        select q.id, q.version, q.status, q.total, q.sent_at, q.decided_at, q.decided_via, q.decided_note,
               us.full_name as sent_by_name, ud.full_name as decided_by_name ${dono ? tx`, q.snapshot` : tx``}
        from job_quotes q left join users us on us.id = q.sent_by left join users ud on ud.id = q.decided_by
        where q.job_order_id = ${joId} and q.tenant_id = ${req.user.tid} order by q.version desc`
      const files = await tx`
        select f.id, f.path, f.file_name, f.content_type, f.created_at, u.full_name as by_name, f.uploaded_by
        from job_quote_files f left join users u on u.id = f.uploaded_by
        where f.job_order_id = ${joId} and f.tenant_id = ${req.user.tid} order by f.created_at`
      const draft = dono ? await buildQuote(tx, req.user.tid, joId) : null
      return { jo, versions, files, draft }
    })
    if (!r) return reply.code(404).send({ error: 'Carro não encontrado' })
    const files = await Promise.all(r.files.map(async (f: any) => {
      let url: string | null = null
      try { const { data } = await supabase.storage.from(BUCKET).createSignedUrl(f.path, 3600); url = data?.signedUrl || null } catch {}
      return { id: f.id, name: f.file_name, type: f.content_type, at: f.created_at, by: f.by_name, mine: f.uploaded_by === req.user.sub, url }
    }))
    const versions = r.versions.map((v: any) => dono ? v : { ...v, total: undefined })
    return { status: r.jo.status, canPrice: dono, draft: r.draft, versions, files, vias: VIAS, locked: r.jo.status === 'quote_sent' }
  })

  // ── Mão-de-obra de um serviço: horas × taxa, ou preço fixo ──
  app.post('/os/services/:sid/labor', { preHandler: [guard('pricing:manage')] }, async (req: any, reply) => {
    const b = z.object({ hours: z.number().min(0).max(500).nullable().optional(), fixedPrice: z.number().min(0).nullable().optional() }).safeParse(req.body)
    if (!b.success) return reply.code(400).send({ error: 'Valor inválido.' })
    const d = b.data
    return withTenant(req.user.tid, async (tx) => {
      const [s] = await tx`select s.id, s.job_order_id, jo.status from job_services s join job_orders jo on jo.id = s.job_order_id
                           where s.id = ${req.params.sid} and s.tenant_id = ${req.user.tid}`
      if (!s) return reply.code(404).send({ error: 'Serviço não encontrado' })
      if (s.status === 'quote_sent') return reply.code(409).send({ error: ENVIADO })
      if (d.hours != null) {
        const [t] = await tx`select labor_rate from tenants where id = ${req.user.tid}`
        const rate = Number(t?.labor_rate || 0)
        await tx`update job_services set labor_hours = ${d.hours}, labor_rate = ${rate}, price = ${n2(d.hours * rate)} where id = ${s.id} and tenant_id = ${req.user.tid}`
      } else {
        await tx`update job_services set labor_hours = null, labor_rate = null, price = ${d.fixedPrice ?? null} where id = ${s.id} and tenant_id = ${req.user.tid}`
      }
      await audit(tx, req.user.tid, req.user.sub, 'quote.labor', 'job_service', s.id, d)
      return reply.send({ ok: true })
    })
  })

  // ── Preço de uma peça ───────────────────────────────────────
  // (v127) O preço escreve-se POR UNIDADE (unitPrice) e a linha vale quantidade × preço unitário.
  // { price } continua a aceitar-se: é o preço da linha inteira, como antes (fica com preço unitário se a conta der certa).
  app.post('/os/items/:iid/price', { preHandler: [guard('pricing:manage')] }, async (req: any, reply) => {
    const b = z.object({ price: z.number().min(0).nullable().optional(), unitPrice: z.number().min(0).nullable().optional() }).safeParse(req.body)
    if (!b.success || (b.data.price === undefined && b.data.unitPrice === undefined)) return reply.code(400).send({ error: 'Valor inválido.' })
    return withTenant(req.user.tid, async (tx) => {
      const [i] = await tx`select i.id, i.qty, jo.status from job_service_items i join job_services s on s.id = i.job_service_id join job_orders jo on jo.id = s.job_order_id
                           where i.id = ${req.params.iid} and i.tenant_id = ${req.user.tid}`
      if (!i) return reply.code(404).send({ error: 'Peça não encontrada' })
      if (i.status === 'quote_sent') return reply.code(409).send({ error: ENVIADO })
      const q = Number(i.qty) > 0 ? Number(i.qty) : 1
      let un: number | null, linha: number | null
      if (b.data.unitPrice !== undefined) { un = b.data.unitPrice; linha = un == null ? null : n2(q * un) }
      else { linha = b.data.price ?? null; un = linha == null ? null : n2(linha / q); if (un != null && n2(un * q) !== n2(linha)) un = null }
      await tx`update job_service_items set price = ${linha}, unit_price = ${un} where id = ${i.id} and tenant_id = ${req.user.tid}`
      return reply.send({ ok: true, price: linha, unitPrice: un })
    })
  })

  // ── Outras linhas (consumíveis, diagnóstico, transporte…) ───
  app.post('/os/:joId/quote/lines', { preHandler: [guard('pricing:manage')] }, async (req: any, reply) => {
    const b = z.object({ label: z.string().trim().min(2).max(80), amount: z.number().min(0).nullable().optional(), skipped: z.boolean().optional() }).safeParse(req.body)
    if (!b.success) return reply.code(400).send({ error: 'Escreve o nome da linha.' })
    const d = b.data, { joId } = req.params
    return withTenant(req.user.tid, async (tx) => {
      const [jo] = await joDe(tx, req.user.tid, joId)
      if (!jo) return reply.code(404).send({ error: 'Carro não encontrado' })
      if (jo.status === 'quote_sent') return reply.code(409).send({ error: ENVIADO })
      // uma linha por nome: escrever de novo actualiza
      const [ex] = await tx`select id from job_quote_lines where job_order_id = ${joId} and tenant_id = ${req.user.tid} and lower(label) = ${d.label.toLowerCase()}`
      if (ex) await tx`update job_quote_lines set amount = ${d.skipped ? null : (d.amount ?? null)}, skipped = ${!!d.skipped} where id = ${ex.id} and tenant_id = ${req.user.tid}`
      else await tx`insert into job_quote_lines (tenant_id, job_order_id, label, amount, skipped, created_by)
                    values (${req.user.tid}, ${joId}, ${d.label}, ${d.skipped ? null : (d.amount ?? null)}, ${!!d.skipped}, ${req.user.sub})`
      return reply.send({ ok: true })
    })
  })

  app.delete('/os/quote/lines/:id', { preHandler: [guard('pricing:manage')] }, async (req: any, reply) => {
    return withTenant(req.user.tid, async (tx) => {
      const [l] = await tx`select l.id, jo.status from job_quote_lines l join job_orders jo on jo.id = l.job_order_id where l.id = ${req.params.id} and l.tenant_id = ${req.user.tid}`
      if (!l) return reply.code(404).send({ error: 'Linha não encontrada' })
      if (l.status === 'quote_sent') return reply.code(409).send({ error: ENVIADO })
      await tx`delete from job_quote_lines where id = ${l.id} and tenant_id = ${req.user.tid}`
      return reply.send({ ok: true })
    })
  })

  // ── Este orçamento leva IVA? (v123) ─────────────────────────
  // Só o dono. Enquanto o orçamento está com o cliente não se mexe (como nos preços); depois de pago também não.
  app.post('/os/:joId/quote/vat', { preHandler: [guard('pricing:manage')] }, async (req: any, reply) => {
    const b = z.object({ charge: z.boolean() }).safeParse(req.body)
    if (!b.success) return reply.code(400).send({ error: 'Diz se este orçamento leva IVA.' })
    const { joId } = req.params
    return withTenant(req.user.tid, async (tx) => {
      const [jo] = await tx`select id, number, status, payment_status from job_orders where id = ${joId} and tenant_id = ${req.user.tid}`
      if (!jo) return reply.code(404).send({ error: 'Carro não encontrado' })
      if (jo.status === 'quote_sent') return reply.code(409).send({ error: ENVIADO })
      if (jo.status === 'cancelled') return reply.code(409).send({ error: 'Este carro foi arquivado.' })
      if (jo.payment_status === 'paid') return reply.code(409).send({ error: 'Este carro já está pago. Para mudar o IVA, desmarca primeiro o pagamento.' })
      const antes = await ivaDoCarro(tx, req.user.tid, joId)
      if (!(antes.taxaOficina > 0)) return reply.code(409).send({ error: 'A oficina tem a taxa de IVA a zero (Definições): nenhum orçamento leva IVA.' })
      await tx`update job_orders set charge_vat = ${b.data.charge}, updated_at = now() where id = ${joId} and tenant_id = ${req.user.tid}`
      await audit(tx, req.user.tid, req.user.sub, 'quote.vat', 'job_order', joId, { number: jo.number, comIva: b.data.charge })
      const q = await buildQuote(tx, req.user.tid, joId)
      return reply.send({ ok: true, chargeVat: q.chargeVat, subtotal: q.subtotal, vat: q.vat, total: q.total })
    })
  })

  // ── Enviar ao cliente: grava a versão ───────────────────────
  // (v123) Com { approved: true } grava a versão já como aprovada: o cliente disse que sim ali mesmo, ao balcão
  // ou ao telefone, e o dono não tem de «enviar» primeiro para depois «registar a resposta».
  app.post('/os/:joId/quote/send', { preHandler: [guard('pricing:manage')] }, async (req: any, reply) => {
    const { joId } = req.params
    const b = z.object({ approved: z.boolean().optional(), via: z.string().trim().max(40).optional() }).safeParse(req.body || {})
    if (!b.success) return reply.code(400).send({ error: 'Dados inválidos' })
    const jaAprovado = b.data.approved === true, via = b.data.via || 'Presencial'
    return withTenant(req.user.tid, async (tx) => {
      const [jo] = await joDe(tx, req.user.tid, joId)
      if (!jo) return reply.code(404).send({ error: 'Carro não encontrado' })
      if (jo.status !== 'awaiting_quote') return reply.code(409).send({ error: jo.status === 'quote_sent' ? 'Este orçamento já foi enviado.' : 'Este carro não está na fase de orçamento.' })
      const q = await buildQuote(tx, req.user.tid, joId)
      if (q.pending.length) return reply.code(400).send({ error: 'O orçamento ainda não está completo.', pending: q.pending })
      const [{ v }] = await tx`select coalesce(max(version), 0) + 1 as v from job_quotes where job_order_id = ${joId} and tenant_id = ${req.user.tid}`
      const snapshot = { laborRate: q.laborRate, services: q.services, items: q.items, lines: q.lines, subtotal: q.subtotal, vatRate: q.vatRate, vat: q.vat,
                         chargeVat: q.chargeVat, workshopVatRate: q.workshopVatRate }
      const novo = jaAprovado ? 'approved' : 'quote_sent'
      await tx`insert into job_quotes (tenant_id, job_order_id, version, status, total, snapshot, sent_by, decided_by, decided_at, decided_via)
               values (${req.user.tid}, ${joId}, ${v}, ${jaAprovado ? 'approved' : 'sent'}, ${q.total}, ${JSON.stringify(snapshot)}::jsonb, ${req.user.sub},
                       ${jaAprovado ? req.user.sub : null}, ${jaAprovado ? tx`now()` : null}, ${jaAprovado ? via : null})`
      await tx`update job_orders set status = ${novo}::jo_status, updated_at = now() where id = ${joId} and tenant_id = ${req.user.tid}`
      await tx`insert into jo_state_log (tenant_id, job_order_id, from_status, to_status, changed_by) values (${req.user.tid}, ${joId}, 'awaiting_quote', ${novo}, ${req.user.sub})`
      await audit(tx, req.user.tid, req.user.sub, jaAprovado ? 'quote.approved' : 'quote.send', 'job_order', joId, { number: jo.number, versao: v, total: q.total, ...(jaAprovado ? { via, numSoPasso: true } : {}) })
      return reply.send({ ok: true, version: v, total: q.total, approved: jaAprovado })
    })
  })

  // ── Resposta do cliente: aprova TUDO ou pede alterações ─────
  const decidir = (aprovado: boolean) => async (req: any, reply: any) => {
    const b = z.object({ via: z.string().trim().max(40).optional(), note: z.string().trim().max(600).nullable().optional() }).safeParse(req.body || {})
    if (!b.success) return reply.code(400).send({ error: 'Dados inválidos' })
    const d = b.data, { joId } = req.params
    if (aprovado && !d.via) return reply.code(400).send({ error: 'Indica por que via o cliente aprovou.' })
    if (!aprovado && (d.note || '').length < 3) return reply.code(400).send({ error: 'Escreve o que o cliente quer alterar.' })
    return withTenant(req.user.tid, async (tx) => {
      const [jo] = await joDe(tx, req.user.tid, joId)
      if (!jo) return reply.code(404).send({ error: 'Carro não encontrado' })
      if (jo.status !== 'quote_sent') return reply.code(409).send({ error: 'Não há orçamento enviado à espera de resposta.' })
      const [q] = await tx`select id, version from job_quotes where job_order_id = ${joId} and tenant_id = ${req.user.tid} and status = 'sent' order by version desc limit 1`
      if (!q) return reply.code(409).send({ error: 'Não há orçamento enviado à espera de resposta.' })
      const novo = aprovado ? 'approved' : 'awaiting_quote'
      await tx`update job_quotes set status = ${aprovado ? 'approved' : 'changes_requested'}, decided_by = ${req.user.sub}, decided_at = now(),
               decided_via = ${d.via || null}, decided_note = ${d.note || null} where id = ${q.id} and tenant_id = ${req.user.tid}`
      await tx`update job_orders set status = ${novo}, updated_at = now() where id = ${joId} and tenant_id = ${req.user.tid}`
      await tx`insert into jo_state_log (tenant_id, job_order_id, from_status, to_status, changed_by) values (${req.user.tid}, ${joId}, 'quote_sent', ${novo}, ${req.user.sub})`
      await audit(tx, req.user.tid, req.user.sub, aprovado ? 'quote.approved' : 'quote.changes', 'job_order', joId, { number: jo.number, versao: q.version, via: d.via || null, nota: d.note || null })
      return reply.send({ ok: true, version: q.version })
    })
  }
  app.post('/os/:joId/quote/approve', { preHandler: [guard('os:manage')] }, decidir(true))
  app.post('/os/:joId/quote/changes', { preHandler: [guard('os:manage')] }, decidir(false))

  // ── Cotações de fornecedores (PDF/fotos) ────────────────────
  app.post('/os/:joId/quote/files', { bodyLimit: 16 * 1024 * 1024, preHandler: [guard('os:manage')] }, async (req: any, reply) => {
    const p = z.object({ fileBase64: z.string().min(50), fileName: z.string().trim().max(160).optional(), contentType: z.string() }).safeParse(req.body)
    if (!p.success) return reply.code(400).send({ error: 'Ficheiro em falta.' })
    const ext = TIPOS[p.data.contentType]
    if (!ext) return reply.code(400).send({ error: 'Só PDF ou fotografias (JPG, PNG).' })
    const buf = Buffer.from(p.data.fileBase64, 'base64')
    if (buf.length > 10 * 1024 * 1024) return reply.code(413).send({ error: 'Ficheiro demasiado grande (máximo 10 MB).' })
    const { joId } = req.params
    const jo = await withTenant(req.user.tid, async (tx) => { const [j] = await joDe(tx, req.user.tid, joId); return j })
    if (!jo) return reply.code(404).send({ error: 'Carro não encontrado' })
    const path = `${req.user.tid}/cotacoes/${joId}/${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${ext}`
    const { error } = await supabase.storage.from(BUCKET).upload(path, buf, { contentType: p.data.contentType })
    if (error) return reply.code(500).send({ error: 'Não foi possível guardar o ficheiro. Tenta de novo.' })
    return withTenant(req.user.tid, async (tx) => {
      const [f] = await tx`insert into job_quote_files (tenant_id, job_order_id, path, file_name, content_type, size_bytes, uploaded_by)
        values (${req.user.tid}, ${joId}, ${path}, ${p.data.fileName || null}, ${p.data.contentType}, ${buf.length}, ${req.user.sub}) returning id`
      return reply.code(201).send({ ok: true, id: f.id })
    })
  })

  app.delete('/os/quote/files/:fid', { preHandler: [guard('os:manage')] }, async (req: any, reply) => {
    const r = await withTenant(req.user.tid, async (tx) => {
      const [f] = await tx`select id, path, uploaded_by from job_quote_files where id = ${req.params.fid} and tenant_id = ${req.user.tid}`
      if (!f) return { code: 404, error: 'Ficheiro não encontrado' }
      if (f.uploaded_by !== req.user.sub && !can(req.user.perms, 'pricing:manage')) return { code: 403, error: 'Só quem juntou o ficheiro ou o dono o pode tirar.' }
      await tx`delete from job_quote_files where id = ${f.id} and tenant_id = ${req.user.tid}`
      return { path: f.path }
    })
    if ((r as any).code) return reply.code((r as any).code).send({ error: (r as any).error })
    try { await supabase.storage.from(BUCKET).remove([(r as any).path]) } catch {}
    return reply.send({ ok: true })
  })

  // ── PDF do orçamento para o cliente ─────────────────────────
  // ?version=N dá a versão enviada; sem isso, o orçamento como está agora.
  app.get('/os/:joId/quote/pdf', { preHandler: [guard('pricing:manage')] }, async (req: any, reply) => {
    const { joId } = req.params
    const ver = req.query?.version ? parseInt(String(req.query.version), 10) : null
    const d = await withTenant(req.user.tid, async (tx) => {
      const [jo] = await tx`
        select jo.id, jo.number, v.plate, v.brand, v.model, c.full_name as customer, c.phone as customer_phone,
               t.name as tenant_name, t.phone as tenant_phone, t.email as tenant_email, t.address as tenant_address, t.nuit as tenant_nuit, t.logo_url as tenant_logo
        from job_orders jo left join vehicles v on v.id = jo.vehicle_id left join customers c on c.id = jo.customer_id
        join tenants t on t.id = jo.tenant_id where jo.id = ${joId} and jo.tenant_id = ${req.user.tid}`
      if (!jo) return null
      if (ver) {
        const [q] = await tx`select version, total, snapshot, sent_at from job_quotes where job_order_id = ${joId} and tenant_id = ${req.user.tid} and version = ${ver}`
        if (!q) return null
        const s = typeof q.snapshot === 'string' ? JSON.parse(q.snapshot) : q.snapshot
        return { jo, version: q.version, date: q.sent_at, total: Number(q.total), ...s }
      }
      const q = await buildQuote(tx, req.user.tid, joId)
      const [{ v }] = await tx`select coalesce(max(version), 0) as v from job_quotes where job_order_id = ${joId} and tenant_id = ${req.user.tid}`
      return { jo, version: null, draftOf: Number(v) + 1, date: new Date(), ...q }
    })
    if (!d) return reply.code(404).send({ error: 'Orçamento não encontrado' })
    ;(d as any).fuso = await fusoDe(req.user.tid)      // (v134) a data do orçamento no fuso da oficina
    // (v134) o logótipo da oficina no cabeçalho, como na ficha de entrada (se não se conseguir ler, o orçamento sai sem ele)
    if ((d as any).jo?.tenant_logo) {
      try { const res = await fetch((d as any).jo.tenant_logo); if (res.ok) (d as any).logo_buf = Buffer.from(await res.arrayBuffer()) } catch { /* sem logótipo */ }
    }
    let buf: Buffer
    try { buf = await quotePdf(d) } catch { return reply.code(500).send({ error: 'Não foi possível gerar o PDF.' }) }
    const path = `${req.user.tid}/orcamentos/${joId}/orcamento-${d.version ? 'v' + d.version : 'rascunho'}-${Date.now()}.pdf`
    const { error } = await supabase.storage.from(BUCKET).upload(path, buf, { contentType: 'application/pdf' })
    if (error) return reply.code(500).send({ error: 'Não foi possível guardar o PDF.' })
    const { data } = await supabase.storage.from(BUCKET).createSignedUrl(path, 3600)
    if (!data?.signedUrl) return reply.code(500).send({ error: 'Não foi possível abrir o PDF.' })
    return { url: data.signedUrl }
  })
}

// PDF simples e limpo: o que o cliente precisa de ver para decidir.
function quotePdf(d: any): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    try {
      const doc = new PDFDocument({ size: 'A4', margin: 46 })
      const chunks: Buffer[] = []
      doc.on('data', (c: Buffer) => chunks.push(c)); doc.on('end', () => resolve(Buffer.concat(chunks))); doc.on('error', reject)
      const M = 46, W = doc.page.width, R = W - M
      const clean = (s: any) => String(s ?? '').replace(/[^\x20-\x7E -ÿ–—«»]/g, '')
      // 12.700,00 MT — agrupado à mão, para sair igual em qualquer servidor
      const mt = (v: any) => { const [int, dec] = (Number(v) || 0).toFixed(2).split('.'); return int.replace(/\B(?=(\d{3})+(?!\d))/g, '.') + ',' + dec + ' MT' }
      const jo = d.jo
      let hx = M
      if (d.logo_buf) { try { doc.image(d.logo_buf, M, M - 4, { fit: [46, 46] }); hx = M + 58 } catch { /* imagem que o PDF não sabe ler: sai sem ela */ } }
      doc.font('Helvetica-Bold').fontSize(16).fillColor('#14181F').text(clean(jo.tenant_name), hx, M)
      doc.font('Helvetica').fontSize(9).fillColor('#555').text(clean([jo.tenant_address, jo.tenant_phone, jo.tenant_email, jo.tenant_nuit ? 'NUIT ' + jo.tenant_nuit : null].filter(Boolean).join('  ·  ')), hx, M + 22, { width: 330 - (hx - M) })
      doc.font('Helvetica-Bold').fontSize(13).fillColor('#14181F').text('ORÇAMENTO', R - 200, M, { width: 200, align: 'right' })
      doc.font('Helvetica').fontSize(9).fillColor('#555')
        .text(clean(`${jo.number}${d.version ? ' · versão ' + d.version : ' · rascunho'}`), R - 200, M + 18, { width: 200, align: 'right' })
        .text(dataSo(d.date, d.fuso || FUSO_PADRAO), R - 200, M + 30, { width: 200, align: 'right' })
      let y = M + 62
      doc.moveTo(M, y).lineTo(R, y).strokeColor('#D9DCD7').lineWidth(1).stroke(); y += 12
      doc.font('Helvetica-Bold').fontSize(10).fillColor('#14181F').text(clean(jo.customer || 'Cliente'), M, y)
      doc.font('Helvetica').fontSize(10).fillColor('#333').text(clean([[jo.brand, jo.model].filter(Boolean).join(' '), jo.plate].filter(Boolean).join('  ·  ')), M, y + 14)
      y += 42
      const linha = (txt: string, val: string | null, o: { bold?: boolean; sub?: boolean } = {}) => {
        if (y > doc.page.height - 110) { doc.addPage(); y = M }
        doc.font(o.bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(o.sub ? 9.5 : 10.5).fillColor(o.sub ? '#444' : '#14181F')
        const h = doc.heightOfString(clean(txt), { width: R - M - 130 - (o.sub ? 14 : 0) })
        doc.text(clean(txt), M + (o.sub ? 14 : 0), y, { width: R - M - 130 - (o.sub ? 14 : 0) })
        if (val != null) doc.text(val, R - 120, y, { width: 120, align: 'right' })
        y += h + (o.sub ? 4 : 6)
      }
      for (const s of d.services || []) {
        const its = (d.items || []).filter((i: any) => i.job_service_id === s.id)
        const sub = (Number(s.price) || 0) + its.reduce((a: number, i: any) => a + (Number(i.price) || 0), 0)
        linha(s.type_name, mt(sub), { bold: true })
        linha(s.labor_hours != null ? `Mão-de-obra (${Number(s.labor_hours).toLocaleString('pt-PT')} h)` : 'Mão-de-obra', mt(s.price), { sub: true })
        // (v127) com preço unitário e mais de uma unidade, a linha diz a conta: «2 un × 1.500,00 MT»
        for (const i of its) linha(`${i.label}${i.qty ? ` — ${Number(i.qty).toLocaleString('pt-PT')}${i.unit ? ' ' + i.unit : ''}` : ''}${i.unit_price != null && Number(i.qty) > 0 && Number(i.qty) !== 1 ? ` × ${mt(i.unit_price)}` : ''}`, mt(i.price), { sub: true })
        y += 4
      }
      const outras = (d.lines || []).filter((l: any) => !l.skipped && l.amount != null)
      if (outras.length) { y += 2; for (const l of outras) linha(l.label, mt(l.amount)) }
      y += 6; doc.moveTo(M, y).lineTo(R, y).strokeColor('#14181F').lineWidth(1.2).stroke(); y += 10
      if (d.vatRate) {
        doc.font('Helvetica').fontSize(10.5).fillColor('#14181F').text('Subtotal (sem IVA)', M, y).text(mt(d.subtotal), R - 200, y, { width: 200, align: 'right' }); y += 17
        doc.text(`IVA (${Number(d.vatRate).toLocaleString('pt-PT')}%)`, M, y).text(mt(d.vat), R - 200, y, { width: 200, align: 'right' }); y += 20
      }
      // a oficina cobra IVA mas este orçamento não leva: diz-se, para o cliente não ficar na dúvida
      const semIva = !d.vatRate && Number(d.workshopVatRate) > 0
      doc.font('Helvetica-Bold').fontSize(13).fillColor('#14181F').text(d.vatRate ? 'Total com IVA' : semIva ? 'Total (sem IVA)' : 'Total', M, y).text(mt(d.total), R - 200, y, { width: 200, align: 'right' })
      y += 30
      doc.font('Helvetica').fontSize(8.5).fillColor('#666').text(clean((semIva ? 'Valores em meticais, sem IVA.' : 'Valores em meticais.') + ' Trabalhos ou peças adicionais que venham a ser necessários são orçamentados à parte e só avançam com a sua aprovação.'), M, y, { width: R - M })
      doc.end()
    } catch (e) { reject(e) }
  })
}
