// ============================================================
// A OFICINA DE EXEMPLO (v135): para as demonstrações e para os exemplos ao vivo do site.
//
// O fornecedor cria-a (ou repõe-a do zero) na consola. É uma oficina como as outras, isolada como as outras, só que
// marcada como «de exemplo» e cheia de dados INVENTADOS: carros em todas as fases, um carro com história, uma inspeção
// feita. Os dados não se escrevem à mão na base: fazem-se pelas próprias rotas da aplicação (entrada, serviços,
// controlo de qualidade, pagamento, entrega, inspeção), como se alguém os tivesse feito no ecrã. Assim o exemplo
// comporta-se como uma oficina verdadeira, e se uma rota mudar, o exemplo muda com ela. No fim, só as datas recuam.
//
// OS EXEMPLOS DO SITE (/c/exemplo e /r/exemplo) não lêem a oficina de exemplo ao vivo: lêem uma FOTOGRAFIA tirada no
// momento em que ela foi criada (tabela demo_examples). Quem tiver os acessos de demonstração pode mexer em tudo
// dentro da oficina de exemplo, mas não consegue mudar o que o site mostra a toda a gente. As datas da fotografia
// andam com o calendário, para o exemplo não envelhecer.
//
// Os três acessos (dono, gerente, mecânico) têm a senha que o fornecedor escolher. Essa senha não vai para o registo
// de acções. Repor apaga a oficina de exemplo inteira (dados e ficheiros) e cria outra: nenhuma outra oficina é tocada.
// ============================================================
import { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { sql, audit, supabase, BUCKET, temM0107, forgetSession, transaccoesAssentes, SEGREDO_INTERNO } from '../lib/core.js'

function superGuard() {
  return async (req: any, reply: any) => {
    try { await req.jwtVerify() } catch { return reply.code(401).send({ error: 'Não autenticado' }) }
    const [u] = await sql`select platform_admin from users where id = ${req.user.sub}`
    if (!u?.platform_admin) return reply.code(403).send({ error: 'Só o administrador da plataforma pode fazer isto.' })
  }
}

export const ACESSOS = [
  { papel: 'Dono', email: 'dono@exemplo.oficinahub.app', nome: 'Carla Exemplo' },
  { papel: 'Gerente', email: 'gerente@exemplo.oficinahub.app', nome: 'Mário Exemplo' },
  { papel: 'Mecânico', email: 'mecanico@exemplo.oficinahub.app', nome: 'Tomás Exemplo' },
]
const SEM_MIGRATION = 'A oficina de exemplo precisa da migration 0107.'
const iso = (d: Date) => d.toISOString().slice(0, 10)
const maisDias = (dia: string, n: number) => { const d = new Date(dia + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return iso(d) }
const lerJson = (v: any) => { if (v == null) return null; if (typeof v === 'string') { try { return JSON.parse(v) } catch { return null } } return v }

// ── Os exemplos do site: a fotografia, com as datas a andar com o calendário ──
const EH_DIA = /^\d{4}-\d{2}-\d{2}$/
function andarDatas(x: any, dias: number): any {
  if (!dias || x == null) return x
  if (typeof x === 'string') {
    if (EH_DIA.test(x)) return maisDias(x, dias)
    if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(x) && !isNaN(Date.parse(x))) return new Date(Date.parse(x) + dias * 86400000).toISOString()
    return x
  }
  if (Array.isArray(x)) return x.map(v => andarDatas(v, dias))
  if (typeof x === 'object') { const o: any = {}; for (const k of Object.keys(x)) o[k] = andarDatas(x[k], dias); return o }
  return x
}
export async function exemploDoSite(qual: 'car' | 'report'): Promise<any | null> {
  if (!(await temM0107())) return null
  const [r] = await sql`select payload, (current_date - taken_on)::int as dias from demo_examples where kind = ${qual}`
  const p = lerJson(r?.payload)
  return p ? { ...andarDatas(p, Number(r.dias) || 0), demo: true } : null
}

// Apagar todos os ficheiros de uma oficina (PDF, assinaturas, fotografias) da arca privada. Faz-se o melhor possível:
// se a arca não responder, a oficina apaga-se na mesma e os ficheiros ficam órfãos (não são de ninguém).
async function apagarFicheiros(tid: string): Promise<number> {
  let n = 0
  const pastas = [tid]
  try {
    while (pastas.length && n < 5000) {
      const pasta = pastas.shift() as string
      const { data, error } = await supabase.storage.from(BUCKET).list(pasta, { limit: 1000 })
      if (error || !data) break
      const ficheiros = data.filter((x: any) => x.id || x.metadata).map((x: any) => `${pasta}/${x.name}`)
      for (const x of data) if (!x.id && !x.metadata) pastas.push(`${pasta}/${x.name}`)
      for (let i = 0; i < ficheiros.length; i += 100) {
        const { error: e } = await supabase.storage.from(BUCKET).remove(ficheiros.slice(i, i + 100))
        if (!e) n += Math.min(100, ficheiros.length - i)
      }
    }
  } catch { /* fica como estiver */ }
  return n
}

// Apagar a oficina de exemplo. Antes de apagar, confere-se que a oficina marcada como exemplo É a de exemplo: tem de ter
// o acesso do dono de exemplo e não pode ter lá dentro nenhum administrador da plataforma. Se alguém, por engano,
// marcar uma oficina verdadeira como «de exemplo» na base de dados, esta função recusa-se a tocar-lhe.
export const NAO_E_EXEMPLO = 'A oficina marcada como «de exemplo» não é a de exemplo (não tem o acesso do dono de exemplo, ou tem um administrador da plataforma). Não lhe toco: é preciso ver isto na base de dados.'
async function apagarExemplo(): Promise<{ apagou: boolean; ficheiros: number }> {
  const [t] = await sql`select id from tenants where is_demo limit 1`
  if (t) {
    const [c] = await sql`select count(*) filter (where lower(email) = ${ACESSOS[0].email})::int as dono, count(*) filter (where platform_admin)::int as admins from users where tenant_id = ${t.id}`
    if (!c || c.dono !== 1 || c.admins !== 0) throw Object.assign(new Error(NAO_E_EXEMPLO), { recusa: true })
  }
  await sql`delete from demo_examples`
  if (!t) return { apagou: false, ficheiros: 0 }
  const us = await sql`select id from users where tenant_id = ${t.id}`
  const ficheiros = await apagarFicheiros(String(t.id))
  await sql`delete from tenants where id = ${t.id} and is_demo`
  for (const u of us) forgetSession(String(u.id))
  return { apagou: true, ficheiros }
}

export async function demoRoutes(app: FastifyInstance) {

  // ── PÚBLICO: há exemplos para mostrar no site? ──────────────
  let visto: { em: number; r: { car: boolean; report: boolean } } | null = null
  app.get('/public/demo', { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async () => {
    if (visto && Date.now() - visto.em < 30_000) return visto.r
    let r = { car: false, report: false }
    if (await temM0107()) {
      const linhas = await sql`select kind from demo_examples`
      r = { car: linhas.some((x: any) => x.kind === 'car'), report: linhas.some((x: any) => x.kind === 'report') }
    }
    visto = { em: Date.now(), r }
    return r
  })

  // ── CONSOLA: o estado da oficina de exemplo ─────────────────
  app.get('/admin/demo', { preHandler: [superGuard()] }, async () => {
    if (!(await temM0107())) return { available: false, exists: false, logins: ACESSOS.map(a => ({ role: a.papel, email: a.email })) }
    const [t] = await sql`
      select t.id, t.name, t.slug, t.active, t.created_at,
             (select count(*)::int from job_orders jo where jo.tenant_id = t.id and jo.status not in ('draft', 'cancelled')) as cars,
             (select count(*)::int from users u where u.tenant_id = t.id and u.active) as users
      from tenants t where t.is_demo limit 1`
    const ex = await sql`select kind, taken_on::text as taken_on from demo_examples`
    return { available: true, exists: !!t, tenant: t || null, logins: ACESSOS.map(a => ({ role: a.papel, email: a.email, name: a.nome })),
             examples: { car: ex.some((x: any) => x.kind === 'car'), report: ex.some((x: any) => x.kind === 'report') } }
  })

  // ── CONSOLA: criar a oficina de exemplo, ou repô-la do zero ──
  let aTrabalhar = false
  app.post('/admin/demo', { preHandler: [superGuard()] }, async (req: any, reply) => {
    if (!(await temM0107())) return reply.code(503).send({ error: SEM_MIGRATION })
    const b = z.object({ password: z.string().min(8).max(100) }).safeParse(req.body)
    if (!b.success) return reply.code(400).send({ error: 'Escolhe uma senha para os três acessos de exemplo, com 8 ou mais caracteres.' })
    if (aTrabalhar) return reply.code(409).send({ error: 'A oficina de exemplo já está a ser criada. Espera um momento.' })
    // os emails dos acessos de exemplo não podem ser de mais ninguém (entra-se só pelo email)
    const ocupados = await sql`select u.email from users u join tenants t on t.id = u.tenant_id where lower(u.email) in ${sql(ACESSOS.map(a => a.email))} and not t.is_demo`
    if (ocupados.length) return reply.code(409).send({ error: 'Já existe um acesso com um dos emails de exemplo noutra oficina.' })
    aTrabalhar = true
    visto = null
    let tid: string | null = null
    try {
      let antes: { apagou: boolean; ficheiros: number }
      try { antes = await apagarExemplo() } catch (e: any) { if (e?.recusa) return reply.code(409).send({ error: NAO_E_EXEMPLO }); throw e }
      const feito = await semear(app, String(req.headers.authorization || ''), b.data.password, (id) => { tid = id })
      // no registo de acções: que foi criada ou reposta, e o tamanho do exemplo. A senha não fica escrita em lado nenhum.
      await audit(sql, req.user.tid, req.user.sub, antes.apagou ? 'demo.reset' : 'demo.create', 'tenant', feito.tenantId, { carros: feito.cars, pedidos: feito.requests })
      return { ok: true, reset: antes.apagou, filesRemoved: antes.ficheiros, ...feito, logins: ACESSOS.map(a => ({ role: a.papel, email: a.email, name: a.nome })) }
    } catch (e: any) {
      // ficou a meio: desfaz-se o que houver, para não ficar um exemplo coxo
      try { if (tid) { await sql`update tenants set is_demo = true where id = ${tid}`; await apagarExemplo() } } catch { /* fica para a próxima tentativa */ }
      app.log.error(e)
      return reply.code(500).send({ error: `Não foi possível criar a oficina de exemplo. ${String(e?.message || '').slice(0, 200)}` })
    } finally { aTrabalhar = false; visto = null }
  })

  // ── CONSOLA: apagar a oficina de exemplo (e os exemplos do site) ──
  app.delete('/admin/demo', { preHandler: [superGuard()] }, async (req: any, reply) => {
    if (!(await temM0107())) return reply.code(503).send({ error: SEM_MIGRATION })
    if (aTrabalhar) return reply.code(409).send({ error: 'A oficina de exemplo está a ser criada. Espera um momento.' })
    let r: { apagou: boolean; ficheiros: number }
    try { r = await apagarExemplo() } catch (e: any) { if (e?.recusa) return reply.code(409).send({ error: NAO_E_EXEMPLO }); throw e }
    visto = null
    if (r.apagou) await audit(sql, req.user.tid, req.user.sub, 'demo.delete', 'tenant', null, {})
    return { ok: true, existed: r.apagou, filesRemoved: r.ficheiros }
  })
}

// ════════════════════════════════════════════════════════════
// SEMEAR: tudo pelas rotas da aplicação, com as sessões dos três acessos de exemplo.
// ════════════════════════════════════════════════════════════
async function semear(app: FastifyInstance, authDoFornecedor: string, senha: string, aoCriar: (tid: string) => void) {
  let n = 0
  // Um pedido às rotas do próprio servidor, sem passar pela rede. Leva o segredo do processo (não conta para os limites
  // por minuto) e só se dá por feito quando a transacção da rota assentou: o pedido seguinte já encontra o que este fez.
  const pede = async (tok: string | null, method: string, url: string, payload?: any): Promise<any> => {
    n++
    const r = await app.inject({
      method: method as any, url,
      headers: { 'x-oh-interno': SEGREDO_INTERNO, ...(tok ? { authorization: tok.startsWith('Bearer ') ? tok : `Bearer ${tok}` } : {}), ...(payload !== undefined ? { 'content-type': 'application/json' } : {}) },
      ...(payload !== undefined ? { payload: JSON.stringify(payload) } : {}),
    })
    await transaccoesAssentes()
    let corpo: any = null
    try { corpo = r.json() } catch { /* sem corpo */ }
    if (r.statusCode >= 400) throw new Error(`(${method} ${url.split('?')[0].replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, '…')}: ${r.statusCode}${corpo?.error ? `, ${String(corpo.error).slice(0, 120)}` : ''})`)
    return corpo
  }
  const hoje = iso(new Date())

  // 1. a oficina, pela mesma rota da consola (nasce com tipos de serviço, lista de qualidade, modelo de inspeção e termos em rascunho)
  let slug = 'oficina-exemplo'
  const [ocupado] = await sql`select 1 from tenants where slug = ${slug}`
  if (ocupado) slug = `oficina-exemplo-${Math.random().toString(36).slice(2, 7)}`
  const criada = await pede(authDoFornecedor, 'POST', '/api/v1/admin/workshops', {
    name: 'Oficina Exemplo', slug, vatRate: 16, brandColor: '#0E7490', phone: '84 000 0000',
    ownerName: ACESSOS[0].nome, ownerEmail: ACESSOS[0].email, ownerPassword: senha, timezone: 'Africa/Maputo',
  })
  const tid = String(criada.tenantId)
  aoCriar(tid)
  await sql`update tenants set is_demo = true, address = 'Av. de Exemplo, 100, Matola', email = 'geral@exemplo.oficinahub.app' where id = ${tid}`
  await sql`update users set must_change_password = false where tenant_id = ${tid}`
  // a inspeção de exemplo não tem fotografias (não há carro nenhum para fotografar): as fotografias deixam de ser obrigatórias aqui
  await sql`update ppi_fields set required = false where tenant_id = ${tid} and field_type = 'photo'`

  // 2. o dono entra e arruma a casa
  const D = String((await pede(null, 'POST', '/auth/login', { email: ACESSOS[0].email, password: senha })).accessToken)
  await pede(D, 'PUT', '/api/v1/settings/workshop', {
    name: 'Oficina Exemplo', phone: '84 000 0000', email: 'geral@exemplo.oficinahub.app', address: 'Av. de Exemplo, 100, Matola', brandColor: '#0E7490',
    diagAuthorizationOn: false, allowThirdPartySigner: true, payBeforeDelivery: false, ppiRequireStates: true, ppiEvidence: 'none', laborRate: 1500,
    warrantyLaborDays: 30, warrantyLaborKm: 5000, warrantyPartsMonths: 12, customerPageOn: true,
  })
  const termos = await pede(D, 'GET', '/api/v1/settings/terms')
  const rasc = (termos.kinds || []).find((k: any) => k.kind === 'geral')?.draft
  let versao: string | null = null
  if (rasc) {
    const texto = 'TERMOS DE EXEMPLO DA OFICINA EXEMPLO\n\nEste texto é inventado e serve só para a demonstração. Numa oficina verdadeira estão aqui os termos que o cliente aceita ao deixar o carro: '
      + 'o que a oficina faz e não faz, os prazos para aprovar o orçamento e levantar o carro, a garantia do trabalho e o parqueamento.\n\n1. O cliente autoriza a oficina a diagnosticar o veículo.\n'
      + '2. Nenhum trabalho com custo começa sem o orçamento aprovado.\n3. A garantia da mão-de-obra é a que fica escrita na entrega.'
    await pede(D, 'PATCH', `/api/v1/settings/terms/${rasc.id}`, { version: '1.0', content: texto, parkingFee: 500, parkingGraceDays: 5 })
    await pede(D, 'POST', `/api/v1/settings/terms/${rasc.id}/activate`, {})
    versao = '1.0'
  }

  // numa demonstração mostra-se a oficina a trabalhar: o guia de arranque fica arrumado
  await pede(D, 'POST', '/api/v1/setup/guide/dismiss', {})

  // 3. a equipa: um gerente e um mecânico
  const equipa = await pede(D, 'GET', '/api/v1/team')
  const papel = (codigo: string) => (equipa.roles || []).find((r: any) => r.code === codigo)?.id
  await pede(D, 'POST', '/api/v1/team', { fullName: ACESSOS[1].nome, email: ACESSOS[1].email, roleId: papel('manager'), password: senha })
  await pede(D, 'POST', '/api/v1/team', { fullName: ACESSOS[2].nome, email: ACESSOS[2].email, roleId: papel('technician'), password: senha })
  await sql`update users set must_change_password = false where tenant_id = ${tid}`
  const G = String((await pede(null, 'POST', '/auth/login', { email: ACESSOS[1].email, password: senha })).accessToken)

  // 4. o que é preciso para dar entradas
  const lista = (await pede(G, 'GET', '/api/v1/service-types')).data as any[]
  const tipo = (nome: string) => { const t = lista.find(x => x.name === nome); if (!t) throw new Error(`(falta o tipo de serviço «${nome}»)`); return { serviceTypeId: t.id, typeName: t.name } }
  const [un] = await sql`select id from business_units where tenant_id = ${tid} order by created_at limit 1`
  if (!un) throw new Error('(a oficina nasceu sem unidade)')
  const agora = () => new Date().toISOString()
  const entrada = async (cliente: { fullName: string; phone: string }, carro: { plate: string; brand: string; model: string; year?: number }, servicos: string[], relato: string, km: number): Promise<string> => {
    const r = await pede(G, 'POST', '/api/v1/receptions', {
      businessUnitId: un.id, customer: cliente, vehicle: carro, entryType: 'quick', kmEntry: km, fuelLevel: 4, declaredValuables: 'nenhum',
      intentions: [relato], services: servicos.map(tipo), clientPresence: 'leaves',
      ...(versao ? { termsVersion: versao, termsAcceptedAt: agora() } : { termsVersion: null }), diagnosisAuthorizedAt: agora(), dataConsentAt: agora(),
    })
    await sql`update job_orders set signed_at = now() where id = ${r.id} and tenant_id = ${tid}`
    return String(r.id)
  }
  const servicosDe = async (jo: string) => sql`select id, type_name from job_services where job_order_id = ${jo} and tenant_id = ${tid} order by created_at, type_name`
  const fase = (jo: string, status: string) => pede(D, 'POST', `/api/v1/receptions/${jo}/status`, { status })
  const precos = async (jo: string, valores: number[]) => { const ss = await servicosDe(jo); for (let i = 0; i < ss.length; i++) await pede(D, 'POST', `/api/v1/os/services/${ss[i].id}/labor`, { fixedPrice: valores[i] ?? valores[valores.length - 1] }) }
  const feitos = async (jo: string, naoFeito?: { nome: string; motivo: string }) => {
    for (const s of await servicosDe(jo)) {
      if (naoFeito && s.type_name === naoFeito.nome) await pede(G, 'POST', `/api/v1/os/services/${s.id}/status`, { status: 'not_done', reason: naoFeito.motivo })
      else await pede(G, 'POST', `/api/v1/os/services/${s.id}/status`, { status: 'done' })
    }
  }
  const qc = async (jo: string, aprovar = true) => {
    await pede(G, 'POST', `/api/v1/os/${jo}/start-qc`, {})
    await pede(G, 'GET', `/api/v1/os/${jo}/qc`)
    if (aprovar) await pede(D, 'POST', `/api/v1/os/${jo}/qc/approve`, { all: true })
  }
  // Uma visita inteira, entregue há `ha` dias: entrada, preços, trabalho, controlo de qualidade, pagamento e entrega.
  const visitaEntregue = async (cliente: any, carro: any, servicos: string[], relato: string, km: number, valores: number[], ha: number, paraCliente: any, naoFeito?: { nome: string; motivo: string }, pago?: number) => {
    const jo = await entrada(cliente, carro, servicos, relato, km)
    await precos(jo, valores)
    await fase(jo, 'in_progress'); await feitos(jo, naoFeito); await qc(jo)
    const total = pago ?? valores.slice(0, servicos.length).reduce((a, b) => a + b, 0)
    await pede(G, 'POST', `/api/v1/os/${jo}/pay`, { amount: total, method: 'mpesa', paidOn: maisDias(hoje, -ha) })
    await pede(G, 'POST', `/api/v1/receptions/${jo}/deliver`, { kmExit: km + 12, today: hoje, ...(paraCliente ? { forCustomer: paraCliente } : {}) })
    // só as datas recuam: a entrada dois dias antes da entrega, a garantia a contar da entrega
    await sql`update job_orders set received_at = now() - make_interval(days => ${ha + 2}), created_at = now() - make_interval(days => ${ha + 2}),
                                    delivered_at = now() - make_interval(days => ${ha}),
                                    warranty_until = warranty_until - ${ha}::int, warranty_parts_until = (warranty_parts_until - ${ha}::int)::date
              where id = ${jo} and tenant_id = ${tid}`
    await sql`update vehicle_recommendations set created_at = now() - make_interval(days => ${ha}) where job_order_id = ${jo} and tenant_id = ${tid}`
    return jo
  }

  // 5. o carro com história (é o do exemplo do site): duas visitas entregues e uma terceira a decorrer
  const amelia = { fullName: 'Amélia Exemplo', phone: '840000101' }
  const hilux = { plate: 'ABC-123-MC', brand: 'Toyota', model: 'Hilux', year: 2018 }
  await visitaEntregue(amelia, hilux, ['Revisão / manutenção', 'Mecânica geral', 'Travões'], 'Revisão dos 80 mil e um barulho ao travar', 81200, [6500, 4200, 9800], 95,
    { summary: 'Fizemos a revisão dos 80 mil: óleo, filtros e velas. O barulho ao travar vem dos discos da frente, que estão no limite.',
      nextServiceDate: maisDias(hoje, 170), nextServiceKm: 91000, nextServiceNote: 'Revisão dos 90 mil', recommendations: ['Trocar os discos e as pastilhas da frente'] },
    { nome: 'Travões', motivo: 'A cliente preferiu trocar os discos na próxima visita.' }, 10700)
  await visitaEntregue(amelia, hilux, ['Suspensão e direção', 'Pneus e alinhamento'], 'Carro a fugir para a direita', 86400, [12500, 2800], 20,
    { summary: 'Substituímos os amortecedores da frente e alinhámos a direcção. O carro deixou de fugir para a direita.' })
  const emCurso = await entrada(amelia, hilux, ['Travões', 'Ar condicionado'], 'Trocar os discos da frente e ver o ar condicionado, que não arrefece', 88950)
  await precos(emCurso, [9800, 3500]); await fase(emCurso, 'in_progress')
  await sql`update job_orders set estimated_delivery = now() + interval '2 days' where id = ${emCurso} and tenant_id = ${tid}`
  const pag = await pede(G, 'GET', `/api/v1/os/${emCurso}/customer-page`)
  const codigoCarro = String(pag?.url || '').split('/c/')[1] || ''

  // 6. os outros carros, um em cada fase
  await entrada({ fullName: 'Bruno Exemplo', phone: '840000202' }, { plate: 'BCD-234-MC', brand: 'BMW', model: '320d', year: 2016 }, ['Diagnóstico'], 'Luz do motor acesa e falhas ao acelerar', 142300)
  const c3 = await entrada({ fullName: 'Célia Exemplo', phone: '840000303' }, { plate: 'CDE-345-MC', brand: 'Ford', model: 'Ranger', year: 2019 }, ['Electricidade / auto-eléctrica'], 'A bateria descarrega durante a noite', 97800)
  await fase(c3, 'awaiting_quote'); await precos(c3, [4800]); await fase(c3, 'quote_sent')
  const c4 = await entrada({ fullName: 'Dinis Exemplo', phone: '840000404' }, { plate: 'DEF-456-MC', brand: 'Mazda', model: 'BT-50', year: 2017 }, ['Mecânica geral'], 'Fuga de óleo por baixo do motor', 118600)
  await precos(c4, [7400]); await fase(c4, 'in_progress'); await feitos(c4); await qc(c4, false)
  const c5 = await entrada({ fullName: 'Elsa Exemplo', phone: '840000505' }, { plate: 'EFG-567-MC', brand: 'Nissan', model: 'Navara', year: 2020 }, ['Revisão / manutenção'], 'Revisão dos 60 mil', 60150)
  await precos(c5, [6900]); await fase(c5, 'in_progress'); await feitos(c5); await qc(c5)
  await visitaEntregue({ fullName: 'Fábio Exemplo', phone: '840000606' }, { plate: 'FGH-678-MC', brand: 'Honda', model: 'Fit', year: 2015 }, ['Serviço rápido'], 'Mudança de óleo', 133400, [3200], 3,
    { summary: 'Mudança de óleo e filtro.', nextServiceKm: 141000, nextServiceNote: 'Próxima mudança de óleo' })

  // 7. uma inspeção antes da compra, feita e partilhada (é a do exemplo do site)
  const insJo = await entrada({ fullName: 'Gilda Exemplo', phone: '840000707' }, { plate: 'XYZ-456-MC', brand: 'Toyota', model: 'Fortuner', year: 2018 }, ['Inspeção antes da compra (PPI)'], 'Inspeção antes de comprar', 104700)
  const insp = await pede(G, 'POST', '/api/v1/ppi/start', { jobOrderId: insJo, level: 'standard' })
  await pede(G, 'PUT', `/api/v1/ppi/${insp.id}/characterise`, { fuelType: 'diesel', drivetrain: '4x4_desligavel', gearbox: 'automatica' })
  const modelo = await pede(G, 'GET', `/api/v1/ppi/template?level=${insp.level || 'standard'}&fuel=diesel&drivetrain=4x4_desligavel`)
  const ACHADOS: Record<string, { estado: string; nota: string; numeros?: Record<string, number> }> = {
    'Discos e pastilhas — eixo dianteiro': { estado: 'mau', nota: 'Pastilhas no limite (2 mm) e discos com rebordo. Trocar antes de usar o carro.' },
    'Ar condicionado / climatização': { estado: 'mau', nota: 'Não arrefece: sai a 21 °C. Sem gás, ou com fuga no circuito.', numeros: { 'Temperatura (°C)': 21 } },
    'Pneu traseiro esquerdo': { estado: 'aceitavel', nota: '3 mm de piso. Trocar em breve.', numeros: { 'Profundidade do piso': 3 } },
    'Pneu traseiro direito': { estado: 'aceitavel', nota: '3 mm de piso. Trocar em breve.', numeros: { 'Profundidade do piso': 3 } },
    'Pneu dianteiro esquerdo': { estado: 'bom', nota: '', numeros: { 'Profundidade do piso': 6 } },
    'Pneu dianteiro direito': { estado: 'bom', nota: '', numeros: { 'Profundidade do piso': 6 } },
    'Fugas visíveis (óleo, água, transmissão)': { estado: 'aceitavel', nota: 'Ligeira humidade de óleo na tampa das válvulas. Vigiar.' },
    'Fluido de travões (tester)': { estado: 'aceitavel', nota: 'Humidade a subir: trocar na próxima revisão.', numeros: { 'Humidade': 2.4, 'Ponto de ebulição': 168 } },
    'Teste de bateria (tester)': { estado: 'bom', nota: '', numeros: { 'Tensão': 12.6, 'Saúde (SOH)': 86, 'CCA medido': 610, 'CCA nominal': 700 } },
    'Travões e ABS': { estado: 'bom', nota: 'ABS sem erros. As pastilhas da frente estão no limite (ver o eixo dianteiro).', numeros: { 'Espessura pastilhas (mm)': 2 } },
    'Sensores de estacionamento': { estado: 'na', nota: '' },
    'Câmara de marcha-atrás': { estado: 'na', nota: '' },
  }
  for (const s of modelo.sections || []) {
    for (const p of s.points || []) {
      const a = ACHADOS[p.name] || { estado: 'bom', nota: '' }
      let notaPosta = false
      for (const f of p.fields || []) {
        if (f.field_type === 'state') await pede(G, 'PUT', `/api/v1/ppi/${insp.id}/answer`, { fieldId: f.id, pointId: p.id, valueState: a.estado })
        else if (f.field_type === 'number' && a.numeros && a.numeros[f.label] != null) await pede(G, 'PUT', `/api/v1/ppi/${insp.id}/answer`, { fieldId: f.id, pointId: p.id, valueNumber: a.numeros[f.label] })
        else if (f.field_type === 'text' && a.nota && !notaPosta) { await pede(G, 'PUT', `/api/v1/ppi/${insp.id}/answer`, { fieldId: f.id, pointId: p.id, valueText: a.nota }); notaPosta = true }
      }
    }
  }
  await pede(G, 'PUT', `/api/v1/ppi/${insp.id}/summary`, { text: 'Carro em bom estado geral e sem sinais de acidente. Antes de comprar, conte com as pastilhas e os discos da frente e com a reparação do ar condicionado. Os pneus de trás duram pouco mais.' })
  await pede(G, 'POST', `/api/v1/ppi/${insp.id}/done`, {})
  const partilha = await pede(D, 'POST', `/api/v1/ppi/${insp.id}/share`, { days: 365 })
  // a inspeção acabou: o carro passa pelo controlo de qualidade e sai, como os outros
  await qc(insJo)
  await pede(G, 'POST', `/api/v1/receptions/${insJo}/deliver`, { kmExit: 104700, today: hoje })
  await sql`update job_orders set received_at = now() - interval '1 day', created_at = now() - interval '1 day' where id = ${insJo} and tenant_id = ${tid}`

  // 8. duas marcações por tratar
  await pede(G, 'POST', '/api/v1/bookings/quick', { customerName: 'Hélio Exemplo', customerPhone: '840000808', make: 'Toyota', model: 'Corolla', plate: 'HIJ-789-MC', note: 'Revisão e trocar dois pneus.', bookingDate: maisDias(hoje, 2) + 'T09:00:00.000Z' })
  await pede(G, 'POST', '/api/v1/bookings/quick', { customerName: 'Inês Exemplo', customerPhone: '840000909', make: 'Kia', model: 'Sportage', note: 'Barulho na suspensão de trás.' })

  // 9. a fotografia dos dois exemplos do site, tal como o público os vê
  let carro = false, relatorio = false
  if (codigoCarro) {
    const p = await pede(null, 'GET', `/api/v1/public/car/${codigoCarro}`)
    await sql`insert into demo_examples (kind, payload) values ('car', ${sql.json(p)})
              on conflict (kind) do update set payload = excluded.payload, taken_on = current_date, taken_at = now()`
    carro = true
  }
  if (partilha?.token) {
    const p = await pede(null, 'GET', `/api/v1/public/ppi/${partilha.token}`)
    await sql`insert into demo_examples (kind, payload) values ('report', ${sql.json(p)})
              on conflict (kind) do update set payload = excluded.payload, taken_on = current_date, taken_at = now()`
    relatorio = true
  }
  const [conta] = await sql`select (select count(*)::int from job_orders where tenant_id = ${tid}) as cars, (select count(*)::int from quick_bookings where tenant_id = ${tid}) as bookings`
  return { tenantId: tid, slug, cars: conta.cars, bookings: conta.bookings, requests: n, examples: { car: carro, report: relatorio } }
}
