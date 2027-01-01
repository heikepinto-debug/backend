// ============================================================
// OFICINAHUB — lib central: DB com contexto de tenant, auth, audit
// ============================================================
import { randomBytes } from 'node:crypto'
import postgres from 'postgres'
import bcrypt from 'bcryptjs'
import { createClient } from '@supabase/supabase-js'

export const sql = postgres(process.env.DATABASE_URL!, {
  max: 10,
  idle_timeout: 30,
  prepare: false,           // necessário p/ pooler transaction-mode do Supabase
})

export const supabase = createClient(
  process.env.SUPABASE_URL!,
  process.env.SUPABASE_SERVICE_KEY!
)

export const BUCKET = process.env.STORAGE_BUCKET || 'reception-media'

// ── Isolamento entre oficinas ────────────────────────────────
// A ligação à base de dados é feita com o utilizador dono das tabelas,
// a quem o RLS NÃO se aplica. Por isso, dentro de cada transação de
// oficina, baixamos para o papel "oh_app" (criado na migration 0077),
// que não tem bypass: a partir daí a base de dados só devolve e só
// aceita linhas da oficina em current_tenant_id(), mesmo que uma query
// se esqueça do filtro por tenant.
// Se o papel ainda não existir (migration por aplicar), o servidor
// continua a funcionar como antes e /health diz "off".
let isolation: 'enforced' | 'off' = 'off'
let lastProbe = 0
export async function probeTenantIsolation(): Promise<'enforced' | 'off'> {
  lastProbe = Date.now()
  try {
    await sql.begin(async (tx) => { await tx`set local role oh_app` })
    isolation = 'enforced'
  } catch { isolation = 'off' }
  return isolation
}
export const tenantIsolation = () => isolation

// ── Executa uma função com o tenant definido (activa o RLS) ──
export async function withTenant<T>(
  tenantId: string,
  fn: (tx: postgres.TransactionSql) => Promise<T>
): Promise<T> {
  // enquanto estiver "off", volta a tentar de minuto a minuto (ex.: migration aplicada depois do deploy)
  if (isolation === 'off' && Date.now() - lastProbe > 60_000) await probeTenantIsolation()
  const p = sql.begin(async (tx) => {
    await tx`select set_config('app.current_tenant', ${tenantId}, true)`
    if (isolation === 'enforced') await tx`set local role oh_app`
    return fn(tx)
  }) as Promise<T>
  // (v135) fica-se a saber quando a transacção assenta (ver transaccoesAssentes); nada muda para quem a pediu
  emCurso.add(p); p.then(() => emCurso.delete(p), () => emCurso.delete(p))
  return p
}

// ── As transacções em curso (v135) ───────────────────────────
// As rotas respondem um instante ANTES de a transacção delas fechar (a resposta parte de dentro do withTenant). Para
// quem pede pela rede isso não se nota. Mas quem chama as rotas de dentro do próprio servidor, umas a seguir às
// outras (a oficina de exemplo é feita assim), tem de esperar que cada uma assente antes de pedir a seguinte.
const emCurso = new Set<Promise<unknown>>()
export const transaccoesAssentes = async (): Promise<void> => { while (emCurso.size) await Promise.allSettled([...emCurso]) }

// Um segredo que só este processo conhece (nasce ao arrancar e não sai daqui). Os pedidos que o servidor faz às
// suas próprias rotas levam-no, e não contam para os limites por minuto: ninguém de fora o consegue adivinhar.
export const SEGREDO_INTERNO = randomBytes(24).toString('hex')
export const pedidoInterno = (req: any): boolean => req?.headers?.['x-oh-interno'] === SEGREDO_INTERNO

// ── A migration 0106 já foi aplicada? (v134) ─────────────────
// O servidor pode chegar antes da migration (não devia: a ordem é migration, servidor, aplicação). Enquanto ela
// não estiver lá, o que é novo fica calado e o que já havia continua a trabalhar como antes: ninguém fica sem
// conseguir dar entrada a um carro por causa de uma coluna que ainda não existe. Volta a espreitar de minuto a minuto.
// (v135) Enquanto a primeira pergunta à base está a caminho, quem chegar a seguir espera por essa resposta em vez de
// receber um «ainda não» por omissão: dois pedidos no mesmo instante, logo a seguir a um arranque, têm a mesma resposta.
let m0106 = false, m0106Vista = 0, m0106AVer: Promise<boolean> | null = null
export async function temM0106(): Promise<boolean> {
  if (m0106) return true
  if (m0106AVer) return m0106AVer
  if (Date.now() - m0106Vista < 60_000) return false
  m0106Vista = Date.now()
  m0106AVer = (async () => {
    try {
      const [r] = await sql`select 1 as ok from information_schema.columns
                            where table_schema = 'public' and table_name = 'service_types' and column_name = 'ppi_level'`
      m0106 = !!r
    } catch { /* base em baixo: fica como estava */ }
    return m0106
  })()
  try { return await m0106AVer } finally { m0106AVer = null }
}

// ── A migration 0107 já foi aplicada? (v135) ─────────────────
// A mesma regra da 0106: enquanto não estiver lá, a página do cliente, os pedidos do site e a oficina de exemplo
// ficam calados, e o resto trabalha como antes.
let m0107 = false, m0107Vista = 0, m0107AVer: Promise<boolean> | null = null
export async function temM0107(): Promise<boolean> {
  if (m0107) return true
  if (m0107AVer) return m0107AVer
  if (Date.now() - m0107Vista < 60_000) return false
  m0107Vista = Date.now()
  m0107AVer = (async () => {
    try {
      // precisa também da 0106 (as marcas de inspeção nos tipos de serviço dizem que visitas contam) e da tabela dos exemplos do site
      const [r] = await sql`select (select count(*)::int from information_schema.columns
                                    where table_schema = 'public' and ((table_name = 'vehicles' and column_name = 'share_customer_id')
                                                                    or (table_name = 'service_types' and column_name = 'ppi_level'))) as n,
                                   to_regclass('public.demo_examples') is not null as exemplos`
      m0107 = r?.n === 2 && r?.exemplos === true
    } catch { /* base em baixo: fica como estava */ }
    return m0107
  })()
  try { return await m0107AVer } finally { m0107AVer = null }
}

// ── A migration 0108 já foi aplicada? (v136) ─────────────────
// A mesma regra: enquanto não estiver lá, não há previsão da próxima revisão nem marca «conta como revisão», e o
// resto trabalha como antes. (O relatório das peças nos carros não precisa dela.)
let m0108 = false, m0108Vista = 0, m0108AVer: Promise<boolean> | null = null
export async function temM0108(): Promise<boolean> {
  if (m0108) return true
  if (m0108AVer) return m0108AVer
  if (Date.now() - m0108Vista < 60_000) return false
  m0108Vista = Date.now()
  m0108AVer = (async () => {
    try {
      const [r] = await sql`select count(*)::int as n from information_schema.columns
                            where table_schema = 'public' and ((table_name = 'service_types' and column_name = 'counts_as_service')
                                                            or (table_name = 'tenants' and column_name = 'customer_forecast_on')
                                                            or (table_name = 'vehicles' and column_name = 'next_service_set_at'))`
      m0108 = r?.n === 3
    } catch { /* base em baixo: fica como estava */ }
    return m0108
  })()
  try { return await m0108AVer } finally { m0108AVer = null }
}

// ── A migration 0109 já foi aplicada? (v137) ─────────────────
// A mesma regra: enquanto não estiver lá, não há lista de revisões a chegar nem limite de utilizadores, e o resto
// trabalha como antes.
let m0109 = false, m0109Vista = 0, m0109AVer: Promise<boolean> | null = null
export async function temM0109(): Promise<boolean> {
  if (m0109) return true
  if (m0109AVer) return m0109AVer
  if (Date.now() - m0109Vista < 60_000) return false
  m0109Vista = Date.now()
  m0109AVer = (async () => {
    try {
      const [r] = await sql`select (select count(*)::int from information_schema.columns
                                    where table_schema = 'public' and table_name = 'tenants' and column_name in ('user_limit', 'reminder_days', 'reminder_message')) as n,
                                   to_regclass('public.service_reminders') is not null as registo`
      m0109 = r?.n === 3 && r?.registo === true
    } catch { /* base em baixo: fica como estava */ }
    return m0109
  })()
  try { return await m0109AVer } finally { m0109AVer = null }
}

// ── Quem faz o pedido (v135) ─────────────────────────────────
// Os limites de pedidos por minuto contam por endereço. Atrás do encaminhador da plataforma onde o servidor corre,
// o endereço da ligação é o do encaminhador (o mesmo para toda a gente): o do visitante vem no cabeçalho que a
// plataforma escreve (X-Real-IP). Usa-se esse quando existe e tem cara de endereço; senão, o da ligação.
// CLIENT_IP_HEADER muda o nome do cabeçalho; vazio (CLIENT_IP_HEADER=) desliga e volta a contar pela ligação.
const CABECALHO_IP = (process.env.CLIENT_IP_HEADER ?? 'x-real-ip').trim().toLowerCase()
export function quemPede(req: any): string {
  if (CABECALHO_IP) {
    const bruto = req?.headers?.[CABECALHO_IP]
    const v = String(Array.isArray(bruto) ? bruto[0] : (bruto ?? '')).split(',')[0].trim()
    if (v && v.length <= 45 && /^[0-9a-fA-F:.]+$/.test(v) && /[.:]/.test(v)) return v
  }
  return String(req?.ip || '')
}

// ── O endereço da aplicação (v135) ───────────────────────────
// Para os links e os QR que o servidor escreve (a página do cliente). É a origem de onde veio o pedido, se for uma
// das origens que o servidor aceita; senão a primeira dessas. Não precisa de variável nova (APP_URL é opcional).
export const origensDaApp = (): string[] => (process.env.CORS_ORIGINS || 'http://localhost:5173').split(',').map(x => x.trim().replace(/\/+$/, '')).filter(Boolean)
export function enderecoDaApp(req?: any): string {
  const fixo = String(process.env.APP_URL || '').trim().replace(/\/+$/, '')      // opcional: se existir, manda
  if (/^https?:\/\//.test(fixo)) return fixo
  const lista = origensDaApp()
  const o = String(req?.headers?.origin || '').trim().replace(/\/+$/, '')
  return o && lista.includes(o) ? o : (lista[0] || '')
}

// ── O fuso horário de cada oficina (v134) ────────────────────
// As horas que o servidor ESCREVE (PDF da entrada, do orçamento, da inspeção) saem no fuso da oficina e não no da
// máquina onde o servidor corre. Lido no máximo de 5 em 5 minutos por oficina.
export const FUSO_PADRAO = 'Africa/Maputo'
export const fusoValido = (tz: unknown): tz is string => {
  if (typeof tz !== 'string' || !/^[A-Za-z_]+(\/[A-Za-z0-9_+-]+){0,2}$/.test(tz)) return false
  try { new Intl.DateTimeFormat('pt-PT', { timeZone: tz }); return true } catch { return false }
}
const fusos = new Map<string, { tz: string; at: number }>()
export async function fusoDe(tenantId: string): Promise<string> {
  const c = fusos.get(tenantId)
  if (c && Date.now() - c.at < 300_000) return c.tz
  let tz = FUSO_PADRAO
  if (await temM0106()) {
    try { const [t] = await sql`select timezone from tenants where id = ${tenantId}`; if (fusoValido(t?.timezone)) tz = t.timezone } catch { /* fica o padrão */ }
  }
  fusos.set(tenantId, { tz, at: Date.now() })
  return tz
}
export const esquecerFuso = (tenantId: string) => { fusos.delete(tenantId) }
// Data e hora escritas, no fuso dado: «29/12/2026, 20:15» e «29/12/2026».
export const dataHora = (d: any, tz: string) => new Date(d).toLocaleString('pt-PT', { timeZone: tz, day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' })
export const dataSo = (d: any, tz: string) => new Date(d).toLocaleDateString('pt-PT', { timeZone: tz, day: '2-digit', month: '2-digit', year: 'numeric' })

// ── Payload do JWT ───────────────────────────────────────────
// ── Estado da sessão de cada pessoa (activa? permissões mudaram?) ──
// Lido da base no máximo de 30 em 30 segundos por pessoa. Permite que
// desactivar alguém, mudar-lhe o papel ou a senha tenha efeito logo,
// em vez de esperar que o acesso de 8 horas expire.
const sessCache = new Map<string, { active: boolean; epoch: number; at: number }>()
export async function sessionState(userId: string): Promise<{ active: boolean; epoch: number } | null> {
  const c = sessCache.get(userId)
  if (c && Date.now() - c.at < 30_000) return c
  try {
    const [u] = await sql`select u.active and t.active as active, u.session_epoch from users u join tenants t on t.id = u.tenant_id where u.id = ${userId}`
    const v = { active: !!u?.active, epoch: Number(u?.session_epoch || 0), at: Date.now() }
    sessCache.set(userId, v)
    return v
  } catch { return null }   // base em baixo: não bloquear por causa desta verificação
}
export const forgetSession = (userId: string) => { sessCache.delete(userId) }

export interface Jwt {
  sub: string           // user id
  tid: string           // tenant id
  perms: string[]       // permissões acumuladas de todos os roles
  name: string
}

// ── Verifica permissão (suporta wildcard: 'reception:*' ou '*')
export function can(perms: string[], needed: string): boolean {
  if (perms.includes('*')) return true
  if (perms.includes(needed)) return true
  const [domain] = needed.split(':')
  return perms.includes(`${domain}:*`)
}

// ── Login: valida credenciais e devolve payload + branding ──
export async function authenticate(email: string, password: string) {
  const [user] = await sql`
    select u.id, u.tenant_id, u.full_name, u.password_hash, u.active, u.platform_admin,
           u.session_epoch, u.must_change_password,
           t.name as tenant_name, t.slug, t.logo_url,
           t.brand_primary_color, t.brand_secondary_color, t.settings,
           t.active as tenant_active
    from users u join tenants t on t.id = u.tenant_id
    where lower(u.email) = ${email.toLowerCase()}
    limit 1`
  if (!user || !user.active || !user.tenant_active) return null
  const ok = await bcrypt.compare(password, user.password_hash)
  if (!ok) return null

  // Permissões acumuladas de todos os roles (roles cumulativos)
  const roles = await sql`
    select r.code, r.permissions from user_roles ur
    join roles r on r.id = ur.role_id
    where ur.user_id = ${user.id}`
  const perms = [...new Set(roles.flatMap((r: any) => r.permissions))]

  // Módulos activos do tenant
  const mods = await sql`
    select module_code from tenant_modules
    where tenant_id = ${user.tenant_id} and active`

  await sql`update users set last_login_at = now() where id = ${user.id}`

  return {
    user: { id: user.id, name: user.full_name, email, platformAdmin: !!user.platform_admin },
    epoch: Number(user.session_epoch || 0), mustChangePassword: !!user.must_change_password,
    tenant: {
      id: user.tenant_id, slug: user.slug, name: user.tenant_name,
      logoUrl: user.logo_url,
      brandPrimary: user.brand_primary_color,
      brandSecondary: user.brand_secondary_color,
      settings: user.settings,
      modules: mods.map((m: any) => m.module_code),
    },
    perms,
    roles: roles.map((r: any) => r.code),
  }
}

// ── Audit log (imutável) ─────────────────────────────────────
export async function audit(
  tx: postgres.TransactionSql | typeof sql,
  tenantId: string, userId: string | null,
  action: string, entityType: string, entityId: string | null,
  metadata: Record<string, unknown> = {}
) {
  await tx`
    insert into audit_log (tenant_id, user_id, action, entity_type, entity_id, metadata)
    values (${tenantId}, ${userId}, ${action}, ${entityType}, ${entityId},
            ${JSON.stringify(metadata)})`
}

export { bcrypt }
