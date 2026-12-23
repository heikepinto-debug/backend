// ============================================================
// Loja online (v128) — a chave da loja e a API que o site da loja lê
//
// Pedido do dono (7 e 11 Dez 2026): o stock da loja online é o mesmo da
// oficina; os artigos, os preços, as quantidades e as fotografias vivem no
// OficinaHub e o site da loja lê-os daqui. A loja vende por encomenda só os
// artigos que o dono marcar.
//
// Contrato com quem faz o site: oficinahub/api-de-stock-para-a-loja.md, nos
// documentos do projecto. O v128 trouxe os ARTIGOS; o v133 traz as ENCOMENDAS
// (pedido do dono de 21 Dez 2026: a loja — o Peça Certa — regista a encomenda
// aqui e o cliente paga no momento da entrega, ao balcão ou ao motorista).
//
// QUEM ENTRA
//   /api/v1/shop-admin/*   o dono (shop:manage): ver o estado e criar a chave
//   /api/v1/shop/*         o SERVIDOR da loja, com a chave da oficina
//                          (Authorization: Bearer ohs_…), nunca uma pessoa
//
// O QUE NUNCA SAI PELA API DA LOJA: o custo, a localização na oficina, as
// notas internas, e qualquer artigo que o dono não tenha posto «na loja».
// A chave não se guarda (só o resumo) e mostra-se uma única vez, ao criá-la.
//
// AS ENCOMENDAS (v133)
//   POST /orders                        regista e tira do stock, tudo ou nada; a referência da loja impede
//                                       que a mesma encomenda entre duas vezes
//   GET  /orders/{referência}           o estado e o pagamento
//   GET  /orders?since=                 as que mudaram desde então (sem since: as que estão em aberto)
//   POST /orders/{referência}/collected o motorista recolheu-a na oficina       (ready → shipped)
//   POST /orders/{referência}/delivered chegou ao cliente, com o que ele pagou  (shipped → delivered)
//   POST /orders/{referência}/return    a entrega falhou; a peça vem de volta   (shipped → returning)
//   POST /orders/{referência}/payment   foi paga antes da entrega
//   POST /orders/{referência}/cancel    cancela e repõe o stock                 (to_ship ou ready)
// Repetir um passo já dado responde 200 com o estado actual; um passo fora de ordem, 409 invalid_state.
// Os dados do cliente (nome, telefone, morada) nunca vão para o registo de quem mexeu nem para o dos erros.
// ============================================================
import { FastifyInstance } from 'fastify'
import { sql, withTenant, audit, can } from '../lib/core.js'
import { n2, n3, normSku, quantoHa, padroes } from '../lib/stock.js'
import { ABERTAS, NA_OFICINA, METODOS, MOTIVOS, REF_OK, eDeTeste, valorDasLinhas, folgaDoValor, resumoDasLinhas, encomendaParaLoja, dentroDoPrazo, seHouverEncomendas } from '../lib/encomendas.js'
import { pagarEncomenda, cancelarEncomenda, disponivelDaEncomenda } from './shop-orders.js'
import { fotosDosArtigos, FotoDeArtigo, novaChave, resumoDaChave, pareceChave } from '../lib/loja.js'
import { PACOTE } from '../lib/pacote.js'

function guard(perm: string) {
  return async (req: any, reply: any) => {
    try { await req.jwtVerify() } catch { return reply.code(401).send({ error: 'Não autenticado' }) }
    if (!can(req.user.perms, perm)) return reply.code(403).send({ error: 'Sem permissão', needed: perm })
  }
}

// Pedidos por minuto que cada chave pode fazer (o contrato diz 60).
export const LIMITE_DA_LOJA = Math.max(1, Number(process.env.SHOP_RATE_PER_MINUTE) || 60)
const POR_PAGINA = 100

// ── O dono: estado da loja e a chave ────────────────────────
export async function shopAdminRoutes(app: FastifyInstance) {

  app.get('/shop-admin', { preHandler: [guard('shop:manage')] }, async (req: any) => {
    const tid = req.user.tid
    return withTenant(tid, async (tx) => {
      const [k] = await tx`select hint, created_at, last_used_at from shop_api_keys where tenant_id = ${tid} and revoked_at is null`
      const [c] = await tx`
        select count(*) filter (where i.shop)::int as na_loja,
               count(*) filter (where i.shop and i.active and i.sale_price > 0)::int as a_venda,
               count(*) filter (where i.shop and i.active and (i.sale_price is null or i.sale_price <= 0))::int as sem_preco,
               count(*) filter (where i.shop and not i.active)::int as desactivados,
               count(*) filter (where i.shop and i.active and i.sale_price > 0 and i.shop_backorder)::int as por_encomenda,
               count(*) filter (where i.shop and i.active and i.sale_price > 0 and not i.shop_backorder and coalesce(m.q, 0) <= 0)::int as esgotados,
               count(*) filter (where i.shop and i.active and not exists
                 (select 1 from stock_item_photos p where p.tenant_id = ${tid} and p.item_id = i.id))::int as sem_foto
        from stock_items i
        left join lateral (select sum(qty) as q from stock_moves where tenant_id = ${tid} and item_id = i.id) m on true
        where i.tenant_id = ${tid}`
      // (v133) as encomendas: quantas estão em aberto e quantas são de teste (null: a base ainda não as tem)
      const [e] = await seHouverEncomendas(tx, (sp) => sp`
        select count(*) filter (where not is_test and status = any(${ABERTAS}))::int as abertas, count(*) filter (where not is_test)::int as todas,
               count(*) filter (where is_test)::int as testes
        from shop_orders where tenant_id = ${tid}`, [null] as any[])
      return {
        orders: e ? { open: e.abertas, total: e.todas, tests: e.testes } : null,
        key: k ? { hint: k.hint, createdAt: k.created_at, lastUsedAt: k.last_used_at } : null,
        counts: { shop: c?.na_loja || 0, forSale: c?.a_venda || 0, noPrice: c?.sem_preco || 0, inactive: c?.desactivados || 0,
                  backorder: c?.por_encomenda || 0, soldOut: c?.esgotados || 0, noPhoto: c?.sem_foto || 0 },
        path: '/api/v1/shop', limitPerMinute: LIMITE_DA_LOJA,
      }
    })
  })

  // Criar a chave. Se já havia uma, deixa de funcionar NESTE momento: só há uma chave activa por oficina.
  // É a única resposta em que a chave aparece; não fica guardada em lado nenhum (nem no registo de quem mexeu).
  app.post('/shop-admin/key', { preHandler: [guard('shop:manage')] }, async (req: any, reply) => {
    const tid = req.user.tid, chave = novaChave(), hint = chave.slice(-4)
    const r = await withTenant(tid, async (tx) => {
      const velhas = await tx`update shop_api_keys set revoked_at = now() where tenant_id = ${tid} and revoked_at is null returning id`
      const [n] = await tx`insert into shop_api_keys (tenant_id, key_hash, hint, created_by)
                           values (${tid}, ${resumoDaChave(chave)}, ${hint}, ${req.user.sub}) returning created_at`
      await audit(tx, tid, req.user.sub, 'shop.key_create', 'tenant', tid, { substituiu: velhas.length > 0 })
      return { createdAt: n.created_at, replaced: velhas.length > 0 }
    })
    reply.header('Cache-Control', 'no-store')
    return reply.code(201).send({ ok: true, key: chave, hint, ...r })
  })

  // Anular a chave: a loja deixa de conseguir ler seja o que for até haver uma chave nova.
  app.delete('/shop-admin/key', { preHandler: [guard('shop:manage')] }, async (req: any, reply) => {
    const tid = req.user.tid
    return withTenant(tid, async (tx) => {
      const velhas = await tx`update shop_api_keys set revoked_at = now() where tenant_id = ${tid} and revoked_at is null returning id`
      if (velhas.length) await audit(tx, tid, req.user.sub, 'shop.key_revoke', 'tenant', tid, {})
      return reply.send({ ok: true, revoked: velhas.length > 0 })
    })
  })
}

// ── O servidor da loja ──────────────────────────────────────
// Erros sempre no formato do contrato: { error: 'codigo', message: 'texto em português' }.
const janelas = new Map<string, { t0: number; n: number }>()      // pedidos de cada chave no minuto que corre
const usada = new Map<string, number>()                            // última vez que se anotou o uso de cada chave
function esperar(keyId: string): number {
  const agora = Date.now(), j = janelas.get(keyId)
  if (!j || agora - j.t0 >= 60_000) { janelas.set(keyId, { t0: agora, n: 1 }); return 0 }
  if (j.n >= LIMITE_DA_LOJA) return Math.max(1, Math.ceil((j.t0 + 60_000 - agora) / 1000))
  j.n++
  return 0
}

// Um artigo como a loja o recebe. Só o que é para o público.
function paraLoja(r: any, iva: number, fotos: FotoDeArtigo[]) {
  const aVenda = !!r.shop && !!r.active && Number(r.sale_price) > 0
  return {
    sku: r.sku, name: r.name, brand: r.brand ?? null, category: r.category ?? null, description: r.description ?? null, unit: r.unit,
    price: r.sale_price != null ? n2(r.sale_price) : null, vatRate: iva,
    available: Math.max(0, n3(r.qty)),
    backorder: aVenda && !!r.shop_backorder,
    leadDays: aVenda && r.shop_backorder ? (r.shop_lead_days ?? null) : null,
    active: aVenda,
    images: fotos.map(f => ({ url: f.url, thumbUrl: f.thumbUrl, width: f.width, height: f.height })),
    updatedAt: new Date(r.changed_at).toISOString(),
  }
}

export async function shopApiRoutes(app: FastifyInstance) {
  const erro = (reply: any, code: number, error: string, message: string, extra: Record<string, unknown> = {}) =>
    reply.code(code).send({ error, message, ...extra })

  app.setNotFoundHandler((_req: any, reply: any) => erro(reply, 404, 'not_found', 'Esse endereço não existe na API da loja.'))
  app.setErrorHandler(async (error: any, req: any, reply: any) => {
    const status = error?.statusCode && error.statusCode >= 400 ? error.statusCode : 500
    if (status === 429) return erro(reply, 429, 'rate_limited', 'Pedidos a mais. Espera um pouco e tenta outra vez.')
    // o servidor novo numa base onde a migration das encomendas ainda não correu: diz-se isso, em vez de um erro sem explicação
    if ((error?.code === '42P01' || error?.code === '42703') && /^\/api\/v1\/shop\/orders/.test(String(req.url || '')))
      return erro(reply, 503, 'not_ready', 'As encomendas ainda não estão disponíveis neste servidor: falta actualizar a base de dados do OficinaHub. Os artigos já se podem ler.')
    if (status >= 500) {
      app.log.error(error)
      try {
        await sql`insert into error_logs (tenant_id, user_id, method, route, status_code, message, error_code, app_version)
                  values (${req.loja?.tid || null}, ${null}, ${req.method || null}, ${(req.url || '').split('?')[0] || null},
                          ${status}, ${String(error?.message || '').slice(0, 500)}, ${error?.code || null}, ${'loja'})`
      } catch { /* o registo do erro nunca pode estragar a resposta */ }
      return erro(reply, 500, 'server_error', 'Erro do servidor. Tenta outra vez daqui a pouco.')
    }
    return erro(reply, status, 'bad_request', 'Pedido inválido.')
  })

  // A chave da oficina vai em todos os pedidos. Diz de que oficina é a loja — e só dessa.
  const loja = async (req: any, reply: any) => {
    const h = String(req.headers.authorization || '')
    const k = h.startsWith('Bearer ') ? h.slice(7).trim() : ''
    if (!pareceChave(k)) return erro(reply, 401, 'unauthorized', 'Chave da loja em falta ou errada.')
    const [r] = await sql`
      select k.id, k.tenant_id from shop_api_keys k join tenants t on t.id = k.tenant_id
      where k.key_hash = ${resumoDaChave(k)} and k.revoked_at is null and t.active`
    if (!r) return erro(reply, 401, 'unauthorized', 'Chave da loja em falta ou errada.')
    const espera = esperar(r.id)
    if (espera) {
      reply.header('Retry-After', String(espera))
      return erro(reply, 429, 'rate_limited', `Pedidos a mais: são ${LIMITE_DA_LOJA} por minuto. Tenta outra vez daqui a ${espera} s.`)
    }
    req.loja = { tid: r.tenant_id as string, keyId: r.id as string }
    if (Date.now() - (usada.get(r.id) || 0) > 60_000) {              // anota o uso, no máximo de minuto a minuto
      usada.set(r.id, Date.now())
      sql`update shop_api_keys set last_used_at = now() where id = ${r.id}`.catch(() => {})
    }
  }

  // Está tudo ligado? Serve para a loja experimentar a chave.
  const estado = async (req: any) => {
    const tid = req.loja.tid
    return withTenant(tid, async (tx) => {
      const [t] = await tx`select name, vat_rate from tenants where id = ${tid}`
      const [c] = await tx`select count(*)::int as n from stock_items where tenant_id = ${tid} and shop and active and sale_price > 0`
      return { ok: true, workshop: t?.name || null, vatRate: Number(t?.vat_rate || 0), items: c?.n || 0, currency: 'MZN', pacote: PACOTE }
    })
  }
  app.get('/', { preHandler: [loja] }, estado)
  app.get('/status', { preHandler: [loja] }, estado)

  // Os artigos que o dono pôs «na loja online».
  //   sem `since`  os que estão à venda agora (a loja refaz o catálogo a partir daqui)
  //   com `since`  só os que mudaram desde então — preço, quantidade, fotografias, dados — incluindo os que
  //                DEIXARAM de se vender (vêm com active:false, para a loja os esconder)
  // `serverTime` vem com uns segundos de margem: a loja usa-o tal e qual como `since` do pedido seguinte.
  app.get('/items', { preHandler: [loja] }, async (req: any, reply: any) => {
    const tid = req.loja.tid, qs = req.query || {}
    let desde: Date | null = null
    if (qs.since != null && String(qs.since) !== '') {
      desde = new Date(String(qs.since))
      if (Number.isNaN(desde.getTime())) return erro(reply, 400, 'bad_request', 'O parâmetro since tem de ser uma data ISO, por exemplo 2026-12-11T10:00:00Z.')
    }
    const pagina = qs.page == null || String(qs.page) === '' ? 1 : Number(qs.page)
    if (!Number.isInteger(pagina) || pagina < 1 || pagina > 100000) return erro(reply, 400, 'bad_request', 'O parâmetro page é um número inteiro, a começar em 1.')
    // (v133) brand: só os dessa marca. q: cada palavra tem de aparecer na referência, no nome, na marca, na categoria
    // ou na descrição (sem olhar a acentos nem a maiúsculas), para se encontrar uma referência escrita na descrição.
    const marca = String(qs.brand ?? '').trim().slice(0, 80)
    const pat = padroes(String(qs.q ?? '').slice(0, 120))
    return withTenant(tid, async (tx) => {
      const [t] = await tx`select vat_rate, now() - interval '10 seconds' as agora from tenants where id = ${tid}`
      const rows = await tx`
        select i.id, i.sku, i.name, i.brand, i.category, i.description, i.unit, i.sale_price, i.active, i.shop, i.shop_backorder, i.shop_lead_days,
               coalesce(m.q, 0) as qty, greatest(i.updated_at, coalesce(m.ultimo, i.updated_at)) as changed_at
        from stock_items i
        left join lateral (select sum(qty) as q, max(created_at) as ultimo from stock_moves where tenant_id = ${tid} and item_id = i.id) m on true
        where i.tenant_id = ${tid}
          and ${desde
            ? tx`(i.shop or i.shop_off_at >= ${desde}) and greatest(i.updated_at, coalesce(m.ultimo, i.updated_at)) >= ${desde}`
            : tx`i.shop and i.active and i.sale_price > 0`}
          ${marca ? tx`and unaccent(lower(coalesce(i.brand, ''))) = unaccent(lower(${marca}))` : tx``}
          ${pat.length ? tx`and unaccent(i.sku || ' ' || i.sku_norm || ' ' || i.name || ' ' || coalesce(i.brand, '') || ' ' || coalesce(i.category, '') || ' ' || coalesce(i.description, ''))
                               ilike all(select unaccent(p) from unnest(${pat}::text[]) p)` : tx``}
        order by i.sku_norm
        limit ${POR_PAGINA + 1} offset ${(pagina - 1) * POR_PAGINA}`
      const estes = rows.slice(0, POR_PAGINA)
      const fotos = await fotosDosArtigos(tx, tid, estes.map((r: any) => r.id))
      const iva = Number(t?.vat_rate || 0)
      return { items: estes.map((r: any) => paraLoja(r, iva, fotos.get(r.id) || [])), nextPage: rows.length > POR_PAGINA ? pagina + 1 : null,
               serverTime: new Date(t.agora).toISOString() }
    })
  })

  // Um artigo, com a quantidade do momento. A referência compara-se como sempre (só letras e números), por isso
  // «FB928%2F20», «FB928/20» e «FB92820» chegam ao mesmo artigo. Um artigo que não está na loja não existe para a loja.
  app.get('/items/*', { preHandler: [loja] }, async (req: any, reply: any) => {
    const tid = req.loja.tid
    let pedido = String(req.params['*'] || '')
    try { pedido = decodeURIComponent(pedido) } catch { /* fica como veio */ }
    const ref = normSku(pedido)
    if (!ref) return erro(reply, 404, 'not_found', 'Artigo não encontrado.')
    return withTenant(tid, async (tx) => {
      const [r] = await tx`
        select i.id, i.sku, i.name, i.brand, i.category, i.description, i.unit, i.sale_price, i.active, i.shop, i.shop_backorder, i.shop_lead_days,
               coalesce(m.q, 0) as qty, greatest(i.updated_at, coalesce(m.ultimo, i.updated_at)) as changed_at
        from stock_items i
        left join lateral (select sum(qty) as q, max(created_at) as ultimo from stock_moves where tenant_id = ${tid} and item_id = i.id) m on true
        where i.tenant_id = ${tid} and i.sku_norm = ${ref} and i.shop`
      if (!r) return erro(reply, 404, 'not_found', 'Artigo não encontrado.')
      const [t] = await tx`select vat_rate from tenants where id = ${tid}`
      const fotos = await fotosDosArtigos(tx, tid, [r.id])
      return paraLoja(r, Number(t?.vat_rate || 0), fotos.get(r.id) || [])
    })
  })

  // ══ ENCOMENDAS (v133) ══════════════════════════════════════
  const mau = (reply: any, message: string) => erro(reply, 400, 'bad_request', message)
  const texto = (v: any, max: number): string | null => { const t = typeof v === 'string' ? v.trim() : ''; return t ? t.slice(0, max) : null }
  const eData = (v: any) => typeof v === 'string' && v.length <= 40 && !Number.isNaN(new Date(v).getTime())
  const eValor = (v: any) => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 99_999_999_999 && n2(v) === v
  const eMetodo = (v: any): v is string => typeof v === 'string' && (METODOS as readonly string[]).includes(v)
  const feito = (o: any, extra: Record<string, unknown> = {}) => ({ order: encomendaParaLoja(o), ...extra })
  const foraDeOrdem = (reply: any, o: any, message: string) => erro(reply, 409, 'invalid_state', message, { status: o.status })
  const naoHa = (reply: any) => erro(reply, 404, 'not_found', 'Encomenda não encontrada.')

  // Registar uma encomenda. Tudo ou nada: ou há stock para todas as linhas e a encomenda fica registada com o stock
  // já descontado, ou não fica nada. A referência da loja é a chave: o mesmo pedido repetido devolve a mesma encomenda
  // e não desconta duas vezes.
  app.post('/orders', { preHandler: [loja] }, async (req: any, reply: any) => {
    const tid = req.loja.tid, b = req.body
    if (!b || typeof b !== 'object' || Array.isArray(b)) return mau(reply, 'O pedido tem de ser um objecto JSON com reference, customer, lines, payment e delivery.')
    const ref = typeof b.reference === 'string' ? b.reference : ''
    if (!REF_OK.test(ref)) return mau(reply, 'reference: de 1 a 32 caracteres, só letras maiúsculas (A-Z), algarismos e hífen.')
    const nome = texto(b.customer?.name, 120), tel = texto(b.customer?.phone, 30), mail = texto(b.customer?.email, 160)
    if (!nome) return mau(reply, 'customer.name: falta o nome do cliente.')
    if (!tel || tel.replace(/\D/g, '').length < 6) return mau(reply, 'customer.phone: falta o telefone do cliente. É por ele que se avisa que a encomenda está pronta.')
    if (!Array.isArray(b.lines) || b.lines.length < 1 || b.lines.length > 100) return mau(reply, 'lines: de 1 a 100 linhas.')
    const linhas: { sku: string; norm: string; qty: number; unitPrice: number }[] = []
    for (const [k, l] of b.lines.entries()) {
      const sku = texto(l?.sku, 60), norm = normSku(sku)
      if (!sku || !norm) return mau(reply, `lines[${k}].sku: falta a referência do artigo.`)
      if (typeof l.qty !== 'number' || !Number.isFinite(l.qty) || l.qty <= 0 || l.qty > 9_999_999 || n3(l.qty) !== l.qty)
        return mau(reply, `lines[${k}].qty: um número maior do que zero, com três casas decimais no máximo.`)
      if (!eValor(l.unitPrice)) return mau(reply, `lines[${k}].unitPrice: o preço unitário sem IVA, com duas casas decimais no máximo.`)
      if (linhas.some(x => x.norm === norm)) return mau(reply, `lines[${k}].sku: o artigo ${sku} aparece em mais de uma linha. Junta as quantidades numa só.`)
      linhas.push({ sku, norm, qty: l.qty, unitPrice: l.unitPrice })
    }
    const pay = b.payment
    if (!pay || typeof pay !== 'object') return mau(reply, 'payment: falta o pagamento (status e amount).')
    if (pay.status === 'pending')
      return erro(reply, 400, 'unsupported_payment', 'payment.status «pending» não existe nesta versão. Cria a encomenda como on_delivery; se o cliente pagar antes da entrega, usa POST /orders/{reference}/payment, e se não avançar, cancela-a.')
    if (pay.status !== 'on_delivery' && pay.status !== 'paid') return mau(reply, 'payment.status: on_delivery (paga na entrega) ou paid (já está paga).')
    if (!eValor(pay.amount)) return mau(reply, 'payment.amount: o valor das peças com IVA, com duas casas decimais no máximo. Não inclui a entrega.')
    const paga = pay.status === 'paid'
    if (paga && !eMetodo(pay.method)) return mau(reply, 'payment.method: numa encomenda já paga, mpesa, emola, card, transfer ou cash.')
    if (paga && pay.paidAt != null && !eData(pay.paidAt)) return mau(reply, 'payment.paidAt: uma data ISO, por exemplo 2026-12-22T14:05:00Z.')
    const ent = b.delivery
    if (!ent || typeof ent !== 'object' || (ent.type !== 'pickup' && ent.type !== 'shipping')) return mau(reply, 'delivery.type: pickup (levanta na oficina) ou shipping (o motorista entrega).')
    const envio = ent.type === 'shipping', morada = envio ? texto(ent.address, 300) : null
    if (envio && !morada) return mau(reply, 'delivery.address: numa entrega, falta a morada.')
    const taxaEntrega = ent.fee == null ? 0 : ent.fee
    if (!eValor(taxaEntrega) || taxaEntrega > 99_999_999) return mau(reply, 'delivery.fee: o que a loja cobra pela entrega, com IVA; 0 quando não há.')
    const resumo = resumoDasLinhas(linhas)

    // a mesma referência outra vez: a mesma encomenda (se as linhas forem as mesmas), sem mexer em nada
    const repetida = async (tx: any, ja: any) => {
      if (ja.lines_hash !== resumo)
        return erro(reply, 409, 'reference_in_use', 'Essa referência já foi usada numa encomenda com outras linhas. Cada encomenda tem a sua referência.', { status: ja.status })
      return reply.code(200).send(feito(ja, { items: await disponivelDaEncomenda(tx, tid, ja.id), repeated: true }))
    }
    try {
      return await withTenant(tid, async (tx) => {
        // um pedido de cada vez por referência: se o mesmo pedido chegar duas vezes ao mesmo tempo (a loja repetiu-o
        // antes de o primeiro acabar), o segundo espera aqui e encontra a encomenda já registada
        await tx`select pg_advisory_xact_lock(hashtextextended(${tid + '|encomenda|' + ref}, 0))`
        const [ja] = await tx`select * from shop_orders where tenant_id = ${tid} and reference = ${ref}`
        if (ja) return repetida(tx, ja)
        const [t] = await tx`select vat_rate from tenants where id = ${tid}`
        const taxa = Number(t?.vat_rate || 0)
        // os artigos ficam trancados até ao fim: dois pedidos ao mesmo tempo não vendem a mesma peça
        const itens = await tx`
          select id, sku, sku_norm, name, unit, sale_price, cost, active, shop, shop_backorder, shop_lead_days
          from stock_items where tenant_id = ${tid} and sku_norm = any(${linhas.map(l => l.norm)}) order by id for update`
        const porRef = new Map<string, any>(itens.map((i: any) => [i.sku_norm, i] as [string, any]))
        const fora = linhas.filter(l => { const i = porRef.get(l.norm); return !i || !i.shop || !i.active || !(Number(i.sale_price) > 0) })
        if (fora.length) return erro(reply, 409, 'item_not_for_sale', 'Um ou mais artigos não estão à venda na loja.', { skus: fora.map(l => l.sku) })
        const ha = new Map<string, number>()
        for (const i of itens) ha.set(i.id, Math.max(0, await quantoHa(tx, tid, i.id)))
        const faltas = linhas.filter(l => l.qty > (ha.get(porRef.get(l.norm).id) || 0)).map(l => {
          const i = porRef.get(l.norm)
          return { sku: i.sku, requested: l.qty, available: ha.get(i.id) || 0, backorder: !!i.shop_backorder, leadDays: i.shop_backorder ? (i.shop_lead_days ?? null) : null }
        })
        if (faltas.length) return erro(reply, 409, 'insufficient_stock', 'Já não há quantidade suficiente de um ou mais artigos.', { shortages: faltas })
        const esperado = valorDasLinhas(linhas, taxa)
        if (Math.abs(pay.amount - esperado) > folgaDoValor(linhas))
          return erro(reply, 400, 'amount_mismatch', `payment.amount não bate com as linhas: com o IVA (${taxa}%) dão ${esperado.toFixed(2)}.`, { expected: esperado })

        const teste = eDeTeste(ref)
        let [o] = await tx`
          insert into shop_orders (tenant_id, reference, is_test, status, customer_name, customer_phone, customer_email,
            delivery_type, delivery_zone, delivery_address, delivery_notes, delivery_fee,
            payment_status, amount, vat_rate, lines_hash, key_id)
          values (${tid}, ${ref}, ${teste}, 'to_ship', ${nome}, ${tel}, ${mail},
            ${ent.type}, ${envio ? texto(ent.zone, 60) : null}, ${morada}, ${texto(ent.notes, 300)}, ${taxaEntrega},
            'on_delivery', ${pay.amount}, ${taxa}, ${resumo}, ${req.loja.keyId})
          returning *`
        for (const [k, l] of linhas.entries()) {
          const i = porRef.get(l.norm)
          await tx`insert into shop_order_lines (tenant_id, order_id, item_id, position, sku, name, unit, qty, unit_price)
                   values (${tid}, ${o.id}, ${i.id}, ${k}, ${i.sku}, ${i.name}, ${i.unit || 'un'}, ${l.qty}, ${l.unitPrice})`
          // a peça sai do stock agora (uma encomenda de teste não mexe em nada)
          if (!teste) await tx`insert into stock_moves (tenant_id, item_id, kind, qty, unit_cost, unit_price, note, shop_order_id)
                               values (${tid}, ${i.id}, 'out_shop', ${-l.qty}, ${i.cost ?? null}, ${l.unitPrice}, ${'Encomenda ' + ref}, ${o.id})`
        }
        // já vem paga: o recebimento entra nas contas (uma data de pagamento até uma semana antes da encomenda aceita-se)
        if (paga) o = await pagarEncomenda(tx, tid, o, { metodo: pay.method, quando: dentroDoPrazo(pay.paidAt, new Date(Date.now() - 7 * 86400000)), onde: 'shop', quem: null, by: null })
        await audit(tx, tid, null, 'shop_order.create', 'shop_order', o.id, { referencia: ref, linhas: linhas.length, entrega: ent.type, ...(teste ? { teste: true } : {}) })
        return reply.code(201).send(feito(o, { items: await disponivelDaEncomenda(tx, tid, o.id) }))
      })
    } catch (e: any) {
      if (e?.code !== '23505') throw e
      // dois pedidos iguais ao mesmo tempo: o segundo encontra a encomenda que o primeiro acabou de registar
      return withTenant(tid, async (tx) => {
        const [ja] = await tx`select * from shop_orders where tenant_id = ${tid} and reference = ${ref}`
        if (!ja) throw e
        return repetida(tx, ja)
      })
    }
  })

  // As encomendas que mudaram (de estado ou de pagamento) desde uma data; sem `since`, as que estão em aberto.
  // `serverTime` usa-se tal e qual como `since` do pedido seguinte, como nos artigos.
  app.get('/orders', { preHandler: [loja] }, async (req: any, reply: any) => {
    const tid = req.loja.tid, qs = req.query || {}
    let desde: Date | null = null
    if (qs.since != null && String(qs.since) !== '') {
      desde = new Date(String(qs.since))
      if (Number.isNaN(desde.getTime())) return mau(reply, 'O parâmetro since tem de ser uma data ISO, por exemplo 2026-12-22T10:00:00Z.')
    }
    const pagina = qs.page == null || String(qs.page) === '' ? 1 : Number(qs.page)
    if (!Number.isInteger(pagina) || pagina < 1 || pagina > 100000) return mau(reply, 'O parâmetro page é um número inteiro, a começar em 1.')
    return withTenant(tid, async (tx) => {
      const [t] = await tx`select now() - interval '10 seconds' as agora`
      const rows = await tx`
        select * from shop_orders
        where tenant_id = ${tid} and ${desde ? tx`updated_at >= ${desde}` : tx`status = any(${ABERTAS})`}
        order by updated_at, id limit ${POR_PAGINA + 1} offset ${(pagina - 1) * POR_PAGINA}`
      return { orders: rows.slice(0, POR_PAGINA).map(encomendaParaLoja), nextPage: rows.length > POR_PAGINA ? pagina + 1 : null,
               serverTime: new Date(t.agora).toISOString() }
    })
  })

  // Uma encomenda: o estado e o pagamento. É por aqui que a loja sabe que está pronta, ou que foi levantada e paga ao balcão.
  app.get('/orders/:reference', { preHandler: [loja] }, async (req: any, reply: any) => {
    const tid = req.loja.tid
    return withTenant(tid, async (tx) => {
      const [o] = await tx`select * from shop_orders where tenant_id = ${tid} and reference = ${String(req.params.reference || '')}`
      return o ? encomendaParaLoja(o) : naoHa(reply)
    })
  })

  // Um passo dado pela loja: tranca a encomenda e entrega-a a quem sabe o que fazer com ela.
  const passo = (nome: string, fn: (tx: any, tid: string, o: any, b: any, reply: any) => Promise<any>) =>
    app.post(`/orders/:reference/${nome}`, { preHandler: [loja] }, async (req: any, reply: any) => {
      const tid = req.loja.tid
      const b = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {}
      return withTenant(tid, async (tx) => {
        const [o] = await tx`select * from shop_orders where tenant_id = ${tid} and reference = ${String(req.params.reference || '')} for update`
        if (!o) return naoHa(reply)
        return fn(tx, tid, o, b, reply)
      })
    })

  // O motorista recolheu a encomenda na oficina.
  passo('collected', async (tx, tid, o, b, reply) => {
    if (o.status === 'shipped') return feito(o)
    if (o.delivery_type !== 'shipping') return foraDeOrdem(reply, o, 'Esta encomenda é para levantar na oficina: não tem recolha pelo motorista.')
    if (o.status !== 'ready') return foraDeOrdem(reply, o, o.status === 'to_ship' ? 'A oficina ainda não deu a encomenda como pronta.' : 'Esta encomenda já não está na oficina à espera de recolha.')
    if (b.collectedAt != null && !eData(b.collectedAt)) return mau(reply, 'collectedAt: uma data ISO, por exemplo 2026-12-22T14:05:00Z.')
    const [u] = await tx`update shop_orders set status = 'shipped', shipped_at = ${dentroDoPrazo(b.collectedAt, o.created_at)}, shipped_by = ${texto(b.by, 80)}, updated_at = now()
                         where id = ${o.id} and tenant_id = ${tid} returning *`
    await audit(tx, tid, null, 'shop_order.collected', 'shop_order', o.id, { referencia: o.reference })
    return feito(u)
  })

  // A encomenda chegou ao cliente. Se se paga na entrega, vem com o que o motorista recebeu e fica entregue e paga de uma vez.
  passo('delivered', async (tx, tid, o, b, reply) => {
    if (o.status === 'delivered') return feito(o)
    if (o.status !== 'shipped')
      return foraDeOrdem(reply, o, o.delivery_type === 'pickup' ? 'Uma encomenda para levantar na oficina é dada como entregue pela oficina, ao balcão.'
        : NA_OFICINA.includes(o.status) ? 'A encomenda ainda não saiu da oficina: primeiro o motorista recolhe-a (collected).' : 'Esta encomenda já não está a caminho do cliente.')
    if (b.deliveredAt != null && !eData(b.deliveredAt)) return mau(reply, 'deliveredAt: uma data ISO, por exemplo 2026-12-22T14:05:00Z.')
    const quando = dentroDoPrazo(b.deliveredAt, o.created_at)
    let cur = o
    if (o.payment_status !== 'paid') {
      const p = b.payment
      if (!p || typeof p !== 'object') return erro(reply, 400, 'payment_required', 'Esta encomenda paga-se na entrega: o delivered tem de trazer o payment, com method e amount.')
      if (!eMetodo(p.method)) return mau(reply, 'payment.method: mpesa, emola, card, transfer ou cash.')
      if (!eValor(p.amount) || Math.abs(p.amount - Number(o.amount)) > 0.005)
        return erro(reply, 400, 'amount_mismatch', `payment.amount tem de ser o valor da encomenda: ${n2(o.amount).toFixed(2)}.`, { expected: n2(o.amount) })
      cur = await pagarEncomenda(tx, tid, o, { metodo: p.method, quando, onde: 'driver', quem: texto(p.collectedBy, 80), by: null })
    }
    const [u] = await tx`update shop_orders set status = 'delivered', delivered_at = ${quando}, updated_at = now() where id = ${cur.id} and tenant_id = ${tid} returning *`
    await audit(tx, tid, null, 'shop_order.delivered', 'shop_order', o.id, { referencia: o.reference, ...(o.payment_status !== 'paid' ? { recebeu: true } : {}) })
    return feito(u)
  })

  // A entrega falhou: a peça vem de volta. O stock só volta quando a oficina disser que a recebeu.
  passo('return', async (tx, tid, o, b, reply) => {
    if (o.status === 'returning' || o.status === 'returned') return feito(o)
    if (o.status !== 'shipped')
      return foraDeOrdem(reply, o, NA_OFICINA.includes(o.status) ? 'A encomenda ainda está na oficina: para a anular, usa cancel.' : 'Só se devolve uma encomenda que saiu com o motorista e ainda não foi entregue.')
    if (typeof b.reason !== 'string' || !(MOTIVOS as readonly string[]).includes(b.reason)) return mau(reply, 'reason: refused, not_found, wrong_part, damaged ou other.')
    const [u] = await tx`update shop_orders set status = 'returning', returning_at = now(), return_reason = ${b.reason}, return_note = ${texto(b.note, 300)}, updated_at = now()
                         where id = ${o.id} and tenant_id = ${tid} returning *`
    await audit(tx, tid, null, 'shop_order.return', 'shop_order', o.id, { referencia: o.reference, motivo: b.reason })
    return feito(u)
  })

  // Foi paga antes da entrega (o cliente transferiu, ou pagou no site).
  passo('payment', async (tx, tid, o, b, reply) => {
    if (o.payment_status === 'paid') return feito(o)
    if (!['to_ship', 'ready', 'shipped'].includes(o.status)) return foraDeOrdem(reply, o, 'Esta encomenda já não pode receber um pagamento.')
    if (b.status !== 'paid') return mau(reply, 'status: só se regista um pagamento feito (paid).')
    if (!eMetodo(b.method)) return mau(reply, 'method: mpesa, emola, card, transfer ou cash.')
    if (!eValor(b.amount) || Math.abs(b.amount - Number(o.amount)) > 0.005)
      return erro(reply, 400, 'amount_mismatch', `amount tem de ser o valor da encomenda: ${n2(o.amount).toFixed(2)}.`, { expected: n2(o.amount) })
    if (b.paidAt != null && !eData(b.paidAt)) return mau(reply, 'paidAt: uma data ISO, por exemplo 2026-12-22T14:05:00Z.')
    const u = await pagarEncomenda(tx, tid, o, { metodo: b.method, quando: dentroDoPrazo(b.paidAt, o.created_at), onde: 'shop', quem: null, by: null })
    await audit(tx, tid, null, 'shop_order.payment', 'shop_order', o.id, { referencia: o.reference })
    return feito(u)
  })

  // Cancelar: só enquanto a peça está na oficina. O stock volta no mesmo instante.
  passo('cancel', async (tx, tid, o, b, reply) => {
    if (o.status === 'cancelled') return feito(o, { items: await disponivelDaEncomenda(tx, tid, o.id) })
    if (!NA_OFICINA.includes(o.status))
      return foraDeOrdem(reply, o, o.status === 'shipped' ? 'A encomenda já saiu da oficina: se a entrega falhar, usa return.' : 'Esta encomenda já não se pode cancelar.')
    const u = await cancelarEncomenda(tx, tid, o, { by: null, onde: 'shop', motivo: texto(b.reason, 200) })
    await audit(tx, tid, null, 'shop_order.cancel', 'shop_order', o.id, { referencia: o.reference, onde: 'loja' })
    return feito(u, { items: await disponivelDaEncomenda(tx, tid, o.id) })
  })
}
