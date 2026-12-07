// ============================================================
// Equipa e definições da oficina (v107)
//
// EQUIPA — só o dono (team:manage, coberto pelo '*'): criar acessos,
// escolher o papel, desactivar, definir senha nova.
// DEFINIÇÕES — config:manage: dados e cor da oficina, regras.
// CATEGORIAS — pricing:manage: o plano de lançamentos e o que a
// equipa pode usar.
//
// Os papéis são os de sistema (iguais para todas as oficinas) mais
// os que a oficina tiver próprios. Editar permissões de um papel
// fica para depois — aqui só se atribui.
// ============================================================
import { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { withTenant, audit, can, sql, bcrypt, forgetSession } from '../lib/core.js'

function guard(perm: string) {
  return async (req: any, reply: any) => {
    try { await req.jwtVerify() } catch { return reply.code(401).send({ error: 'Não autenticado' }) }
    if (!can(req.user.perms, perm)) return reply.code(403).send({ error: 'Sem permissão', needed: perm })
  }
}
const senha = z.string().min(8, 'A senha tem de ter pelo menos 8 caracteres.').max(100)

export async function settingsRoutes(app: FastifyInstance) {

  // ── EQUIPA ──────────────────────────────────────────────────
  app.get('/team', { preHandler: [guard('team:manage')] }, async (req: any) => {
    return withTenant(req.user.tid, async (tx) => {
      const users = await tx`
        select u.id, u.full_name, u.email, u.phone, u.active, u.last_login_at, u.must_change_password,
               (select r.id from user_roles ur join roles r on r.id = ur.role_id where ur.user_id = u.id
                order by r.hierarchy_level limit 1) as role_id
        from users u where u.tenant_id = ${req.user.tid}
        order by u.active desc, u.full_name`
      const roles = await tx`
        select id, code, name, hierarchy_level, ('*' = any(permissions)) as is_owner
        from roles where tenant_id is null or tenant_id = ${req.user.tid}
        order by hierarchy_level, name`
      return { users, roles, me: req.user.sub }
    })
  })

  app.post('/team', { preHandler: [guard('team:manage')] }, async (req: any, reply) => {
    const p = z.object({
      fullName: z.string().trim().min(2).max(120), email: z.string().trim().toLowerCase().email().max(160),
      phone: z.string().trim().max(40).nullable().optional(), roleId: z.string().uuid(), password: senha,
    }).safeParse(req.body)
    if (!p.success) return reply.code(400).send({ error: p.error.issues[0]?.message?.includes('senha') ? p.error.issues[0].message : 'Preenche o nome, um email válido, o papel e uma senha com 8 ou mais caracteres.' })
    const d = p.data
    // O login é só pelo email → tem de ser único em TODA a plataforma.
    const [taken] = await sql`select 1 from users where lower(email) = ${d.email} limit 1`
    if (taken) return reply.code(409).send({ error: 'Já existe um acesso com esse email.' })
    const hash = await bcrypt.hash(d.password, 12)
    return withTenant(req.user.tid, async (tx) => {
      const [role] = await tx`select id, name from roles where id = ${d.roleId} and (tenant_id is null or tenant_id = ${req.user.tid})`
      if (!role) return reply.code(400).send({ error: 'Papel inválido.' })
      const [u] = await tx`
        insert into users (tenant_id, email, full_name, phone, password_hash, must_change_password)
        values (${req.user.tid}, ${d.email}, ${d.fullName}, ${d.phone || null}, ${hash}, true) returning id`
      await tx`insert into user_roles (user_id, role_id) values (${u.id}, ${role.id})`
      await audit(tx, req.user.tid, req.user.sub, 'team.create', 'user', u.id, { nome: d.fullName, papel: role.name })
      return reply.code(201).send({ ok: true, id: u.id })
    })
  })

  app.patch('/team/:id', { preHandler: [guard('team:manage')] }, async (req: any, reply) => {
    const p = z.object({
      fullName: z.string().trim().min(2).max(120).optional(), phone: z.string().trim().max(40).nullable().optional(),
      roleId: z.string().uuid().optional(), active: z.boolean().optional(),
    }).safeParse(req.body)
    if (!p.success) return reply.code(400).send({ error: 'Dados inválidos' })
    const d = p.data, id = req.params.id, souEu = id === req.user.sub
    const r = await withTenant(req.user.tid, async (tx) => {
      const [u] = await tx`select id, full_name, active from users where id = ${id} and tenant_id = ${req.user.tid}`
      if (!u) return { code: 404, error: 'Pessoa não encontrada' }
      if (souEu && (d.active === false || d.roleId)) return { code: 409, error: 'Não podes mudar o teu próprio papel nem desactivar-te.' }
      let papel: string | undefined
      if (d.roleId) {
        const [role] = await tx`select id, name from roles where id = ${d.roleId} and (tenant_id is null or tenant_id = ${req.user.tid})`
        if (!role) return { code: 400, error: 'Papel inválido.' }
        papel = role.name
      }
      // Nunca deixar a oficina sem um dono activo.
      if (d.active === false || d.roleId) {
        const donos = await tx`
          select distinct u2.id from users u2 join user_roles ur on ur.user_id = u2.id join roles r on r.id = ur.role_id
          where u2.tenant_id = ${req.user.tid} and u2.active = true and '*' = any(r.permissions)`
        const eDono = donos.some((x: any) => x.id === id)
        let continuaDono = eDono && d.active !== false
        if (continuaDono && d.roleId) {
          const [nr] = await tx`select ('*' = any(permissions)) as dono from roles where id = ${d.roleId}`
          continuaDono = !!nr?.dono
        }
        if (eDono && !continuaDono && donos.length <= 1) return { code: 409, error: 'A oficina tem de ficar com pelo menos um dono activo.' }
      }
      if (d.fullName !== undefined) await tx`update users set full_name = ${d.fullName} where id = ${id} and tenant_id = ${req.user.tid}`
      if (d.phone !== undefined) await tx`update users set phone = ${d.phone || null} where id = ${id} and tenant_id = ${req.user.tid}`
      if (d.roleId) {
        await tx`delete from user_roles where user_id = ${id}`
        await tx`insert into user_roles (user_id, role_id) values (${id}, ${d.roleId})`
        await tx`update users set session_epoch = session_epoch + 1 where id = ${id} and tenant_id = ${req.user.tid}`
      }
      if (d.active !== undefined && d.active !== u.active) {
        await tx`update users set active = ${d.active}, session_epoch = session_epoch + 1,
                 sessions_valid_from = case when ${d.active} then sessions_valid_from else date_trunc('second', now()) end
                 where id = ${id} and tenant_id = ${req.user.tid}`
      }
      await audit(tx, req.user.tid, req.user.sub, 'team.update', 'user', id, { ...(papel ? { papel } : {}), ...(d.active !== undefined ? { activo: d.active } : {}) })
      return { ok: true }
    })
    forgetSession(id)
    if ((r as any).code) return reply.code((r as any).code).send({ error: (r as any).error })
    return reply.send(r)
  })

  // Senha nova definida pelo dono (quem se esqueceu). A pessoa é obrigada
  // a escolher a sua ao entrar, e as sessões antigas deixam de valer.
  app.post('/team/:id/password', { preHandler: [guard('team:manage')] }, async (req: any, reply) => {
    const p = z.object({ password: senha }).safeParse(req.body)
    if (!p.success) return reply.code(400).send({ error: 'A senha tem de ter pelo menos 8 caracteres.' })
    const id = req.params.id
    if (id === req.user.sub) return reply.code(409).send({ error: 'Para a tua própria senha usa "A minha senha".' })
    const hash = await bcrypt.hash(p.data.password, 12)
    const ok = await withTenant(req.user.tid, async (tx) => {
      const r = await tx`update users set password_hash = ${hash}, must_change_password = true,
                         session_epoch = session_epoch + 1, sessions_valid_from = date_trunc('second', now())
                         where id = ${id} and tenant_id = ${req.user.tid} returning id`
      if (r.length) await audit(tx, req.user.tid, req.user.sub, 'team.password_reset', 'user', id, {})
      return r.length > 0
    })
    forgetSession(id)
    if (!ok) return reply.code(404).send({ error: 'Pessoa não encontrada' })
    return reply.send({ ok: true })
  })

  // ── DEFINIÇÕES DA OFICINA ───────────────────────────────────
  app.get('/settings/workshop', { preHandler: [guard('config:manage')] }, async (req: any) => {
    return withTenant(req.user.tid, async (tx) => {
      const [t] = await tx`select name, nuit, phone, email, address, brand_primary_color, diag_authorization_on, allow_third_party_signer, stale_days, scan_required, pay_before_delivery, booking_expiry_days, quote_vat_default, labor_rate, quote_reminders, vat_rate, ppi_require_states, ppi_evidence,
                                  warranty_labor_days, warranty_labor_km, warranty_parts_months
                           from tenants where id = ${req.user.tid}`
      return { workshop: t }
    })
  })

  app.put('/settings/workshop', { preHandler: [guard('config:manage')] }, async (req: any, reply) => {
    const p = z.object({
      name: z.string().trim().min(2).max(120),
      nuit: z.string().trim().max(40).nullable().optional(), phone: z.string().trim().max(40).nullable().optional(),
      email: z.string().trim().max(160).nullable().optional(), address: z.string().trim().max(300).nullable().optional(),
      brandColor: z.string().regex(/^#[0-9a-fA-F]{6}$/, 'Cor inválida'),
      diagAuthorizationOn: z.boolean(), allowThirdPartySigner: z.boolean(), staleDays: z.number().int().min(1).max(60).optional(), scanRequired: z.boolean().optional(),
      payBeforeDelivery: z.boolean().optional(),      // só se entrega com o pagamento confirmado (ou com autorização do dono)
      bookingExpiryDays: z.number().int().min(1).max(365).optional(),      // ao fim de quantos dias por tratar uma marcação sai da lista
      quoteVatDefault: z.boolean().optional(),      // os orçamentos começam com IVA (cada um pode mudar) (v123)
      laborRate: z.number().min(0).max(1_000_000).optional(), vatRate: z.number().min(0).max(50).optional(),
      ppiRequireStates: z.boolean().optional(), ppiEvidence: z.enum(['none', 'bad', 'bad_fair']).optional(), quoteReminders: z.array(z.string().trim().min(2).max(60)).max(12).optional(),
      // Garantia que a oficina dá. null ou 0 = não indicar. Sem estes campos no pedido, fica como está.
      warrantyLaborDays: z.number().int().min(0).max(3650).nullable().optional(),
      warrantyLaborKm: z.number().int().min(0).max(1_000_000).nullable().optional(),
      warrantyPartsMonths: z.number().int().min(0).max(240).nullable().optional(),
    }).safeParse(req.body)
    if (!p.success) return reply.code(400).send({ error: 'Confirma o nome da oficina, a cor e os prazos de garantia.' })
    const d = p.data
    return withTenant(req.user.tid, async (tx) => {
      const [cur] = await tx`select warranty_labor_days, warranty_labor_km, warranty_parts_months from tenants where id = ${req.user.tid}`
      const prazo = (novo: number | null | undefined, atual: any) => novo === undefined ? (atual ?? null) : (novo ? novo : null)
      const gDias = prazo(d.warrantyLaborDays, cur?.warranty_labor_days)
      const gKm = gDias ? prazo(d.warrantyLaborKm, cur?.warranty_labor_km) : null      // os km só fazem sentido com um prazo em dias
      const gMeses = prazo(d.warrantyPartsMonths, cur?.warranty_parts_months)
      await tx`update tenants set name = ${d.name}, nuit = ${d.nuit || null}, phone = ${d.phone || null}, email = ${d.email || null},
               address = ${d.address || null}, brand_primary_color = ${d.brandColor},
               diag_authorization_on = ${d.diagAuthorizationOn}, allow_third_party_signer = ${d.allowThirdPartySigner},
               stale_days = coalesce(${d.staleDays ?? null}, stale_days),
               scan_required = coalesce(${d.scanRequired ?? null}, scan_required),
               pay_before_delivery = coalesce(${d.payBeforeDelivery ?? null}, pay_before_delivery),
               booking_expiry_days = coalesce(${d.bookingExpiryDays ?? null}, booking_expiry_days),
               quote_vat_default = coalesce(${d.quoteVatDefault ?? null}, quote_vat_default),
               labor_rate = coalesce(${d.laborRate ?? null}, labor_rate),
               vat_rate = coalesce(${d.vatRate ?? null}, vat_rate),
               ppi_require_states = coalesce(${d.ppiRequireStates ?? null}, ppi_require_states),
               ppi_evidence = coalesce(${d.ppiEvidence ?? null}, ppi_evidence),
               quote_reminders = coalesce(${d.quoteReminders ?? null}, quote_reminders),
               warranty_labor_days = ${gDias}, warranty_labor_km = ${gKm}, warranty_parts_months = ${gMeses}
               where id = ${req.user.tid}`
      await audit(tx, req.user.tid, req.user.sub, 'settings.workshop', 'tenant', req.user.tid, { nome: d.name, cor: d.brandColor })
      return reply.send({ ok: true })
    })
  })

  // ── TERMOS E CONDIÇÕES ──────────────────────────────────────
  // Cada texto tem versões. Uma versão nasce em RASCUNHO (pode ser editada),
  // e só passa a valer quando é ACTIVADA — a partir daí os clientes novos
  // assinam essa. Uma versão que já esteve em vigor nunca mais muda: é o que
  // os clientes assinaram, e é o que sai no PDF da entrada deles.
  const TERM_KINDS: Record<string, string> = { geral: 'Termos gerais', non_runner: 'Veículo que entra sem funcionar' }
  const termoBody = z.object({
    version: z.string().trim().regex(/^\d{1,3}(\.\d{1,3}){0,2}$/, 'versão'),
    content: z.string().trim().min(40).max(30000),
  })

  app.get('/settings/terms', { preHandler: [guard('config:manage')] }, async (req: any) => {
    return withTenant(req.user.tid, async (tx) => {
      const rows = await tx`
        select tv.id, tv.kind, tv.version, tv.content, tv.active, tv.activated_at, tv.created_at,
               case when tv.activated_at is null then 0
                    when tv.kind = 'geral' then (select count(*)::int from job_orders jo where jo.tenant_id = tv.tenant_id and jo.terms_version = tv.version)
                    when tv.kind = 'non_runner' then (select count(*)::int from job_orders jo where jo.tenant_id = tv.tenant_id and jo.non_runner_terms_version = tv.version)
                    else 0 end as uses
        from terms_versions tv
        where tv.tenant_id = ${req.user.tid}
        order by tv.kind, tv.created_at desc`
      const kinds = [...new Set([...Object.keys(TERM_KINDS), ...rows.map((r: any) => r.kind)])]
      return { kinds: kinds.map(k => {
        const doTipo = rows.filter((r: any) => r.kind === k)
        const active = doTipo.find((r: any) => r.active && r.activated_at) || null
        // Versões que já estiveram em vigor (sem repetir o número da que está agora).
        const vistas = new Set<string>(active ? [active.version] : [])
        const history = doTipo.filter((r: any) => r.activated_at && !r.active && !vistas.has(r.version) && vistas.add(r.version))
          .map((r: any) => ({ id: r.id, version: r.version, activated_at: r.activated_at, uses: r.uses }))
        return { kind: k, label: TERM_KINDS[k] || k, active, draft: doTipo.find((r: any) => !r.activated_at) || null, history }
      }) }
    })
  })

  // Preparar uma versão nova (rascunho). Um rascunho de cada vez por texto.
  app.post('/settings/terms', { preHandler: [guard('config:manage')] }, async (req: any, reply) => {
    const p = termoBody.extend({ kind: z.string().regex(/^[a-z_]{2,30}$/) }).safeParse(req.body)
    if (!p.success) return reply.code(400).send({ error: 'Escreve o número da versão (ex.: 1.2) e o texto dos termos.' })
    const d = p.data
    if (!TERM_KINDS[d.kind]) return reply.code(400).send({ error: 'Tipo de termos desconhecido.' })
    return withTenant(req.user.tid, async (tx) => {
      const [dup] = await tx`select 1 from terms_versions where tenant_id = ${req.user.tid} and kind = ${d.kind} and version = ${d.version}`
      if (dup) return reply.code(409).send({ error: `Já existe uma versão ${d.version}. Dá outro número à versão nova.` })
      const [rasc] = await tx`select 1 from terms_versions where tenant_id = ${req.user.tid} and kind = ${d.kind} and activated_at is null`
      if (rasc) return reply.code(409).send({ error: 'Já há um rascunho destes termos. Edita esse ou apaga-o primeiro.' })
      // Os parâmetros (parqueamento, prazos) seguem os da versão em vigor.
      const [a] = await tx`select parking_fee, parking_grace_days, quote_approval_days, pickup_days, advance_threshold, advance_percent
                           from terms_versions where tenant_id = ${req.user.tid} and kind = ${d.kind} and active order by created_at desc limit 1`
      const [t] = await tx`
        insert into terms_versions (tenant_id, kind, version, content, parking_fee, parking_grace_days, quote_approval_days, pickup_days,
          advance_threshold, advance_percent, active, activated_at)
        values (${req.user.tid}, ${d.kind}, ${d.version}, ${d.content}, ${a?.parking_fee ?? 1000}, ${a?.parking_grace_days ?? 7},
          ${a?.quote_approval_days ?? 7}, ${a?.pickup_days ?? 7}, ${a?.advance_threshold ?? 100000}, ${a?.advance_percent ?? 50}, false, null)
        returning id`
      await audit(tx, req.user.tid, req.user.sub, 'terms.draft_create', 'terms_version', t.id, { kind: d.kind, version: d.version })
      return reply.code(201).send({ ok: true, id: t.id })
    })
  })

  // Editar um rascunho. O que já esteve em vigor não se edita.
  app.patch('/settings/terms/:id', { preHandler: [guard('config:manage')] }, async (req: any, reply) => {
    const p = termoBody.safeParse(req.body)
    if (!p.success) return reply.code(400).send({ error: 'Escreve o número da versão (ex.: 1.2) e o texto dos termos.' })
    const d = p.data
    return withTenant(req.user.tid, async (tx) => {
      const [t] = await tx`select id, kind, version, activated_at from terms_versions where id = ${req.params.id} and tenant_id = ${req.user.tid}`
      if (!t) return reply.code(404).send({ error: 'Versão não encontrada' })
      if (t.activated_at) return reply.code(409).send({ error: 'Esta versão já esteve em vigor e foi assinada por clientes. Para mudar o texto, prepara uma versão nova.' })
      if (d.version !== t.version) {
        const [dup] = await tx`select 1 from terms_versions where tenant_id = ${req.user.tid} and kind = ${t.kind} and version = ${d.version} and id <> ${t.id}`
        if (dup) return reply.code(409).send({ error: `Já existe uma versão ${d.version}. Dá outro número a esta.` })
      }
      await tx`update terms_versions set version = ${d.version}, content = ${d.content} where id = ${t.id} and tenant_id = ${req.user.tid}`
      await audit(tx, req.user.tid, req.user.sub, 'terms.draft_update', 'terms_version', t.id, { kind: t.kind, version: d.version })
      return reply.send({ ok: true })
    })
  })

  // Activar: a partir de agora, é esta versão que os clientes assinam.
  app.post('/settings/terms/:id/activate', { preHandler: [guard('config:manage')] }, async (req: any, reply) => {
    return withTenant(req.user.tid, async (tx) => {
      const [t] = await tx`select id, kind, version, activated_at from terms_versions where id = ${req.params.id} and tenant_id = ${req.user.tid}`
      if (!t) return reply.code(404).send({ error: 'Versão não encontrada' })
      if (t.activated_at) return reply.code(409).send({ error: 'Esta versão já foi activada.' })
      await tx`update terms_versions set active = false where tenant_id = ${req.user.tid} and kind = ${t.kind} and id <> ${t.id}`
      await tx`update terms_versions set active = true, activated_at = now() where id = ${t.id} and tenant_id = ${req.user.tid}`
      await audit(tx, req.user.tid, req.user.sub, 'terms.activate', 'terms_version', t.id, { kind: t.kind, version: t.version })
      return reply.send({ ok: true })
    })
  })

  // Apagar um rascunho.
  app.delete('/settings/terms/:id', { preHandler: [guard('config:manage')] }, async (req: any, reply) => {
    return withTenant(req.user.tid, async (tx) => {
      const [t] = await tx`select id, kind, version, activated_at from terms_versions where id = ${req.params.id} and tenant_id = ${req.user.tid}`
      if (!t) return reply.code(404).send({ error: 'Versão não encontrada' })
      if (t.activated_at) return reply.code(409).send({ error: 'Só se apagam rascunhos. Esta versão já esteve em vigor.' })
      await tx`delete from terms_versions where id = ${t.id} and tenant_id = ${req.user.tid}`
      await audit(tx, req.user.tid, req.user.sub, 'terms.draft_delete', 'terms_version', t.id, { kind: t.kind, version: t.version })
      return reply.send({ ok: true })
    })
  })

  // ── DEPARTAMENTOS: regras para as Contas do mês (só o dono) ──
  // · «passa X% da receita a outro departamento» — quando a equipa de um
  //   trabalha para o outro;
  // · «comissão sobre o lucro» — a app faz a conta em Contas do mês.
  // São dados de gestão: nunca saem nas rotas que a equipa usa.
  app.get('/settings/departments', { preHandler: [guard('pricing:manage')] }, async (req: any) => {
    return withTenant(req.user.tid, async (tx) => {
      const todos = await tx`
        select id, name, slug, active, tracks_vehicles, share_out_percent, share_out_to, share_out_base, commission_percent, overhead_share
        from departments where tenant_id = ${req.user.tid} order by active desc, sort_order, name`
      const [t] = await tx`select owner_entries_confirmed, split_overheads from tenants where id = ${req.user.tid}`
      const linha = (d: any) => ({ id: d.id, name: d.name, slug: d.slug, active: !!d.active, tracksVehicles: !!d.tracks_vehicles,
        shareOutPercent: d.share_out_percent == null ? null : Number(d.share_out_percent), shareOutTo: d.share_out_to,
        shareOutBase: d.share_out_base === 'revenue' ? 'revenue' : 'profit',
        commissionPercent: d.commission_percent == null ? null : Number(d.commission_percent),
        // a parte deste departamento nas despesas de toda a oficina (vazio em todos = por igual)
        overheadShare: d.overhead_share == null ? null : Number(d.overhead_share) })
      const ligados = todos.filter((d: any) => d.active)
      return { departments: ligados.map(linha),                       // os ligados (é com estes que se fazem as contas)
        inactive: todos.filter((d: any) => !d.active).map(linha),     // os desligados, para os voltar a ligar
        // as percentagens escritas só valem se estiverem todas e somarem 100; senão, divide-se por igual
        overheadMode: ligados.length > 0 && ligados.every((d: any) => d.overhead_share != null)
          && Math.abs(ligados.reduce((a: number, d: any) => a + Number(d.overhead_share), 0) - 100) < 0.01 ? 'custom' : 'equal',
        splitOverheads: t?.split_overheads !== false,
        // os lançamentos feitos pelo dono ficam logo confirmados?
        ownerEntriesConfirmed: t?.owner_entries_confirmed !== false }
    })
  })

  // Opções das contas (só o dono): se os lançamentos do dono ficam logo confirmados, e se as
  // despesas de toda a oficina se repartem pelos departamentos. Muda só o que vier no pedido.
  app.put('/settings/ledger-options', { preHandler: [guard('pricing:manage')] }, async (req: any, reply) => {
    const p = z.object({ ownerEntriesConfirmed: z.boolean().optional(), splitOverheads: z.boolean().optional() }).safeParse(req.body)
    if (!p.success || (p.data.ownerEntriesConfirmed === undefined && p.data.splitOverheads === undefined)) return reply.code(400).send({ error: 'Dados inválidos' })
    return withTenant(req.user.tid, async (tx) => {
      await tx`update tenants set owner_entries_confirmed = coalesce(${p.data.ownerEntriesConfirmed ?? null}, owner_entries_confirmed),
                 split_overheads = coalesce(${p.data.splitOverheads ?? null}, split_overheads) where id = ${req.user.tid}`
      await audit(tx, req.user.tid, req.user.sub, 'settings.ledger_options', 'tenant', req.user.tid, p.data)
      return reply.send({ ok: true })
    })
  })

  // ── Ligar, desligar e criar departamentos (só o dono) ───────
  // Um departamento desligado deixa de aparecer para lançar e sai da divisão das despesas de toda a
  // oficina; o que lá foi lançado não se perde. Sempre que muda quais estão ligados, a divisão
  // volta a ser por igual (as percentagens escritas eram para os que estavam).
  const slugDe = (nome: string) => nome.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'departamento'
  app.post('/settings/departments', { preHandler: [guard('pricing:manage')] }, async (req: any, reply) => {
    const p = z.object({ name: z.string().trim().min(2).max(40), tracksVehicles: z.boolean().optional() }).safeParse(req.body)
    if (!p.success) return reply.code(400).send({ error: 'Escreve o nome do departamento.' })
    const tid = req.user.tid, d = p.data
    return withTenant(tid, async (tx) => {
      const [dup] = await tx`select active from departments where tenant_id = ${tid} and lower(name) = ${d.name.toLowerCase()}`
      if (dup) return reply.code(409).send({ error: dup.active ? 'Já existe um departamento com esse nome.' : 'Já existe um departamento com esse nome, desligado. Volta a ligá-lo.' })
      let slug = slugDe(d.name)
      for (let k = 2; (await tx`select 1 from departments where tenant_id = ${tid} and slug = ${slug}`).length; k++) slug = `${slugDe(d.name)}-${k}`
      const [{ n }] = await tx`select coalesce(max(sort_order), 0) + 1 as n from departments where tenant_id = ${tid}`
      const [novo] = await tx`insert into departments (tenant_id, name, slug, sort_order, tracks_vehicles) values (${tid}, ${d.name}, ${slug}, ${n}, ${d.tracksVehicles !== false}) returning id`
      await tx`update departments set overhead_share = null where tenant_id = ${tid} and overhead_share is not null`
      await audit(tx, tid, req.user.sub, 'settings.department_create', 'department', novo.id, { nome: d.name })
      return reply.code(201).send({ ok: true, id: novo.id })
    })
  })
  app.patch('/settings/departments/:id', { preHandler: [guard('pricing:manage')] }, async (req: any, reply) => {
    const p = z.object({ active: z.boolean().optional(), name: z.string().trim().min(2).max(40).optional(), tracksVehicles: z.boolean().optional() }).safeParse(req.body)
    if (!p.success) return reply.code(400).send({ error: 'Dados inválidos' })
    const tid = req.user.tid, d = p.data
    return withTenant(tid, async (tx) => {
      const [dep] = await tx`select id, name, active, tracks_vehicles from departments where id = ${req.params.id} and tenant_id = ${tid}`
      if (!dep) return reply.code(404).send({ error: 'Departamento não encontrado' })
      if (d.name && d.name.toLowerCase() !== dep.name.toLowerCase()) {
        const [dup] = await tx`select 1 from departments where tenant_id = ${tid} and id <> ${dep.id} and lower(name) = ${d.name.toLowerCase()}`
        if (dup) return reply.code(409).send({ error: 'Já existe um departamento com esse nome.' })
      }
      const mudaEstado = d.active !== undefined && d.active !== dep.active
      if (mudaEstado && !d.active) {
        const [{ n }] = await tx`select count(*)::int as n from departments where tenant_id = ${tid} and active and id <> ${dep.id}`
        if (n === 0) return reply.code(409).send({ error: 'Tem de ficar pelo menos um departamento ligado.' })
      }
      await tx`update departments set name = ${d.name ?? dep.name}, active = ${d.active ?? dep.active}, tracks_vehicles = ${d.tracksVehicles ?? dep.tracks_vehicles}
               where id = ${dep.id} and tenant_id = ${tid}`
      if (mudaEstado) {
        // quem passava uma parte a um departamento que se desliga deixa de passar; e a divisão volta a ser por igual
        if (!d.active) await tx`update departments set share_out_percent = null, share_out_to = null where tenant_id = ${tid} and share_out_to = ${dep.id}`
        await tx`update departments set overhead_share = null where tenant_id = ${tid} and overhead_share is not null`
      }
      await audit(tx, tid, req.user.sub, 'settings.department_update', 'department', dep.id, { nome: d.name ?? dep.name, ligado: d.active ?? dep.active })
      return reply.send({ ok: true })
    })
  })

  app.put('/settings/departments', { preHandler: [guard('pricing:manage')] }, async (req: any, reply) => {
    const pct = z.number().min(0).max(100).nullable()
    const p = z.object({ departments: z.array(z.object({
      id: z.string().uuid(), shareOutPercent: pct, shareOutTo: z.string().uuid().nullable(), commissionPercent: pct,
      shareOutBase: z.enum(['profit', 'revenue']).optional(),      // sobre o quê é a percentagem que passa (por omissão, fica como estava)
      overheadShare: pct.optional(),                               // a parte nas despesas de toda a oficina (não vem = fica como estava; vazio em todos = por igual)
    })).min(1).max(50) }).safeParse(req.body)
    if (!p.success) return reply.code(400).send({ error: 'As percentagens vão de 0 a 100.' })
    return withTenant(req.user.tid, async (tx) => {
      const atuais = await tx`select id, name from departments where tenant_id = ${req.user.tid} and active = true`
      const nome = (id: string) => atuais.find((d: any) => d.id === id)?.name
      // 0 ou vazio = sem regra (o destino, sem percentagem, não conta). Com percentagem, tem de haver destino.
      const lista = p.data.departments.map(d => ({ id: d.id, pct: d.shareOutPercent || null, to: d.shareOutPercent ? d.shareOutTo : null, com: d.commissionPercent || null, base: d.shareOutBase ?? null,
        parte: d.overheadShare }))
      for (const d of lista) {
        if (!nome(d.id)) return reply.code(404).send({ error: 'Departamento não encontrado' })
        if (d.pct && !d.to) return reply.code(400).send({ error: `Escolhe o departamento que recebe a parte de ${nome(d.id)}.` })
        if (d.to && d.to === d.id) return reply.code(400).send({ error: 'Um departamento não passa receita a si próprio.' })
        if (d.to && !nome(d.to)) return reply.code(400).send({ error: 'O departamento que recebe não existe nesta oficina.' })
      }
      if (new Set(lista.map(d => d.id)).size !== lista.length) return reply.code(400).send({ error: 'Departamento repetido.' })
      // Dois departamentos a passarem um ao outro anulam-se: quase de certeza é engano.
      const destino = new Map<string, string | null>()
      const guardados = await tx`select id, share_out_to from departments where tenant_id = ${req.user.tid} and active = true`
      for (const g of guardados) destino.set(g.id, g.share_out_to)
      for (const d of lista) destino.set(d.id, d.to)
      for (const [a, b] of destino) {
        if (b && destino.get(b) === a) return reply.code(400).send({ error: `${nome(a)} e ${nome(b)} não podem passar receita um ao outro.` })
      }
      // A divisão das despesas de toda a oficina: ou vem vazia em todos (por igual), ou vêm todos os
      // departamentos ligados e somam 100. Meias medidas dariam contas que ninguém consegue conferir.
      const comParte = lista.filter(d => d.parte !== undefined)
      if (comParte.length) {
        const escritas = comParte.filter(d => d.parte != null)
        if (escritas.length) {
          if (comParte.length !== atuais.length || escritas.length !== atuais.length)
            return reply.code(400).send({ error: 'Escreve a parte de todos os departamentos nas despesas de toda a oficina, ou deixa todas vazias para dividir por igual.' })
          const soma = escritas.reduce((a, d) => a + Number(d.parte), 0)
          if (Math.abs(soma - 100) > 0.01)
            return reply.code(400).send({ error: `As partes das despesas de toda a oficina têm de somar 100% (estão a somar ${String(Math.round(soma * 100) / 100).replace('.', ',')}%).` })
        }
      }
      for (const d of lista) {
        await tx`update departments set share_out_percent = ${d.pct}, share_out_to = ${d.to}, commission_percent = ${d.com},
                   share_out_base = coalesce(${d.base}, share_out_base)
                 where id = ${d.id} and tenant_id = ${req.user.tid}`
        if (d.parte !== undefined) await tx`update departments set overhead_share = ${d.parte} where id = ${d.id} and tenant_id = ${req.user.tid}`
      }
      await audit(tx, req.user.tid, req.user.sub, 'settings.departments', 'tenant', req.user.tid,
        { regras: lista.map(d => ({ id: d.id, passa: d.pct, para: d.to, sobre: d.base, comissao: d.com, ...(d.parte !== undefined ? { parteGerais: d.parte } : {}) })) })
      return reply.send({ ok: true })
    })
  })

  // ── CATEGORIAS DE LANÇAMENTO ────────────────────────────────
  app.get('/settings/categories', { preHandler: [guard('pricing:manage')] }, async (req: any) => {
    return withTenant(req.user.tid, async (tx) => {
      const rows = await tx`
        select c.id, c.flow, c.group_name, c.name, c.nature, c.active, c.team_visible, c.staff_cost,
               (select count(*)::int from ledger_entries le where le.category_id = c.id or c.id = any(le.extra_category_ids)) as uses
        from ledger_categories c where c.tenant_id = ${req.user.tid} order by c.flow, c.sort_order, c.name`
      return { categories: rows }
    })
  })

  app.post('/settings/categories', { preHandler: [guard('pricing:manage')] }, async (req: any, reply) => {
    const p = z.object({ flow: z.enum(['cost', 'revenue']), groupName: z.string().trim().min(2).max(60), name: z.string().trim().min(2).max(80),
      nature: z.enum(['fixed', 'variable']).nullable().optional(), teamVisible: z.boolean().optional(), staffCost: z.boolean().optional() }).safeParse(req.body)
    if (!p.success) return reply.code(400).send({ error: 'Escreve o nome e o grupo da categoria.' })
    const d = p.data
    return withTenant(req.user.tid, async (tx) => {
      const [dup] = await tx`select 1 from ledger_categories where tenant_id = ${req.user.tid} and flow = ${d.flow} and lower(name) = ${d.name.toLowerCase()}`
      if (dup) return reply.code(409).send({ error: 'Já existe uma categoria com esse nome.' })
      const [{ n }] = await tx`select coalesce(max(sort_order), 0) + 1 as n from ledger_categories where tenant_id = ${req.user.tid} and flow = ${d.flow} and group_name = ${d.groupName}`
      const [c] = await tx`insert into ledger_categories (tenant_id, flow, group_name, name, nature, sort_order, team_visible, staff_cost)
        values (${req.user.tid}, ${d.flow}, ${d.groupName}, ${d.name}, ${d.flow === 'cost' ? (d.nature ?? 'variable') : null}, ${n}, ${!!d.teamVisible},
                ${d.flow === 'cost' && !!d.staffCost}) returning id`
      return reply.code(201).send({ ok: true, id: c.id })
    })
  })

  app.patch('/settings/categories/:id', { preHandler: [guard('pricing:manage')] }, async (req: any, reply) => {
    // staffCost: é um custo com pessoal (salários, bónus) — fica fora da linha «antes dos salários» das Contas do mês
    const p = z.object({ name: z.string().trim().min(2).max(80).optional(), teamVisible: z.boolean().optional(), active: z.boolean().optional(),
      staffCost: z.boolean().optional() }).safeParse(req.body)
    if (!p.success) return reply.code(400).send({ error: 'Dados inválidos' })
    const d = p.data
    return withTenant(req.user.tid, async (tx) => {
      const [c] = await tx`select id, flow, name, team_visible, active, staff_cost from ledger_categories where id = ${req.params.id} and tenant_id = ${req.user.tid}`
      if (!c) return reply.code(404).send({ error: 'Categoria não encontrada' })
      if (d.staffCost && c.flow !== 'cost') return reply.code(400).send({ error: 'Só uma categoria de gasto pode ser de pessoal.' })
      if (d.name && d.name.toLowerCase() !== c.name.toLowerCase()) {
        const [dup] = await tx`select 1 from ledger_categories where tenant_id = ${req.user.tid} and flow = ${c.flow} and lower(name) = ${d.name.toLowerCase()}`
        if (dup) return reply.code(409).send({ error: 'Já existe uma categoria com esse nome.' })
      }
      await tx`update ledger_categories set name = ${d.name ?? c.name}, team_visible = ${d.teamVisible ?? c.team_visible}, active = ${d.active ?? c.active},
                 staff_cost = ${d.staffCost ?? c.staff_cost}
               where id = ${c.id} and tenant_id = ${req.user.tid}`
      if (d.staffCost !== undefined && d.staffCost !== c.staff_cost)
        await audit(tx, req.user.tid, req.user.sub, 'settings.category_staff', 'ledger_category', c.id, { nome: c.name, pessoal: d.staffCost })
      return reply.send({ ok: true })
    })
  })
}
