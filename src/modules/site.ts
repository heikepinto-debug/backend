// ============================================================
// O SITE (v135): pedidos de demonstração que chegam pela página de apresentação.
//
// Quem pede não tem conta nem oficina: o pedido fica numa tabela que não é de oficina nenhuma (demo_requests), que
// só a consola do fornecedor lê. O site continua a abrir o WhatsApp com a mesma mensagem: gravar aqui é para o pedido
// não se perder se a pessoa não chegar a carregar em «enviar» no WhatsApp.
//
// O nome e o telefone de quem pede não vão para o registo de acções nem para o registo de erros.
// ============================================================
import { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { sql, audit, temM0107, quemPede } from '../lib/core.js'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const ESTADOS = ['new', 'contacted', 'archived'] as const

function superGuard() {
  return async (req: any, reply: any) => {
    try { await req.jwtVerify() } catch { return reply.code(401).send({ error: 'Não autenticado' }) }
    const [u] = await sql`select platform_admin from users where id = ${req.user.sub}`
    if (!u?.platform_admin) return reply.code(403).send({ error: 'Só o administrador da plataforma pode fazer isto.' })
  }
}

const curto = (max: number) => z.string().trim().max(max).nullable().optional()
const Pedido = z.object({
  name: z.string().trim().min(2).max(120),
  workshop: z.string().trim().min(2).max(160),
  phone: z.string().trim().min(6).max(30).regex(/\d{6,}/),
  place: curto(160), people: curto(40), plan: curto(40), pain: curto(600),
  website: z.string().max(200).nullable().optional(),      // armadilha: um campo que as pessoas não vêem; só os robots o preenchem
})

export async function siteRoutes(app: FastifyInstance) {

  // ── PÚBLICO: o pedido de demonstração ───────────────────────
  app.post('/public/demo-request', { config: { rateLimit: { max: 5, timeWindow: '10 minutes' } } }, async (req: any, reply) => {
    const corpo = { ...(req.body || {}) }
    corpo.phone = String(corpo.phone || '').replace(/[^\d+]/g, '')
    const b = Pedido.safeParse(corpo)
    if (!b.success) return reply.code(400).send({ error: 'Escreve o teu nome, o nome da oficina e um telemóvel.' })
    if (b.data.website) return reply.send({ ok: true })      // um robot: responde-se como se tivesse corrido bem, e não se guarda nada
    if (!(await temM0107())) return reply.code(503).send({ error: 'Ainda não é possível gravar pedidos aqui.' })
    const d = b.data
    // o mesmo telemóvel a pedir outra vez enquanto o pedido anterior está por tratar: actualiza-se esse, não se empilham
    const [ja] = await sql`select id from demo_requests where phone = ${d.phone} and status = 'new' order by created_at desc limit 1`
    if (ja) {
      await sql`update demo_requests set name = ${d.name}, workshop = ${d.workshop}, place = ${d.place || null}, people = ${d.people || null},
                                         plan = ${d.plan || null}, pain = ${d.pain || null}, created_at = now() where id = ${ja.id}`
    } else {
      await sql`insert into demo_requests (name, workshop, phone, place, people, plan, pain)
                values (${d.name}, ${d.workshop}, ${d.phone}, ${d.place || null}, ${d.people || null}, ${d.plan || null}, ${d.pain || null})`
    }
    return reply.send({ ok: true })
  })

  // ── CONSOLA DO FORNECEDOR ───────────────────────────────────
  // `seenAs` é o endereço com que o servidor conta os pedidos de quem está a ver a consola: serve para confirmar, em
  // produção, que os limites por minuto contam por visitante e não pelo encaminhador da plataforma.
  app.get('/admin/demo-requests', { preHandler: [superGuard()] }, async (req: any) => {
    if (!(await temM0107())) return { available: false, requests: [], counts: { new: 0, contacted: 0, archived: 0 }, seenAs: quemPede(req) }
    const rows = await sql`
      select d.id, d.created_at, d.name, d.workshop, d.phone, d.place, d.people, d.plan, d.pain, d.status, d.status_at, d.note,
             (select full_name from users u where u.id = d.status_by) as status_by_name
      from demo_requests d order by (d.status = 'new') desc, d.created_at desc limit 300`
    const [c] = await sql`select count(*) filter (where status = 'new')::int as new, count(*) filter (where status = 'contacted')::int as contacted,
                                 count(*) filter (where status = 'archived')::int as archived from demo_requests`
    return { available: true, requests: rows, counts: c, seenAs: quemPede(req) }
  })

  app.post('/admin/demo-requests/:id/status', { preHandler: [superGuard()] }, async (req: any, reply) => {
    const { id } = req.params
    if (!UUID.test(String(id))) return reply.code(404).send({ error: 'Pedido não encontrado' })
    if (!(await temM0107())) return reply.code(503).send({ error: 'Falta aplicar a migration 0107.' })
    const b = z.object({ status: z.enum(ESTADOS), note: z.string().trim().max(600).nullable().optional() }).safeParse(req.body)
    if (!b.success) return reply.code(400).send({ error: 'Estado inválido.' })
    const [r] = await sql`
      update demo_requests set status = ${b.data.status}, status_at = now(), status_by = ${req.user.sub},
                               note = ${b.data.note === undefined ? sql`note` : (b.data.note || null)}
      where id = ${id} returning id`
    if (!r) return reply.code(404).send({ error: 'Pedido não encontrado' })
    // no registo de acções fica só o estado: nem o nome, nem o telefone, nem a nota
    await audit(sql, req.user.tid, req.user.sub, 'demo_request.status', 'demo_request', id, { estado: b.data.status })
    return { ok: true }
  })

  app.delete('/admin/demo-requests/:id', { preHandler: [superGuard()] }, async (req: any, reply) => {
    const { id } = req.params
    if (!UUID.test(String(id))) return reply.code(404).send({ error: 'Pedido não encontrado' })
    if (!(await temM0107())) return reply.code(503).send({ error: 'Falta aplicar a migration 0107.' })
    const [r] = await sql`delete from demo_requests where id = ${id} and status = 'archived' returning id`
    if (!r) return reply.code(409).send({ error: 'Só se apaga um pedido depois de arquivado.' })
    await audit(sql, req.user.tid, req.user.sub, 'demo_request.delete', 'demo_request', id, {})
    return { ok: true }
  })
}
