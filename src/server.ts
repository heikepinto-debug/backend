// ============================================================
// OFICINAHUB API — servidor
// ============================================================
import { probeTenantIsolation, tenantIsolation, sessionState } from './lib/core.js'
import { settingsRoutes } from './modules/settings.js'
import { bulkRoutes } from './modules/bulk.js'
import { scanRoutes } from './modules/scan.js'
import { diagRoutes } from './modules/diag.js'
import { quoteRoutes } from './modules/quote.js'
import 'dotenv/config'
import Fastify from 'fastify'
import cors from '@fastify/cors'
import jwt from '@fastify/jwt'
import rateLimit from '@fastify/rate-limit'
import { authRoutes } from './modules/auth.js'
import { receptionRoutes } from './modules/reception.js'
import { taskRoutes } from './modules/tasks.js'
import { osRoutes } from './modules/os.js'
import { serviceTypeRoutes } from './modules/service-types.js'
import { ppiRoutes } from './modules/ppi.js'
import { updateRoutes } from './modules/updates.js'
import { ppiModelRoutes } from './modules/ppi-model.js'
import { supplierRoutes } from './modules/suppliers.js'
import { qcRoutes } from './modules/qc.js'
import { adminRoutes } from './modules/admin.js'
import { ledgerRoutes } from './modules/ledger.js'
import { todayRoutes } from './modules/today.js'
import { statementRoutes } from './modules/statements.js'
import { payrollRoutes } from './modules/payroll.js'
import { stockRoutes } from './modules/stock.js'
import { shopAdminRoutes, shopApiRoutes } from './modules/shop.js'
import { shopOrderRoutes } from './modules/shop-orders.js'
import { handoverRoutes } from './modules/handover.js'
import { garageRoutes } from './modules/garage.js'
import { reminderRoutes } from './modules/reminders.js'
import { siteRoutes } from './modules/site.js'
import { demoRoutes } from './modules/demo.js'
import { sql, quemPede, pedidoInterno } from './lib/core.js'
import { PACOTE } from './lib/pacote.js'

const app = Fastify({ logger: { level: process.env.NODE_ENV === 'production' ? 'warn' : 'info' } })

// Handler global de erros: devolve a mensagem real (não o stack) e regista
// o erro na tabela error_logs, para diagnóstico remoto de outras oficinas.
app.setErrorHandler(async (error, req, reply) => {
  app.log.error(error)
  const status = (error as any).statusCode && (error as any).statusCode >= 400 ? (error as any).statusCode : 500

  // Regista só erros de servidor (500+); os 4xx são do cliente e não interessam.
  if (status >= 500) {
    try {
      const u: any = (req as any).user || {}
      // rota sem query string (evita vazar dados sensíveis nos parâmetros)
      const route = (req.url || '').split('?')[0]
      // Versão do cliente: sem isto não se sabe que código gerou o erro,
      // e um telemóvel preso numa versão antiga passa despercebido.
      const appVer = String((req.headers as any)['x-app-version'] || '').slice(0, 40) || null
      await sql`
        insert into error_logs (tenant_id, user_id, method, route, status_code, message, error_code, app_version)
        values (${u.tid || null}, ${u.sub || null}, ${req.method || null}, ${route || null},
                ${status}, ${(error.message || '').slice(0, 500)}, ${(error as any).code || null}, ${appVer})`
    } catch { /* nunca deixar o logging rebentar a resposta */ }
  }

  reply.code(status).send({ error: error.message || 'Erro interno', code: (error as any).code })
})

await app.register(cors, {
  origin: (process.env.CORS_ORIGINS || 'http://localhost:5173').split(','),
  credentials: true,
})
await app.register(jwt, { secret: process.env.JWT_SECRET! })
await app.register(rateLimit, { max: 300, timeWindow: '1 minute', keyGenerator: quemPede, allowList: (req: any) => pedidoInterno(req) })      // (v135) conta por visitante, não pelo encaminhador; os pedidos do próprio servidor não contam

app.decorate('auth', async (req: any, reply: any) => {
  try { await req.jwtVerify() } catch { reply.code(401).send({ error: 'Não autenticado' }) }
})

// Sessão ainda válida? (pessoa desactivada, papel ou senha mudados pelo dono)
// Responde 401 → a app renova o acesso sozinha e apanha as permissões novas,
// ou volta ao login se a pessoa já não puder entrar.
app.addHook('onRequest', async (req: any, reply: any) => {
  const h = req.headers.authorization
  if (!h || !h.startsWith('Bearer ') || (req.url || '').startsWith('/auth/')) return
  let p: any = null
  try { p = app.jwt.decode(h.slice(7)) } catch { return }
  if (!p?.sub) return
  const st = await sessionState(p.sub)
  if (!st) return
  if (!st.active || Number(p.ep || 0) !== st.epoch) return reply.code(401).send({ error: 'Sessão desactualizada' })
})

await app.register(authRoutes)
await app.register(receptionRoutes, { prefix: '/api/v1' })
await app.register(taskRoutes, { prefix: '/api/v1' })
await app.register(osRoutes, { prefix: '/api/v1' })
await app.register(serviceTypeRoutes, { prefix: '/api/v1' })
await app.register(ppiRoutes, { prefix: '/api/v1' })
await app.register(updateRoutes, { prefix: '/api/v1' })
await app.register(ppiModelRoutes, { prefix: '/api/v1' })
await app.register(supplierRoutes, { prefix: '/api/v1' })
await app.register(qcRoutes, { prefix: '/api/v1' })
await app.register(adminRoutes, { prefix: '/api/v1' })
await app.register(ledgerRoutes, { prefix: '/api/v1' })
await app.register(todayRoutes, { prefix: '/api/v1' })
await app.register(statementRoutes, { prefix: '/api/v1' })
await app.register(payrollRoutes, { prefix: '/api/v1' })
await app.register(stockRoutes, { prefix: '/api/v1' })
await app.register(shopAdminRoutes, { prefix: '/api/v1' })
await app.register(shopOrderRoutes, { prefix: '/api/v1' })       // as encomendas da loja, do lado da oficina
await app.register(handoverRoutes, { prefix: '/api/v1' })       // o carro num fornecedor: como foi deixado e como voltou
await app.register(garageRoutes, { prefix: '/api/v1' })         // a página do cliente de cada carro (v135)
await app.register(reminderRoutes, { prefix: '/api/v1' })       // revisões a chegar: lembrar o cliente (v137)
await app.register(siteRoutes, { prefix: '/api/v1' })           // os pedidos de demonstração que chegam pelo site (v135)
await app.register(demoRoutes, { prefix: '/api/v1' })           // a oficina de exemplo e os exemplos do site (v135)
await app.register(shopApiRoutes, { prefix: '/api/v1/shop' })      // o servidor da loja online, com a chave da oficina
await app.register(settingsRoutes, { prefix: '/api/v1' })
await app.register(bulkRoutes, { prefix: '/api/v1' })
await app.register(scanRoutes, { prefix: '/api/v1' })
await app.register(diagRoutes, { prefix: '/api/v1' })
await app.register(quoteRoutes, { prefix: '/api/v1' })

await probeTenantIsolation()
app.get('/health', async () => ({ ok: true, product: 'OficinaHub', version: '1.0.0', pacote: PACOTE, tenantIsolation: tenantIsolation() }))

const port = Number(process.env.PORT) || 3000
await app.listen({ port, host: '0.0.0.0' })
console.log(`\n⚙  OficinaHub API — porta ${port}\n`)
