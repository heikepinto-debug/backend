// ============================================================
// Diagnóstico: queixas → verificações → causas (v109)
//
// QUEIXA      = tabela problems (o que o cliente reclama / a equipa viu)
// VERIFICAÇÃO = diag_checks (subtarefa de uma queixa, com resultado e fotos)
// CAUSA       = diag_causes, ligada às queixas que explica
//
// Quem trabalha no carro (reception:read) regista verificações e
// causas. Só se mexe enquanto o carro está em diagnóstico — depois de
// submetido, o que foi autorizado não muda nas costas de ninguém.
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
const FECHADO = 'O diagnóstico já foi submetido — já não se altera aqui.'
const emDiag = (st: string) => st === 'in_diagnosis'

// Carrega verificações e causas de um carro (usado pelo GET /os/:joId).
export async function loadDiag(tx: any, tid: string, joId: string) {
  const checks = await tx`
    select c.id, c.problem_id, c.title, c.result, c.done, c.done_at, u.full_name as done_by_name
    from diag_checks c left join users u on u.id = c.done_by
    where c.job_order_id = ${joId} and c.tenant_id = ${tid} order by c.created_at`
  const fotos = checks.length ? await tx`
    select id, check_id, path from diag_check_photos where tenant_id = ${tid} and check_id = any(${checks.map((c: any) => c.id)}) order by created_at` : []
  for (const c of checks as any[]) c.photos = []
  for (const f of fotos as any[]) {
    let url: string | null = null
    try { const { data } = await supabase.storage.from(BUCKET).createSignedUrl(f.path, 3600); url = data?.signedUrl || null } catch {}
    const c = (checks as any[]).find(x => x.id === f.check_id)
    if (c && url) c.photos.push({ id: f.id, url })
  }
  const causes = await tx`
    select c.id, c.description, c.note, c.created_at, u.full_name as created_by_name
    from diag_causes c left join users u on u.id = c.created_by
    where c.job_order_id = ${joId} and c.tenant_id = ${tid} order by c.created_at`
  const links = causes.length ? await tx`
    select cause_id, problem_id from diag_cause_problems where tenant_id = ${tid} and cause_id = any(${causes.map((c: any) => c.id)})` : []
  for (const c of causes as any[]) c.problemIds = (links as any[]).filter(l => l.cause_id === c.id).map(l => l.problem_id)
  return { checks, causes }
}

// Queixas ainda sem causa nem justificação (as antigas já tratadas não contam).
export async function queixasSemCausa(tx: any, tid: string, joId: string): Promise<number> {
  const [{ n }] = await tx`
    select count(*)::int as n from problems p
    where p.job_order_id = ${joId} and p.tenant_id = ${tid}
      and p.status not in ('converted', 'dismissed')
      and p.kind <> 'request'                      -- o que o cliente pede não é uma avaria: não tem causa (v123)
      and coalesce(p.no_cause_reason, '') = ''
      and not exists (select 1 from diag_cause_problems l where l.problem_id = p.id)`
  return n
}

export async function diagRoutes(app: FastifyInstance) {

  // ── VERIFICAÇÕES ────────────────────────────────────────────
  app.post('/os/problems/:pid/checks', { preHandler: [guard('reception:read')] }, async (req: any, reply) => {
    const b = z.object({ title: z.string().trim().min(2).max(200) }).safeParse(req.body)
    if (!b.success) return reply.code(400).send({ error: 'Escreve o que se vai verificar.' })
    return withTenant(req.user.tid, async (tx) => {
      const [p] = await tx`select p.id, p.job_order_id, jo.status from problems p join job_orders jo on jo.id = p.job_order_id
                           where p.id = ${req.params.pid} and p.tenant_id = ${req.user.tid}`
      if (!p) return reply.code(404).send({ error: 'Queixa não encontrada' })
      if (!emDiag(p.status)) return reply.code(409).send({ error: FECHADO })
      const [c] = await tx`insert into diag_checks (tenant_id, job_order_id, problem_id, title, created_by)
        values (${req.user.tid}, ${p.job_order_id}, ${p.id}, ${b.data.title}, ${req.user.sub}) returning id`
      await tx`update job_orders set updated_at = now() where id = ${p.job_order_id} and tenant_id = ${req.user.tid}`
      return reply.code(201).send({ ok: true, id: c.id })
    })
  })

  const checkDe = (tx: any, tid: string, cid: string) => tx`
    select c.id, c.job_order_id, c.done, c.created_by, jo.status from diag_checks c join job_orders jo on jo.id = c.job_order_id
    where c.id = ${cid} and c.tenant_id = ${tid}`

  app.post('/os/checks/:cid', { preHandler: [guard('reception:read')] }, async (req: any, reply) => {
    const b = z.object({ title: z.string().trim().min(2).max(200).optional(), result: z.string().trim().max(1000).nullable().optional(), done: z.boolean().optional() }).safeParse(req.body)
    if (!b.success) return reply.code(400).send({ error: 'Dados inválidos' })
    const d = b.data
    return withTenant(req.user.tid, async (tx) => {
      const [c] = await checkDe(tx, req.user.tid, req.params.cid)
      if (!c) return reply.code(404).send({ error: 'Verificação não encontrada' })
      if (!emDiag(c.status)) return reply.code(409).send({ error: FECHADO })
      if (d.title !== undefined) await tx`update diag_checks set title = ${d.title} where id = ${c.id} and tenant_id = ${req.user.tid}`
      if (d.result !== undefined) await tx`update diag_checks set result = ${d.result || null} where id = ${c.id} and tenant_id = ${req.user.tid}`
      if (d.done !== undefined && d.done !== c.done)
        await tx`update diag_checks set done = ${d.done}, done_by = ${d.done ? req.user.sub : null}, done_at = ${d.done ? new Date() : null}
                 where id = ${c.id} and tenant_id = ${req.user.tid}`
      await tx`update job_orders set updated_at = now() where id = ${c.job_order_id} and tenant_id = ${req.user.tid}`
      return reply.send({ ok: true })
    })
  })

  app.delete('/os/checks/:cid', { preHandler: [guard('reception:read')] }, async (req: any, reply) => {
    const r = await withTenant(req.user.tid, async (tx) => {
      const [c] = await checkDe(tx, req.user.tid, req.params.cid)
      if (!c) return { code: 404, error: 'Verificação não encontrada' }
      if (!emDiag(c.status)) return { code: 409, error: FECHADO }
      if (c.created_by !== req.user.sub && !can(req.user.perms, 'os:manage')) return { code: 403, error: 'Só quem a criou ou a gestão a pode apagar.' }
      const paths = (await tx`select path from diag_check_photos where check_id = ${c.id} and tenant_id = ${req.user.tid}`).map((x: any) => x.path)
      await tx`delete from diag_checks where id = ${c.id} and tenant_id = ${req.user.tid}`
      return { paths }
    })
    if ((r as any).code) return reply.code((r as any).code).send({ error: (r as any).error })
    if ((r as any).paths.length) { try { await supabase.storage.from(BUCKET).remove((r as any).paths) } catch {} }
    return reply.send({ ok: true })
  })

  // Foto de uma verificação (já reduzida pelo telemóvel).
  app.post('/os/checks/:cid/photos', { bodyLimit: 4 * 1024 * 1024, preHandler: [guard('reception:read')] }, async (req: any, reply) => {
    const b = z.object({ imageBase64: z.string().min(50).max(3_500_000) }).safeParse(req.body)
    if (!b.success) return reply.code(400).send({ error: 'Fotografia em falta ou demasiado grande.' })
    const c = await withTenant(req.user.tid, async (tx) => { const [x] = await checkDe(tx, req.user.tid, req.params.cid); return x })
    if (!c) return reply.code(404).send({ error: 'Verificação não encontrada' })
    if (!emDiag(c.status)) return reply.code(409).send({ error: FECHADO })
    const path = `${req.user.tid}/diag/${c.job_order_id}/${c.id}-${Date.now()}.jpg`
    const { error } = await supabase.storage.from(BUCKET).upload(path, Buffer.from(b.data.imageBase64, 'base64'), { contentType: 'image/jpeg' })
    if (error) return reply.code(500).send({ error: 'Não foi possível guardar a fotografia.' })
    return withTenant(req.user.tid, async (tx) => {
      await tx`insert into diag_check_photos (tenant_id, check_id, path, created_by) values (${req.user.tid}, ${c.id}, ${path}, ${req.user.sub})`
      return reply.code(201).send({ ok: true })
    })
  })

  // ── CAUSAS ──────────────────────────────────────────────────
  const ligar = async (tx: any, tid: string, joId: string, causeId: string, problemIds: string[]) => {
    const validos = problemIds.length ? await tx`select id from problems where tenant_id = ${tid} and job_order_id = ${joId} and id = any(${problemIds})` : []
    await tx`delete from diag_cause_problems where cause_id = ${causeId} and tenant_id = ${tid}`
    for (const p of validos as any[]) {
      await tx`insert into diag_cause_problems (tenant_id, cause_id, problem_id) values (${tid}, ${causeId}, ${p.id})`
      // uma queixa com causa deixa de estar "sem causa encontrada"
      await tx`update problems set no_cause_reason = null where id = ${p.id} and tenant_id = ${tid}`
    }
    return validos.length
  }

  app.post('/os/:joId/causes', { preHandler: [guard('reception:read')] }, async (req: any, reply) => {
    const b = z.object({ description: z.string().trim().min(2).max(300), note: z.string().trim().max(1000).nullable().optional(),
      problemIds: z.array(z.string().uuid()).max(50).default([]) }).safeParse(req.body)
    if (!b.success) return reply.code(400).send({ error: 'Escreve a causa encontrada.' })
    const d = b.data, { joId } = req.params
    return withTenant(req.user.tid, async (tx) => {
      const [jo] = await tx`select id, number, status from job_orders where id = ${joId} and tenant_id = ${req.user.tid}`
      if (!jo) return reply.code(404).send({ error: 'Carro não encontrado' })
      if (!emDiag(jo.status)) return reply.code(409).send({ error: FECHADO })
      const [c] = await tx`insert into diag_causes (tenant_id, job_order_id, description, note, created_by)
        values (${req.user.tid}, ${joId}, ${d.description}, ${d.note || null}, ${req.user.sub}) returning id`
      const n = await ligar(tx, req.user.tid, joId, c.id, d.problemIds)
      await tx`update job_orders set updated_at = now() where id = ${joId} and tenant_id = ${req.user.tid}`
      await audit(tx, req.user.tid, req.user.sub, 'diag.cause_add', 'job_order', joId, { number: jo.number, causa: d.description, queixas: n })
      return reply.code(201).send({ ok: true, id: c.id })
    })
  })

  const causaDe = (tx: any, tid: string, id: string) => tx`
    select c.id, c.job_order_id, c.description, jo.status, jo.number from diag_causes c join job_orders jo on jo.id = c.job_order_id
    where c.id = ${id} and c.tenant_id = ${tid}`

  app.post('/os/causes/:id', { preHandler: [guard('reception:read')] }, async (req: any, reply) => {
    const b = z.object({ description: z.string().trim().min(2).max(300).optional(), note: z.string().trim().max(1000).nullable().optional(),
      problemIds: z.array(z.string().uuid()).max(50).optional() }).safeParse(req.body)
    if (!b.success) return reply.code(400).send({ error: 'Dados inválidos' })
    const d = b.data
    return withTenant(req.user.tid, async (tx) => {
      const [c] = await causaDe(tx, req.user.tid, req.params.id)
      if (!c) return reply.code(404).send({ error: 'Causa não encontrada' })
      if (!emDiag(c.status)) return reply.code(409).send({ error: FECHADO })
      if (d.description !== undefined) await tx`update diag_causes set description = ${d.description}, updated_at = now() where id = ${c.id} and tenant_id = ${req.user.tid}`
      if (d.note !== undefined) await tx`update diag_causes set note = ${d.note || null}, updated_at = now() where id = ${c.id} and tenant_id = ${req.user.tid}`
      if (d.problemIds !== undefined) await ligar(tx, req.user.tid, c.job_order_id, c.id, d.problemIds)
      await tx`update job_orders set updated_at = now() where id = ${c.job_order_id} and tenant_id = ${req.user.tid}`
      return reply.send({ ok: true })
    })
  })

  app.delete('/os/causes/:id', { preHandler: [guard('os:manage')] }, async (req: any, reply) => {
    return withTenant(req.user.tid, async (tx) => {
      const [c] = await causaDe(tx, req.user.tid, req.params.id)
      if (!c) return reply.code(404).send({ error: 'Causa não encontrada' })
      if (!emDiag(c.status)) return reply.code(409).send({ error: FECHADO })
      await tx`delete from diag_causes where id = ${c.id} and tenant_id = ${req.user.tid}`   // os serviços ficam, sem causa ligada
      await audit(tx, req.user.tid, req.user.sub, 'diag.cause_delete', 'job_order', c.job_order_id, { number: c.number, causa: c.description })
      return reply.send({ ok: true })
    })
  })

  // "Sem causa encontrada" — justificado. Enviar reason vazio volta atrás.
  app.post('/os/problems/:pid/no-cause', { preHandler: [guard('reception:read')] }, async (req: any, reply) => {
    const reason = String((req.body as any)?.reason ?? '').trim().slice(0, 300)
    return withTenant(req.user.tid, async (tx) => {
      const [p] = await tx`select p.id, p.job_order_id, jo.status from problems p join job_orders jo on jo.id = p.job_order_id
                           where p.id = ${req.params.pid} and p.tenant_id = ${req.user.tid}`
      if (!p) return reply.code(404).send({ error: 'Queixa não encontrada' })
      if (!emDiag(p.status)) return reply.code(409).send({ error: FECHADO })
      if (reason && reason.length < 3) return reply.code(400).send({ error: 'Explica em poucas palavras o que se verificou.' })
      if (reason) {
        const [l] = await tx`select 1 from diag_cause_problems where problem_id = ${p.id} and tenant_id = ${req.user.tid} limit 1`
        if (l) return reply.code(409).send({ error: 'Esta queixa já tem uma causa ligada.' })
      }
      await tx`update problems set no_cause_reason = ${reason || null}, updated_at = now() where id = ${p.id} and tenant_id = ${req.user.tid}`
      await tx`update job_orders set updated_at = now() where id = ${p.job_order_id} and tenant_id = ${req.user.tid}`
      return reply.send({ ok: true })
    })
  })

  // É um pedido ou uma queixa? (v123) Um pedido («quer Stage 1», «trocar as pastilhas») não é uma avaria:
  // não precisa de causa. Quem está a diagnosticar pode corrigir o que veio mal classificado da entrada.
  app.post('/os/problems/:pid/kind', { preHandler: [guard('reception:read')] }, async (req: any, reply) => {
    const kind = String((req.body as any)?.kind || '')
    if (!['complaint', 'request'].includes(kind)) return reply.code(400).send({ error: 'Diz se é um pedido ou uma queixa.' })
    return withTenant(req.user.tid, async (tx) => {
      const [p] = await tx`select p.id, p.job_order_id, p.kind, jo.status from problems p join job_orders jo on jo.id = p.job_order_id
                           where p.id = ${req.params.pid} and p.tenant_id = ${req.user.tid}`
      if (!p) return reply.code(404).send({ error: 'Queixa não encontrada' })
      if (!emDiag(p.status)) return reply.code(409).send({ error: FECHADO })
      if (kind === 'request') {
        const [l] = await tx`select 1 from diag_cause_problems where problem_id = ${p.id} and tenant_id = ${req.user.tid} limit 1`
        if (l) return reply.code(409).send({ error: 'Esta queixa já tem uma causa ligada. Tira-lhe primeiro a causa.' })
        await tx`update problems set kind = 'request', no_cause_reason = null, updated_at = now() where id = ${p.id} and tenant_id = ${req.user.tid}`
      } else {
        await tx`update problems set kind = 'complaint', updated_at = now() where id = ${p.id} and tenant_id = ${req.user.tid}`
      }
      await tx`update job_orders set updated_at = now() where id = ${p.job_order_id} and tenant_id = ${req.user.tid}`
      return reply.send({ ok: true, kind })
    })
  })
}
