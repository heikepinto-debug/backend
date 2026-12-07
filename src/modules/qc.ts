// ============================================================
// QC de saída — controlo de qualidade antes da entrega.
//
// Fecha o buraco que deixou um carro ser entregue sem QC.
// Regra central: não se entrega sem QC aprovado (imposta aqui e
// no endpoint de entrega).
//
// O QC é feito pelo Supervisor (Yury). Login = assinatura.
// ============================================================
import { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { withTenant, audit, can } from '../lib/core.js'
import { prontoSeQCAprovado } from '../lib/fluxo.js'

function guard(perm: string) {
  return async (req: any, reply: any) => {
    try { await req.jwtVerify() } catch { return reply.code(401).send({ error: 'Não autenticado' }) }
    if (!can(req.user.perms, perm)) return reply.code(403).send({ error: 'Sem permissão', needed: perm })
  }
}

export async function qcRoutes(app: FastifyInstance) {

  // ── Ver/abrir o QC de um carro (com os itens e respostas) ──
  app.get('/os/:joId/qc', { preHandler: [guard('reception:read')] }, async (req: any, reply) => {
    const { joId } = req.params
    return withTenant(req.user.tid, async (tx) => {
      const [jo] = await tx`select id, status, wants_old_parts, docs_status, km_entry from job_orders where id = ${joId} and tenant_id = ${req.user.tid}`
      if (!jo) return reply.code(404).send({ error: 'OS não encontrada' })
      // Para o ecrã da entrega: os km com que o carro entrou e a garantia que a oficina dá.
      const [g] = await tx`select warranty_labor_days, warranty_labor_km, warranty_parts_months from tenants where id = ${req.user.tid}`

      // Abre o QC se ainda não existir.
      let [check] = await tx`select id, status, reject_reason, approved_at, approved_by, bulk_approved from qc_checks where job_order_id = ${joId} and tenant_id = ${req.user.tid}`
      // (v123) Um QC aprovado por uma versão anterior da aplicação deixava o carro em «Controlo de qualidade»: acerta-se ao abrir.
      if (check?.status === 'approved' && jo.status === 'quality_check') await prontoSeQCAprovado(tx, req.user.tid, joId, null)
      if (!check) {
        [check] = await tx`insert into qc_checks (tenant_id, job_order_id) values (${req.user.tid}, ${joId})
                           returning id, status, reject_reason, approved_at, approved_by, bulk_approved`
      }
      const todos = await tx`select id, section, label, required, conditional_old_parts, conditional_docs, sort_order from qc_items
                             where tenant_id = ${req.user.tid} and active = true order by sort_order, label`
      // "Documentos devolvidos" só aparece quando os documentos ficaram na oficina.
      const items = todos.filter((it: any) => !it.conditional_docs || jo.docs_status === 'kept')
      const answers = await tx`select qc_item_id, checked, note from qc_answers where qc_check_id = ${check.id}`
      const byItem: any = {}
      for (const a of answers) byItem[a.qc_item_id] = { checked: a.checked, note: a.note }
      const [approver] = check.approved_by
        ? await tx`select full_name from users where id = ${check.approved_by}` : [null]

      return {
        check: { ...check, approved_by_name: approver?.full_name || null },
        wantsOldParts: !!jo?.wants_old_parts,
        kmEntry: jo.km_entry ?? null,
        warranty: { laborDays: g?.warranty_labor_days ?? null, laborKm: g?.warranty_labor_km ?? null, partsMonths: g?.warranty_parts_months ?? null },
        // um item condicional torna-se obrigatório se o cliente pediu as peças
        items: items.map((it: any) => ({
          ...it,
          required: it.required || (it.conditional_old_parts && !!jo?.wants_old_parts) || (it.conditional_docs && jo?.docs_status === 'kept'),
          answer: byItem[it.id] || { checked: false, note: null },
        })),
      }
    })
  })

  // ── Marcar/desmarcar um item ───────────────────────────────
  app.post('/os/:joId/qc/item', { preHandler: [guard('qc:approve')] }, async (req: any, reply) => {
    const { joId } = req.params
    const b = z.object({ itemId: z.string().uuid(), checked: z.boolean(), note: z.string().max(500).nullable().optional() }).safeParse(req.body)
    if (!b.success) return reply.code(400).send({ error: 'Dados inválidos' })
    const d = b.data
    return withTenant(req.user.tid, async (tx) => {
      const [check] = await tx`select id, status from qc_checks where job_order_id = ${joId} and tenant_id = ${req.user.tid}`
      if (!check) return reply.code(404).send({ error: 'QC não iniciado' })
      await tx`insert into qc_answers (tenant_id, qc_check_id, qc_item_id, checked, note, updated_at)
        values (${req.user.tid}, ${check.id}, ${d.itemId}, ${d.checked}, ${d.note ?? null}, now())
        on conflict (qc_check_id, qc_item_id) do update set checked = ${d.checked}, note = ${d.note ?? null}, updated_at = now()`
      return reply.send({ ok: true })
    })
  })

  // ── Aprovar o QC (só o supervisor / QC) ────────────────────
  // Login = assinatura: fica registado quem aprovou. Exige que os
  // itens obrigatórios estejam todos marcados.
  app.post('/os/:joId/qc/approve', { preHandler: [guard('qc:approve')] }, async (req: any, reply) => {
    const { joId } = req.params
    // (v123) O dono pode aprovar sem percorrer a lista: os obrigatórios ficam dados como verificados por ele,
    // de uma vez, e fica escrito que foi assim. Mais ninguém o pode fazer.
    const tudo = (req.body as any)?.all === true
    if (tudo && !can(req.user.perms, 'pricing:manage')) return reply.code(403).send({ error: 'Só o dono aprova o QC sem percorrer a lista.', needed: 'pricing:manage' })
    return withTenant(req.user.tid, async (tx) => {
      const [check] = await tx`select id from qc_checks where job_order_id = ${joId} and tenant_id = ${req.user.tid}`
      if (!check) return reply.code(404).send({ error: 'QC não iniciado' })
      if (tudo) {
        const [c] = await tx`select wants_old_parts, docs_status from job_orders where id = ${joId} and tenant_id = ${req.user.tid}`
        const porMarcar = await tx`
          select i.id from qc_items i
          where i.tenant_id = ${req.user.tid} and i.active = true
            and (i.required or (i.conditional_old_parts and ${!!c?.wants_old_parts}) or (i.conditional_docs and ${c?.docs_status === 'kept'}))
            and not exists (select 1 from qc_answers a where a.qc_check_id = ${check.id} and a.qc_item_id = i.id and a.checked)`
        for (const i of porMarcar) await tx`
          insert into qc_answers (tenant_id, qc_check_id, qc_item_id, checked, note, updated_at) values (${req.user.tid}, ${check.id}, ${i.id}, true, null, now())
          on conflict (qc_check_id, qc_item_id) do update set checked = true, updated_at = now()`
      }

      // Todos os itens OBRIGATÓRIOS têm de estar marcados.
      const obrig = await tx`select id from qc_items where tenant_id = ${req.user.tid} and active = true and required = true`
      const marcados = await tx`select qc_item_id from qc_answers where qc_check_id = ${check.id} and checked = true`
      const setMarcados = new Set(marcados.map((m: any) => m.qc_item_id))
      let faltam = obrig.filter((i: any) => !setMarcados.has(i.id))

      // Regra CONDICIONAL: se o cliente pediu as peças antigas na
      // entrada (wants_old_parts), o item marcado como
      // conditional_old_parts passa a obrigatório para este carro.
      const [jo] = await tx`select wants_old_parts, docs_status from job_orders where id = ${joId} and tenant_id = ${req.user.tid}`
      // Documentos que ficaram na oficina têm de ser devolvidos.
      if (jo?.docs_status === 'kept') {
        const cond = await tx`select id from qc_items where tenant_id = ${req.user.tid} and active = true and conditional_docs = true`
        for (const c of cond) if (!setMarcados.has(c.id) && !faltam.some((f: any) => f.id === c.id)) faltam.push(c)
      }
      if (jo?.wants_old_parts) {
        const cond = await tx`select id from qc_items where tenant_id = ${req.user.tid} and active = true and conditional_old_parts = true`
        for (const c of cond) {
          if (!setMarcados.has(c.id) && !faltam.some((f: any) => f.id === c.id)) faltam.push(c)
        }
      }
      if (faltam.length) return reply.code(400).send({ error: 'Faltam verificações obrigatórias', missing: faltam.length })

      await tx`update qc_checks set status = 'approved', approved_by = ${req.user.sub}, approved_at = now(), reject_reason = null, bulk_approved = ${tudo} where id = ${check.id} and tenant_id = ${req.user.tid}`
      await audit(tx, req.user.tid, req.user.sub, 'qc.approve', 'qc_check', check.id, { joId, responsabilidadeAssumida: true, semPercorrerALista: tudo })
      // (v123) Com o QC aprovado o carro está pronto para levantar. Antes ficava em «Controlo de qualidade» até
      // ser entregue: o ecrã continuava a dizer que faltava o QC, o Hoje não o punha nos prontos por cobrar e as
      // Contas do mês só o davam «a receber» depois de entregue.
      await prontoSeQCAprovado(tx, req.user.tid, joId, req.user.sub)
      return reply.send({ ok: true, approved: true })
    })
  })

  // ── Reprovar o QC (volta para correção) ────────────────────
  app.post('/os/:joId/qc/reject', { preHandler: [guard('qc:approve')] }, async (req: any, reply) => {
    const { joId } = req.params
    const b = z.object({ reason: z.string().min(2).max(500) }).safeParse(req.body)
    if (!b.success) return reply.code(400).send({ error: 'É preciso indicar o motivo.' })
    return withTenant(req.user.tid, async (tx) => {
      const [check] = await tx`select id from qc_checks where job_order_id = ${joId} and tenant_id = ${req.user.tid}`
      if (!check) return reply.code(404).send({ error: 'QC não iniciado' })
      await tx`update qc_checks set status = 'rejected', reject_reason = ${b.data.reason}, approved_by = null, approved_at = null, bulk_approved = false where id = ${check.id} and tenant_id = ${req.user.tid}`
      // um carro que já estava dado como pronto volta ao controlo de qualidade (v123)
      const [est] = await tx`select status from job_orders where id = ${joId} and tenant_id = ${req.user.tid}`
      if (est?.status === 'ready') {
        await tx`update job_orders set status = 'quality_check', updated_at = now() where id = ${joId} and tenant_id = ${req.user.tid}`
        await tx`insert into jo_state_log (tenant_id, job_order_id, from_status, to_status, changed_by) values (${req.user.tid}, ${joId}, 'ready', 'quality_check', ${req.user.sub})`
      }
      await audit(tx, req.user.tid, req.user.sub, 'qc.reject', 'qc_check', check.id, { joId, motivo: b.data.reason })
      return reply.send({ ok: true })
    })
  })
}
