// ============================================================
// Onboarding assistido — o super-admin (Heike) cria oficinas.
//
// Replica o que o seed 0004 fez para a FIT, mas por ecrã: cria a
// oficina (tenant), o dono, e semeia os defaults genéricos (tipos
// de serviço base, departamentos Oficina+Loja, checklist QC base).
//
// SEGURANÇA: só platform_admin. Um owner de oficina-cliente NÃO
// pode criar oficinas. É a operação mais sensível do sistema
// (mexe no isolamento entre clientes) — porta bem trancada.
//
// (v134) A oficina nasce PRONTA A TRABALHAR, a partir de modelos que não são de oficina nenhuma (migration 0106):
// tipos de serviço com as suas marcas, critérios de prioridade, lista de qualidade, modelo de inspeção e termos
// gerais em rascunho. A senha do dono é provisória: ele escolhe a sua no primeiro acesso. A consola ganha
// «dar senha nova ao dono» e deixa de poder desligar a oficina de quem a está a usar.
// ============================================================
import { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { sql, audit, bcrypt, temM0106, temM0108, temM0109, fusoValido, FUSO_PADRAO, forgetSession, esquecerFuso } from '../lib/core.js'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

// Guarda de super-admin: verifica o token E a flag na base.
function superGuard() {
  return async (req: any, reply: any) => {
    try { await req.jwtVerify() } catch { return reply.code(401).send({ error: 'Não autenticado' }) }
    const [u] = await sql`select platform_admin from users where id = ${req.user.sub}`
    if (!u?.platform_admin) return reply.code(403).send({ error: 'Só o administrador da plataforma pode fazer isto.' })
  }
}

export async function adminRoutes(app: FastifyInstance) {

  // Listar oficinas (para o painel do super-admin).
  // (v137) `active_users` são os acessos activos (os que ocupam lugar); `user_limit` é o número de utilizadores combinado
  // para a oficina (vazio = sem limite), e só vem depois da migration 0109.
  app.get('/admin/workshops', { preHandler: [superGuard()] }, async (req: any) => {
    const limite = (await temM0109()) ? sql`t.user_limit,` : sql``
    const rows = await sql`
      select t.id, t.slug, t.name, t.country, t.currency, t.active, t.created_at, ${limite}
             (select count(*) from users u where u.tenant_id = t.id) as users,
             (select count(*)::int from users u where u.tenant_id = t.id and u.active) as active_users,
             (select full_name from users u where u.tenant_id = t.id order by created_at limit 1) as owner_name,
             (select email from users u where u.tenant_id = t.id order by created_at limit 1) as owner_email
      from tenants t order by t.created_at desc`
    return { data: rows, mine: req.user.tid }
  })

  // Criar uma oficina nova, completa e funcional.
  app.post('/admin/workshops', { preHandler: [superGuard()] }, async (req: any, reply) => {
    const b = z.object({
      // Oficina
      name: z.string().min(2).max(160),
      slug: z.string().min(2).max(60).regex(/^[a-z0-9-]+$/, 'Só minúsculas, números e hífen'),
      country: z.string().default('MOZ'),
      currency: z.string().default('MZN'),
      vatRate: z.number().min(0).max(100).default(16),
      brandColor: z.string().default('#4F46E5'),
      nuit: z.string().max(40).nullable().optional(),
      phone: z.string().max(40).nullable().optional(),
      // Dono da oficina
      ownerName: z.string().min(2).max(160),
      ownerEmail: z.string().email(),
      // (v134) provisória: o dono é obrigado a escolher a sua no primeiro acesso
      ownerPassword: z.string().min(8, 'A senha do dono tem de ter pelo menos 8 caracteres.').max(100),
      timezone: z.string().max(60).optional(),      // fuso horário da oficina; por omissão, Africa/Maputo
      userLimit: z.number().int().min(1).max(500).nullable().optional(),      // (v137) utilizadores combinados; vazio = sem limite
    }).safeParse(req.body)
    if (!b.success) return reply.code(400).send({ error: b.error.issues[0]?.message || 'Dados inválidos' })
    const d = b.data
    if (d.timezone !== undefined && !fusoValido(d.timezone)) return reply.code(400).send({ error: 'Fuso horário desconhecido. Escreve-o como «Africa/Maputo».' })
    const novo = await temM0106()      // sem a migration 0106, a oficina nasce como nascia até ao v133

    // slug e email têm de ser únicos.
    const [slugTaken] = await sql`select 1 from tenants where slug = ${d.slug}`
    if (slugTaken) return reply.code(409).send({ error: 'Já existe uma oficina com esse endereço (slug).' })
    const [emailTaken] = await sql`select 1 from users where email = ${d.ownerEmail}`
    if (emailTaken) return reply.code(409).send({ error: 'Já existe um utilizador com esse email.' })

    // Tudo numa transação: ou cria a oficina inteira, ou nada.
    try {
      const result = await sql.begin(async (tx: any) => {
        // 1) Oficina
        const [tenant] = await tx`
          insert into tenants (slug, name, country, currency, vat_rate, nuit, phone, brand_primary_color)
          values (${d.slug}, ${d.name}, ${d.country}, ${d.currency}, ${d.vatRate},
                  ${d.nuit ?? null}, ${d.phone ?? null}, ${d.brandColor})
          returning id`
        const tid = tenant.id
        if (novo) await tx`update tenants set timezone = ${d.timezone || FUSO_PADRAO} where id = ${tid}`
        if (d.userLimit != null && await temM0109()) await tx`update tenants set user_limit = ${d.userLimit} where id = ${tid}`

        // 2) Dono da oficina (owner). A senha que o fornecedor lhe dá é provisória.
        const hash = await bcrypt.hash(d.ownerPassword, 12)
        const [owner] = await tx`
          insert into users (tenant_id, email, full_name, password_hash, must_change_password)
          values (${tid}, ${d.ownerEmail}, ${d.ownerName}, ${hash}, true)
          returning id`
        // atribuir role owner (system role)
        const [ownerRole] = await tx`select id from roles where code = 'owner' and is_system = true limit 1`
        if (ownerRole) await tx`insert into user_roles (user_id, role_id) values (${owner.id}, ${ownerRole.id})`

        // 3) Tipos de serviço base (genéricos, do catálogo de defaults), com as suas marcas: entrada rápida nos
        //    serviços rápidos, e o tipo de inspeção antes da compra.
        if (novo) await tx`
          insert into service_types (tenant_id, name, client_presence, sort_order, allows_quick_entry, ppi_level, special_notice)
          select ${tid}, name, client_presence, sort_order, allows_quick_entry, ppi_level, special_notice from service_type_defaults
          on conflict do nothing`
        else await tx`
          insert into service_types (tenant_id, name, client_presence, sort_order)
          select ${tid}, name, client_presence, sort_order from service_type_defaults
          on conflict do nothing`
        // (v136) e com a marca «conta como revisão» nos tipos que a lista de partida tiver marcados
        if (await temM0108()) await tx`
          update service_types st set counts_as_service = true
          from service_type_defaults d where st.tenant_id = ${tid} and st.name = d.name and d.counts_as_service ${novo ? tx`and st.ppi_level is null` : tx``}`

        // 4) Departamentos genéricos: Oficina e Loja (SEM Remaps).
        await tx`
          insert into departments (tenant_id, name, slug, sort_order) values
            (${tid}, 'Oficina', 'oficina', 1),
            (${tid}, 'Loja', 'loja', 2)
          on conflict (tenant_id, slug) do nothing`
        await tx`update departments set tracks_vehicles = false where tenant_id = ${tid} and slug = 'loja'`

        // 4·) Unidade (local físico) por defeito — sem ela não se consegue dar entrada a um carro.
        await tx`insert into business_units (tenant_id, type, name) values (${tid}, 'workshop_normal', ${d.name})`

        // 4a) Módulo de recepção activo (sem isto a oficina nova dava "Módulo M1 não activo").
        await tx`insert into tenant_modules (tenant_id, module_code) values (${tid}, 'M1') on conflict do nothing`

        // 4b) Plano de categorias financeiras genérico (o dono ajusta depois).
        await tx`select seed_ledger_categories(${tid})`
        // 4c) Feriados nacionais deste ano e do seguinte, para a folha de salários (o dono acerta-os em Salários → Regras).
        await tx`select seed_closed_days(${tid}::uuid, extract(year from now())::int), seed_closed_days(${tid}::uuid, extract(year from now())::int + 1)
                 from tenants where id = ${tid} and country = 'MOZ'`
        await tx`update ledger_categories set team_visible = true
                 where tenant_id = ${tid} and ((flow = 'cost' and group_name = 'Operação') or flow = 'revenue')`

        // 5) Lista de qualidade. (v134) De um modelo fixo, igual para todas as oficinas novas. Até aqui copiava-se a
        //    lista da oficina mais antiga, com tudo o que ela lhe fosse mudando.
        if (novo) {
          await tx`insert into qc_items (tenant_id, section, label, required, sort_order, conditional_old_parts, conditional_docs)
                   select ${tid}, section, label, required, sort_order, conditional_old_parts, conditional_docs from qc_item_defaults`
        } else {
          const modelo = await sql`
            select section, label, required, sort_order, conditional_old_parts, conditional_docs from qc_items
            where active = true and tenant_id = (select tenant_id from qc_items group by tenant_id order by min(created_at) limit 1)`
          for (const q of modelo) {
            await tx`insert into qc_items (tenant_id, section, label, required, sort_order, conditional_old_parts, conditional_docs)
                     values (${tid}, ${q.section}, ${q.label}, ${q.required}, ${q.sort_order}, ${q.conditional_old_parts}, ${q.conditional_docs})`
          }
        }

        let inspecao = { sections: 0, points: 0, fields: 0 }, termos = false
        if (novo) {
          // 6) Critérios de prioridade genéricos (sem eles, a lista de motivos da prioridade nascia vazia).
          await tx`insert into priority_criteria (tenant_id, label, sort_order)
                   select ${tid}, label, sort_order from priority_criteria_defaults`

          // 7) Modelo de inspeção antes da compra: cópia do modelo padrão (a oficina muda-o depois em «Modelo de inspeção»).
          const secs = await tx`select id, name, min_level, sort_order from ppi_template_sections order by sort_order, name`
          for (const s of secs) {
            const [ns] = await tx`insert into ppi_sections (tenant_id, name, min_level, sort_order)
                                  values (${tid}, ${s.name}, ${s.min_level}, ${s.sort_order}) returning id`
            inspecao.sections++
            const pts = await tx`select id from ppi_template_points where section_id = ${s.id} order by sort_order, name`
            for (const p of pts) {
              const [np] = await tx`
                insert into ppi_points (tenant_id, section_id, name, min_level, sort_order, hint, applies_fuel, applies_drivetrain)
                select ${tid}, ${ns.id}, name, min_level, sort_order, hint, applies_fuel, applies_drivetrain
                from ppi_template_points where id = ${p.id} returning id`
              inspecao.points++
              const fs = await tx`
                insert into ppi_fields (tenant_id, point_id, label, field_type, unit, required, sort_order, hint)
                select ${tid}, ${np.id}, label, field_type, unit, required, sort_order, hint from ppi_template_fields where point_id = ${p.id}
                returning id`
              inspecao.fields += fs.length
            }
          }

          // 8) Termos gerais: um modelo neutro, em RASCUNHO. Só valem depois de o dono os rever e pôr em vigor;
          //    até lá a assinatura não mostra termos e a entrada não grava versão nenhuma.
          const [td] = await tx`select version, content from terms_defaults where kind = 'geral'`
          if (td) {
            await tx`insert into terms_versions (tenant_id, kind, version, content, parking_fee, parking_grace_days, active, activated_at)
                     values (${tid}, 'geral', ${td.version}, ${td.content}, null, null, false, null)`
            termos = true
          }
        }

        await audit(tx, tid, req.user.sub, 'workshop.create', 'tenant', tid, { slug: d.slug, name: d.name })
        return { tenantId: tid, ownerId: owner.id, mustChangePassword: true, inspection: inspecao, termsDraft: termos }
      })
      esquecerFuso(result.tenantId)
      return reply.send({ ok: true, ...result, slug: d.slug })
    } catch (e: any) {
      req.log.error(e)
      return reply.code(500).send({ error: 'Não foi possível criar a oficina. ' + (e?.message || '') })
    }
  })

  // Ativar/desativar uma oficina. Desligada, ninguém dela entra e as sessões abertas caem; os dados ficam.
  app.post('/admin/workshops/:id/active', { preHandler: [superGuard()] }, async (req: any, reply) => {
    const b = z.object({ active: z.boolean() }).safeParse(req.body)
    if (!b.success) return reply.code(400).send({ error: 'Dados inválidos' })
    const id = String(req.params.id || '')
    if (!UUID.test(id)) return reply.code(404).send({ error: 'Oficina não encontrada' })
    // (v134) quem desligasse a própria oficina ficava sem conseguir entrar para a voltar a ligar
    if (!b.data.active && id === req.user.tid) return reply.code(409).send({ error: 'Não podes desligar a oficina em que estás a trabalhar: ficavas sem conseguir entrar.' })
    const r = await sql`update tenants set active = ${b.data.active} where id = ${id} returning id`
    if (!r.length) return reply.code(404).send({ error: 'Oficina não encontrada' })
    await audit(sql, id, req.user.sub, b.data.active ? 'workshop.activate' : 'workshop.deactivate', 'tenant', id, {})
    // o estado de cada sessão fica em memória meio minuto: esquece-se já, para o desligar valer no pedido seguinte
    for (const u of await sql`select id from users where tenant_id = ${id}`) forgetSession(u.id)
    return reply.send({ ok: true })
  })

  // (v137) O número de utilizadores combinado para uma oficina (vazio = sem limite). O limite só impede criar ou
  // reactivar acessos: pôr um número abaixo dos que já lá estão não tira ninguém, só não deixa entrar mais.
  app.post('/admin/workshops/:id/user-limit', { preHandler: [superGuard()] }, async (req: any, reply) => {
    const b = z.object({ userLimit: z.number().int().min(1).max(500).nullable() }).safeParse(req.body)
    if (!b.success) return reply.code(400).send({ error: 'Escreve um número de utilizadores entre 1 e 500, ou deixa vazio para não haver limite.' })
    const id = String(req.params.id || '')
    if (!UUID.test(id)) return reply.code(404).send({ error: 'Oficina não encontrada' })
    if (!(await temM0109())) return reply.code(503).send({ error: 'O limite de utilizadores ainda não existe na base de dados: falta aplicar a migration 0109.' })
    const r = await sql`update tenants set user_limit = ${b.data.userLimit} where id = ${id} returning id`
    if (!r.length) return reply.code(404).send({ error: 'Oficina não encontrada' })
    const [c] = await sql`select count(*)::int as n from users where tenant_id = ${id} and active`
    await audit(sql, id, req.user.sub, 'workshop.user_limit', 'tenant', id, { limite: b.data.userLimit })
    return reply.send({ ok: true, userLimit: b.data.userLimit, activeUsers: c?.n || 0 })
  })

  // (v134) Dar uma senha nova ao dono de uma oficina que a perdeu. Dentro de cada oficina é o dono que dá senha nova
  // à equipa; ao dono (quando é o único) ninguém a podia dar sem ir à base de dados. A senha é provisória: ele é
  // obrigado a escolher a sua ao entrar, e as sessões antigas deixam de valer. A senha não fica escrita em lado nenhum.
  app.post('/admin/workshops/:id/owner-password', { preHandler: [superGuard()] }, async (req: any, reply) => {
    const b = z.object({ password: z.string().min(8).max(100) }).safeParse(req.body)
    if (!b.success) return reply.code(400).send({ error: 'A senha tem de ter pelo menos 8 caracteres.' })
    const id = String(req.params.id || '')
    if (!UUID.test(id)) return reply.code(404).send({ error: 'Oficina não encontrada' })
    const [dono] = await sql`
      select u.id, u.email, u.full_name from users u
      where u.tenant_id = ${id} and u.active
        and exists (select 1 from user_roles ur join roles r on r.id = ur.role_id where ur.user_id = u.id and '*' = any(r.permissions))
      order by u.created_at limit 1`
    if (!dono) return reply.code(404).send({ error: 'Esta oficina não tem um dono activo.' })
    if (dono.id === req.user.sub) return reply.code(409).send({ error: 'Para a tua própria senha usa «A minha senha».' })
    const hash = await bcrypt.hash(b.data.password, 12)
    await sql.begin(async (tx: any) => {
      await tx`update users set password_hash = ${hash}, must_change_password = true,
               session_epoch = session_epoch + 1, sessions_valid_from = date_trunc('second', now()) where id = ${dono.id}`
      await audit(tx, id, req.user.sub, 'workshop.owner_password_reset', 'user', dono.id, {})
    })
    forgetSession(dono.id)
    return reply.send({ ok: true, ownerName: dono.full_name, ownerEmail: dono.email })
  })
}
