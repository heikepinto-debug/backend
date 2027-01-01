// ============================================================
// REVISÕES A CHEGAR (v137)
//
// Pedido do dono (30 Dez 2026): «a app deve lembrar somente o cliente de ver se já não está na hora, porque é
// média, pode variar»; «era bom termos notificações por WhatsApp e email também para os clientes».
//
// A lista dos carros cuja próxima revisão está a chegar ou já passou, para a oficina lembrar o cliente. A revisão
// é a que a oficina escreveu em «Próximo serviço» ou, na falta dela, a da média das revisões anteriores.
//
// A APLICAÇÃO NÃO ENVIA NADA. Escreve a mensagem; quem está a usar toca no botão e abre o WhatsApp, o email ou o
// telefone do aparelho. A mensagem sai do número da oficina, que é o que o cliente conhece, e não tem custo.
// Aqui só se regista QUE alguém lembrou, quando e por onde.
//
// QUEM VÊ: quem atende clientes (reception:create: o dono, o gerente, a recepção). O mecânico e o vendedor não: a
// lista tem o nome e o telefone do cliente.
// O nome e o telefone do cliente NUNCA vão para o registo de acções nem para o registo de erros.
// Precisa das migrations 0107 (página do cliente e próximo serviço), 0108 (tipos que contam como revisão) e 0109.
// ============================================================
import { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { withTenant, audit, can, temM0107, temM0108, temM0109, enderecoDaApp, fusoDe } from '../lib/core.js'
import { vencimento, estaAChegar, quandoDito, mensagemDoLembrete, assuntoDoLembrete, diasEntreDias, MENSAGEM_DE_ORIGEM, type Escrito } from '../lib/lembretes.js'
import { historiasDaOficina, jaCumprido, codigoPara, ligacaoDoCarro } from './garage.js'

function guard(perm: string) {
  return async (req: any, reply: any) => {
    try { await req.jwtVerify() } catch { return reply.code(401).send({ error: 'Não autenticado' }) }
    if (!can(req.user.perms, perm)) return reply.code(403).send({ error: 'Sem permissão', needed: perm })
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
// o que falta na base de dados para a lista funcionar (por ordem), dito a quem a abre
async function emFalta(): Promise<string[]> {
  const f: string[] = []
  if (!(await temM0107())) f.push('0107')
  if (!(await temM0108())) f.push('0108')
  if (!(await temM0109())) f.push('0109')
  return f
}
const SEM_MIGRATION = (f: string[]) => `A lista das revisões a chegar ainda não está disponível: falta aplicar ${f.length === 1 ? 'a migration' : 'as migrations'} ${f.join(', ').replace(/, ([^,]*)$/, ' e $1')} na base de dados.`
export const DIAS_LEMBRADO = 30        // um lembrete feito há menos de 30 dias põe o carro em «já lembrados»
const DIAS_PARA_DESFAZER = 7
const MAXIMO = 300

export const lembretesProntos = async () => (await temM0107()) && (await temM0108()) && (await temM0109())

export type LinhaDeLembrete = {
  vehicleId: string; joId: string; plate: string | null; car: string
  customer: { name: string | null; phone: string | null; email: string | null }
  basis: 'written' | 'average'; dueDate: string; dueKm: number | null; exactDate: boolean; note: string | null; kmPerMonth: number | null
  inDays: number                                   // dias que faltam (negativo: já passou)
  lastVisit: { date: string; km: number | null }
  message: string; subject: string; link: string | null
  reminded: { id: string; at: string; by: string | null; channel: string } | null
}

// As revisões a chegar de uma oficina (ou de um só carro, com `so`). `app` é o endereço da aplicação, para o link da
// página do cliente; sem ele (ou com `semLigacoes`) a mensagem vai sem link e não se cria código nenhum.
export async function revisoesAChegar(tx: any, tid: string, o: { so?: string | null; app?: string | null; semLigacoes?: boolean } = {}):
  Promise<{ days: number; today: string; pageOn: boolean; country: string | null; rows: LinhaDeLembrete[]; truncated: boolean }> {
  const [t] = await tx`select name, country, reminder_days, reminder_message, customer_page_on from tenants where id = ${tid}`
  const dias = Number(t?.reminder_days) || 21
  const tz = await fusoDe(tid)
  const hoje = new Date().toLocaleDateString('en-CA', { timeZone: tz })
  const mapa = await historiasDaOficina(tx, tid, tz, o.so || null)
  const fora = [...mapa.values()].filter(c => !c.naOficina)                 // com o carro na oficina não há nada para lembrar
  if (!fora.length) return { days: dias, today: hoje, pageOn: !!t?.customer_page_on, country: t?.country || null, rows: [], truncated: false }
  const carros = await tx`
    select v.id, v.plate, v.brand, v.model, v.next_service_date::text as next_service_date, v.next_service_km, v.next_service_note,
           v.next_service_customer_id, v.next_service_set_at, v.share_token, v.share_customer_id
    from vehicles v where v.tenant_id = ${tid} and v.id = any(${fora.map(c => c.vehicleId)}::uuid[])`
  const porId = new Map<string, any>(carros.map((v: any) => [String(v.id), v]))
  const achados: { c: (typeof fora)[number]; v: any; d: NonNullable<ReturnType<typeof vencimento>> }[] = []
  for (const c of fora) {
    const v = porId.get(c.vehicleId); if (!v) continue
    const dele = !!v.next_service_customer_id && c.todos.includes(String(v.next_service_customer_id))
    // o que a oficina escreveu manda; mas o que foi escrito antes da última revisão entregue já foi cumprido
    const escrito: Escrito | null = dele && (v.next_service_date || v.next_service_km != null || v.next_service_note) && !jaCumprido(v.next_service_set_at, c.historia)
      ? { date: v.next_service_date || null, km: v.next_service_km ?? null, note: v.next_service_note || null } : null
    const d = vencimento(escrito, c.historia.revisoes, c.historia.leituras)
    if (d && estaAChegar(d.dueDate, hoje, dias)) achados.push({ c, v, d })
  }
  if (!achados.length) return { days: dias, today: hoje, pageOn: !!t?.customer_page_on, country: t?.country || null, rows: [], truncated: false }
  const ids = achados.map(a => a.c.vehicleId)
  const clientes = await tx`select id, full_name, phone, email from customers where tenant_id = ${tid} and id = any(${achados.map(a => a.c.principal)}::uuid[])`
  const cli = new Map<string, any>(clientes.map((x: any) => [String(x.id), x]))
  const feitos = await tx`
    select distinct on (r.vehicle_id) r.id, r.vehicle_id, r.customer_id, r.channel, r.created_at, u.full_name as by_name
    from service_reminders r left join users u on u.id = r.created_by
    where r.tenant_id = ${tid} and r.vehicle_id = any(${ids}::uuid[]) and r.created_at > now() - make_interval(days => ${DIAS_LEMBRADO})
    order by r.vehicle_id, r.created_at desc`
  const lembrado = new Map<string, any>(feitos.map((r: any) => [String(r.vehicle_id), r]))
  // por lembrar primeiro (a revisão mais antiga em cima); depois os já lembrados (o lembrete mais recente em cima)
  const ordenados = achados.map(a => {
    const r = lembrado.get(a.c.vehicleId)
    // um lembrete feito a um dono anterior não conta; nem um feito antes da última saída do carro (era de outra revisão)
    return { ...a, r: r && a.c.todos.includes(String(r.customer_id)) && new Date(r.created_at).getTime() > a.c.ultima.em ? r : null }
  }).sort((a, b) => (a.r ? 1 : 0) - (b.r ? 1 : 0) || (a.r ? new Date(b.r.created_at).getTime() - new Date(a.r.created_at).getTime() : a.d.dueDate < b.d.dueDate ? -1 : a.d.dueDate > b.d.dueDate ? 1 : 0))
  const cortada = ordenados.length > MAXIMO
  const comLink = !o.semLigacoes && !!o.app && !!t?.customer_page_on
  const rows: LinhaDeLembrete[] = []
  for (const a of ordenados.slice(0, MAXIMO)) {
    const { c, v, d } = a, x = cli.get(c.principal) || {}
    const carro = [v.brand, v.model].filter(Boolean).join(' ')
    let link: string | null = null
    if (comLink) {
      // o código da página do cliente: o que já existe para este cliente, ou um novo (como quando se abre a janela «Página do cliente»)
      const codigo = v.share_token && v.share_customer_id && c.todos.includes(String(v.share_customer_id)) ? String(v.share_token)
        : await codigoPara(tx, tid, c.vehicleId, { principal: c.principal, todos: c.todos })
      link = codigo ? ligacaoDoCarro(o.app!, codigo) : null
    }
    const dados = { nome: x.full_name || null, oficina: t?.name || 'a oficina', carro: carro || null, matricula: v.plate || null, quando: quandoDito(d, hoje), link }
    rows.push({
      vehicleId: c.vehicleId, joId: c.ultima.joId, plate: v.plate || null, car: carro,
      customer: { name: x.full_name || null, phone: x.phone || null, email: x.email || null },
      basis: d.basis, dueDate: d.dueDate, dueKm: d.dueKm, exactDate: d.exactDate, note: d.note, kmPerMonth: d.kmPerMonth,
      inDays: diasEntreDias(hoje, d.dueDate), lastVisit: { date: c.ultima.dia, km: c.ultima.km },
      message: mensagemDoLembrete(t?.reminder_message, dados), subject: assuntoDoLembrete(dados), link,
      reminded: a.r ? { id: String(a.r.id), at: new Date(a.r.created_at).toISOString(), by: a.r.by_name || null, channel: String(a.r.channel) } : null,
    })
  }
  return { days: dias, today: hoje, pageOn: !!t?.customer_page_on, country: t?.country || null, rows, truncated: cortada }
}

// Quantas revisões a chegar estão por lembrar, para o aviso do «Hoje». A conta guarda-se um minuto por oficina (o
// «Hoje» abre muitas vezes seguidas) e esquece-se quando alguém regista ou desfaz um lembrete, ou muda as Definições.
// Um carro que é entregue ou que dá entrada muda a conta no minuto seguinte.
const contas = new Map<string, { em: number; n: number }>()
const VALE = 60_000
export const esquecerContaDosLembretes = (tid: string) => { contas.delete(tid) }
export async function porLembrar(tx: any, tid: string): Promise<number> {
  if (!(await lembretesProntos())) return 0
  const c = contas.get(tid)
  if (c && Date.now() - c.em < VALE) return c.n
  const r = await revisoesAChegar(tx, tid, { semLigacoes: true })
  const n = r.rows.filter(x => !x.reminded).length
  contas.set(tid, { em: Date.now(), n })
  return n
}

export async function reminderRoutes(app: FastifyInstance) {

  // A lista. Quem atende clientes.
  app.get('/reminders/service', { preHandler: [guard('reception:create')] }, async (req: any) => {
    if (!(await lembretesProntos())) return { available: false, reason: 'migration', message: SEM_MIGRATION(await emFalta()) }
    const tid = req.user.tid
    const r = await withTenant(tid, (tx) => revisoesAChegar(tx, tid, { app: enderecoDaApp(req) }))
    const porFazer = r.rows.filter(x => !x.reminded).length
    contas.set(tid, { em: Date.now(), n: porFazer })
    return { available: true, days: r.days, today: r.today, pageOn: r.pageOn, country: r.country, remindedDays: DIAS_LEMBRADO, rows: r.rows,
             counts: { todo: porFazer, done: r.rows.length - porFazer }, truncated: r.truncated }
  })

  // Registar que se lembrou o cliente de um carro (o botão do WhatsApp, do email ou do telefone faz isto ao abrir a
  // aplicação do aparelho; «Já lembrei» regista sem abrir nada). Só para carros que estão na lista.
  app.post('/reminders/service', { preHandler: [guard('reception:create')] }, async (req: any, reply) => {
    const b = z.object({ vehicleId: z.string().regex(UUID), channel: z.enum(['whatsapp', 'email', 'phone', 'other']) }).safeParse(req.body)
    if (!b.success) return reply.code(400).send({ error: 'Dados inválidos' })
    if (!(await lembretesProntos())) return reply.code(503).send({ error: SEM_MIGRATION(await emFalta()) })
    const tid = req.user.tid, d = b.data
    const r = await withTenant(tid, async (tx) => {
      const lista = await revisoesAChegar(tx, tid, { so: d.vehicleId, semLigacoes: true })
      const linha = lista.rows.find(x => x.vehicleId === d.vehicleId)
      if (!linha) return null
      // dois toques seguidos no mesmo botão são um lembrete só
      if (linha.reminded && linha.reminded.channel === d.channel && Date.now() - Date.parse(linha.reminded.at) < 60_000)
        return { id: linha.reminded.id, created_at: linha.reminded.at, repetido: true }
      const [c] = await tx`select customer_id from job_orders where id = ${linha.joId} and tenant_id = ${tid}`
      const [n] = await tx`
        insert into service_reminders (tenant_id, vehicle_id, customer_id, channel, basis, due_date, due_km, created_by)
        values (${tid}, ${d.vehicleId}, ${c.customer_id}, ${d.channel}, ${linha.basis}, ${linha.dueDate}, ${linha.dueKm}, ${req.user.sub})
        returning id, created_at`
      // no registo de acções fica o canal e a origem: nunca o nome nem o telefone do cliente
      await audit(tx, tid, req.user.sub, 'reminder.sent', 'vehicle', d.vehicleId, { canal: d.channel, base: linha.basis })
      return n
    })
    if (!r) return reply.code(404).send({ error: 'Este carro não está na lista das revisões a chegar.' })
    esquecerContaDosLembretes(tid)
    return reply.code((r as any).repetido ? 200 : 201).send({ ok: true, reminder: { id: r.id, at: new Date(r.created_at).toISOString(), by: req.user.name || null, channel: d.channel } })
  })

  // Desfazer um lembrete registado por engano (até uma semana depois).
  app.delete('/reminders/service/:id', { preHandler: [guard('reception:create')] }, async (req: any, reply) => {
    const id = String(req.params.id || '')
    if (!UUID.test(id)) return reply.code(404).send({ error: 'Lembrete não encontrado' })
    if (!(await lembretesProntos())) return reply.code(503).send({ error: SEM_MIGRATION(await emFalta()) })
    const tid = req.user.tid
    const r = await withTenant(tid, async (tx) => {
      const [x] = await tx`select id, vehicle_id, channel, (created_at > now() - make_interval(days => ${DIAS_PARA_DESFAZER})) as recente from service_reminders where id = ${id} and tenant_id = ${tid}`
      if (!x) return { code: 404, error: 'Lembrete não encontrado' }
      if (!x.recente) return { code: 409, error: 'Este lembrete já tem mais de uma semana: fica no registo.' }
      await tx`delete from service_reminders where id = ${id} and tenant_id = ${tid}`
      await audit(tx, tid, req.user.sub, 'reminder.undone', 'vehicle', x.vehicle_id, { canal: x.channel })
      return { ok: true }
    })
    if ((r as any).code) return reply.code((r as any).code).send({ error: (r as any).error })
    esquecerContaDosLembretes(tid)
    return reply.send({ ok: true })
  })
}

export { MENSAGEM_DE_ORIGEM }
