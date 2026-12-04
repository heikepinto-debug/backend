// ============================================================
// Extractos do banco e das carteiras (v117) — só o dono
//
// O dono carrega o extracto e confere-o linha a linha com as facturas.
// O ficheiro é lido no aparelho de quem o carrega: aqui só chegam as
// linhas (data, descrição, valor com sinal, saldo, referência).
//
// Cada linha está num de quatro estados, sempre calculado na hora:
//   • por tratar    — nenhum lançamento ligado;
//   • em parte      — os lançamentos ligados ainda não somam o valor da linha;
//   • tratada       — somam;
//   • posta de lado — não interessa às contas (ignored).
//
// «Ligado» = ledger_entries.statement_line_id. Um lançamento liga-se de
// três maneiras: nasce da linha (POST /ledger com statementLineId), é
// reconhecido sozinho ao carregar (mesmo valor, data a 3 dias ou menos, um
// só candidato de cada lado), ou o dono diz «é este».
// Uma linha não é receita nem despesa: quem conta nas contas continua a
// ser o lançamento. Por isso nada entra nas contas sem o dono validar.
// ============================================================
import { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { withTenant, audit, can } from '../lib/core.js'
import { donoConfirma, erroDeData, mudarDatasLancamentos, linhaExtracto, cabeNaLinha, fmtMT } from './ledger.js'

function guard(perm: string) {
  return async (req: any, reply: any) => {
    try { await req.jwtVerify() } catch { return reply.code(401).send({ error: 'Não autenticado' }) }
    if (!can(req.user.perms, perm)) return reply.code(403).send({ error: 'Sem permissão', needed: perm })
  }
}

const METODOS = ['bank', 'mpesa', 'emola', 'card'] as const
const MAX_LINHAS = 3000
const DIAS_FORTE = 3       // mesmo valor e data a esta distância: é quase de certeza o mesmo movimento
const DIAS_POSSIVEL = 31   // até aqui ainda se propõe (quem lançou pode ter posto a data de outro dia)

const semAcentos = (s: string) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '')
const descNorm = (d: string) => semAcentos(String(d || '')).toLowerCase().replace(/\s+/g, ' ').trim()
// A descrição sem números nem referências, até seis palavras: «COMPRA POS 4455 PETROMOC MATOLA» → «compra pos petromoc matola».
export const descKey = (d: string) => semAcentos(String(d || '')).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
  .split(' ').filter(t => t.length >= 2 && !/\d/.test(t)).slice(0, 6).join(' ')
const cent = (x: any) => Math.round(Number(x) * 100)
const n2 = (x: number) => Math.round(x * 100) / 100
const diasEntre = (a: string, b: string) => Math.abs(Math.round((Date.parse(a + 'T00:00:00Z') - Date.parse(b + 'T00:00:00Z')) / 86400000))
const maisDias = (d: string, n: number) => new Date(Date.parse(d + 'T00:00:00Z') + n * 86400000).toISOString().slice(0, 10)
const uuidsLit = (ids: string[]) => '{' + ids.join(',') + '}'

// ── Palavras que costumam dizer o que é um movimento ─────────
// Só servem enquanto a oficina ainda não tem histórico para aquela descrição. Cada regra aponta para
// uma categoria pelo nome com que nasce no plano de contas; se a oficina a apagou ou mudou o nome, não propõe nada.
const PALAVRAS: { re: RegExp; flow: 'cost' | 'neutral'; categoria: string }[] = [
  { re: /\b(comiss|imposto d?e? ?selo|imp\.? ?selo|taxa|manuten[c] ?conta|manutencao de conta|anuidade|despesas? banc|encargo|sms banking|iva s)/, flow: 'cost', categoria: 'comissoes bancarias' },
  { re: /\b(levantamento|levant\.?|atm|withdraw)/, flow: 'neutral', categoria: 'reforco de caixa' },
  { re: /\b(combust|petromoc|galp|puma|engen|totalenerg|gasolina|gasoleo|diesel|bombas?)\b/, flow: 'cost', categoria: 'combustivel' },
  { re: /\b(edm|credelec|electricidade|fipag|aguas?)\b/, flow: 'cost', categoria: 'agua e luz' },
  { re: /\b(vodacom|movitel|tmcel|tvcabo|tv cabo|starlink|internet|recarga)\b/, flow: 'cost', categoria: 'internet e telefone' },
]

// ── Lançamentos que podem corresponder a linhas ──────────────
// Uma «unidade» é o que aparece no extracto como um só movimento: um lançamento, ou as partes do
// pagamento de um carro (um carro com Oficina e Remaps tem um pagamento e dois lançamentos).
type Unidade = {
  ids: string[]; valor: number; data: string; aberto: boolean; meio: string | null; os: boolean
  categoria: string | null; descricao: string | null; quem: string | null; matricula: string | null
  porConfirmar: boolean; daEquipa: boolean; lancadoPor: string | null
}
async function unidades(tx: any, tid: string, de: string, ate: string): Promise<Unidade[]> {
  const rows = await tx`
    select le.id, le.cost, le.revenue, le.source, le.job_order_id, le.is_open, le.payment_method, le.description, le.counterparty, le.plate,
           le.validated, le.pending_review, c.name as category_name, u.full_name as created_by_name,
           coalesce(le.settled_on, le.entry_date)::text as acct_date
    from ledger_entries le left join ledger_categories c on c.id = le.category_id left join users u on u.id = le.created_by
    where le.tenant_id = ${tid} and le.ignored = false and le.statement_line_id is null
      and ( le.is_open = true
         or (coalesce(le.settled_on, le.entry_date) >= ${de}::date and coalesce(le.settled_on, le.entry_date) <= ${ate}::date) )
    order by coalesce(le.settled_on, le.entry_date), le.created_at`
  const out: Unidade[] = []
  const carros = new Map<string, Unidade>()
  for (const r of rows) {
    const valor = n2(Number(r.revenue) - Number(r.cost))
    if (valor === 0) continue
    if (r.source === 'os' && r.job_order_id && !r.is_open) {
      const k = `${r.job_order_id}|${r.acct_date}`
      const g = carros.get(k)
      if (g) { g.ids.push(r.id); g.valor = n2(g.valor + valor); g.porConfirmar = g.porConfirmar || !r.validated; continue }
      const u: Unidade = { ids: [r.id], valor, data: r.acct_date, aberto: false, meio: r.payment_method, os: true, categoria: r.category_name,
        descricao: r.description, quem: r.counterparty, matricula: r.plate, porConfirmar: !r.validated, daEquipa: false, lancadoPor: r.created_by_name }
      carros.set(k, u); out.push(u)
      continue
    }
    out.push({ ids: [r.id], valor, data: r.acct_date, aberto: !!r.is_open, meio: r.payment_method, os: r.source === 'os', categoria: r.category_name,
      descricao: r.description, quem: r.counterparty, matricula: r.plate, porConfirmar: !r.validated, daEquipa: !!r.pending_review, lancadoPor: r.created_by_name })
  }
  return out
}
// Os candidatos de uma linha: mesmo sentido e exactamente o valor que falta lançar dela.
// forte = já pago, data a 3 dias ou menos, e o meio de pagamento não contradiz a conta.
function candidatosDe(l: { resto: number; date: string; method: string }, us: Unidade[]) {
  const alvo = cent(l.resto)
  const c = us.filter(u => cent(u.valor) === alvo && (u.aberto || (u.meio !== 'cash' && diasEntre(u.data, l.date) <= DIAS_POSSIVEL)))
    .map(u => ({ u, dist: u.aberto ? 999 : diasEntre(u.data, l.date),
                 forte: !u.aberto && diasEntre(u.data, l.date) <= DIAS_FORTE && (!u.meio || u.meio === l.method) }))
  c.sort((a, b) => Number(b.forte) - Number(a.forte) || a.dist - b.dist)
  return c
}

// Ligar lançamentos a uma linha. manual = foi o dono que disse «é este»: fica conferido com o extracto
// (confirmado, se a oficina assim quiser) e, se estava por pagar ou por receber, fica saldado no dia da linha.
// O meio de pagamento passa a ser o da conta: é o extracto que diz por onde o dinheiro passou.
async function ligar(tx: any, tid: string, by: string, l: { id: string; date: string; method: string }, ids: string[],
  o: { manual: boolean; usarData?: boolean }) {
  if (!ids.length) return
  const conf = o.manual && await donoConfirma(tx, tid)
  await tx`
    update ledger_entries set
      statement_line_id = ${l.id}, reconciled = true,
      payment_method = case when ${o.manual} or payment_method is null then ${l.method} else payment_method end,
      settled_on = case when is_open then ${l.date}::date else settled_on end,
      is_open = false,
      validated_at = case when ${conf} and not validated then now() else validated_at end,
      validated_by = case when ${conf} and not validated then ${by}::uuid else validated_by end,
      validated = validated or ${conf},
      reviewed_by = case when ${o.manual} and pending_review then ${by}::uuid else reviewed_by end,
      reviewed_at = case when ${o.manual} and pending_review then now() else reviewed_at end,
      pending_review = case when ${o.manual} then false else pending_review end,
      updated_at = now()
    where tenant_id = ${tid} and id = any(${uuidsLit(ids)}::uuid[])`
  if (o.usarData) await mudarDatasLancamentos(tx, tid, ids, l.date)
}

export async function statementRoutes(app: FastifyInstance) {
  const dono = guard('pricing:manage')

  // ── O ecrã de entrada: contas, ficheiros carregados e o que falta tratar ──
  app.get('/statements', { preHandler: [dono] }, async (req: any) => {
    const tid = req.user.tid
    return withTenant(tid, async (tx) => {
      const accounts = await tx`
        select a.id, a.name, a.payment_method, a.active, a.mapping,
               (select max(sl.line_date)::text from statement_lines sl where sl.account_id = a.id) as last_line
        from bank_accounts a where a.tenant_id = ${tid} order by a.active desc, a.sort_order, a.name`
      const imports = await tx`
        with al as (
          select sl.import_id, sl.amount, sl.ignored,
                 coalesce((select sum(le.revenue - le.cost) from ledger_entries le
                           where le.statement_line_id = sl.id and le.tenant_id = ${tid} and le.ignored = false), 0) as alloc
          from statement_lines sl where sl.tenant_id = ${tid})
        select i.id, i.account_id, a.name as account_name, a.payment_method, i.filename, i.period_from::text as period_from, i.period_to::text as period_to,
               i.created_at, i.lines_total, i.lines_dup,
               count(al.import_id)::int as total,
               (count(*) filter (where al.ignored))::int as ignored,
               (count(*) filter (where not al.ignored and abs(al.alloc - al.amount) < 0.005))::int as done,
               (count(*) filter (where not al.ignored and abs(al.alloc) >= 0.005 and abs(al.alloc - al.amount) >= 0.005))::int as partial,
               (count(*) filter (where not al.ignored and abs(al.alloc) < 0.005))::int as open
        from statement_imports i join bank_accounts a on a.id = i.account_id left join al on al.import_id = i.id
        where i.tenant_id = ${tid}
        group by i.id, a.name, a.payment_method order by i.created_at desc limit 80`
      return {
        accounts: accounts.map((a: any) => ({ id: a.id, name: a.name, paymentMethod: a.payment_method, active: a.active, mapping: a.mapping, lastLine: a.last_line })),
        imports: imports.map((i: any) => ({ id: i.id, accountId: i.account_id, accountName: i.account_name, paymentMethod: i.payment_method, filename: i.filename,
          periodFrom: i.period_from, periodTo: i.period_to, createdAt: i.created_at, read: i.lines_total, duplicates: i.lines_dup,
          total: i.total, ignored: i.ignored, done: i.done, partial: i.partial, open: i.open })),
        open: imports.reduce((a: number, i: any) => a + i.open + i.partial, 0),
      }
    })
  })

  // ── Contas ──────────────────────────────────────────────────
  const contaBody = z.object({ name: z.string().trim().min(2).max(60), paymentMethod: z.enum(METODOS) })
  app.post('/statements/accounts', { preHandler: [dono] }, async (req: any, reply) => {
    const p = contaBody.safeParse(req.body)
    if (!p.success) return reply.code(400).send({ error: 'Escreve o nome da conta e escolhe o tipo.' })
    const tid = req.user.tid
    return withTenant(tid, async (tx) => {
      const [dup] = await tx`select 1 from bank_accounts where tenant_id = ${tid} and active and lower(name) = ${p.data.name.toLowerCase()}`
      if (dup) return reply.code(409).send({ error: 'Já existe uma conta com esse nome.' })
      const [{ n }] = await tx`select coalesce(max(sort_order), 0) + 1 as n from bank_accounts where tenant_id = ${tid}`
      const [a] = await tx`insert into bank_accounts (tenant_id, name, payment_method, sort_order) values (${tid}, ${p.data.name}, ${p.data.paymentMethod}, ${n}) returning id`
      await audit(tx, tid, req.user.sub, 'statement.account_create', 'bank_account', a.id, { nome: p.data.name })
      return reply.code(201).send({ ok: true, id: a.id })
    })
  })
  app.patch('/statements/accounts/:id', { preHandler: [dono] }, async (req: any, reply) => {
    const p = contaBody.partial().extend({ active: z.boolean().optional() }).safeParse(req.body)
    if (!p.success) return reply.code(400).send({ error: 'Confirma o nome e o tipo da conta.' })
    const tid = req.user.tid, d = p.data
    return withTenant(tid, async (tx) => {
      const [a] = await tx`select * from bank_accounts where id = ${req.params.id} and tenant_id = ${tid}`
      if (!a) return reply.code(404).send({ error: 'Conta não encontrada' })
      if (d.name && d.name.toLowerCase() !== a.name.toLowerCase()) {
        const [dup] = await tx`select 1 from bank_accounts where tenant_id = ${tid} and active and id <> ${a.id} and lower(name) = ${d.name.toLowerCase()}`
        if (dup) return reply.code(409).send({ error: 'Já existe uma conta com esse nome.' })
      }
      await tx`update bank_accounts set name = ${d.name ?? a.name}, payment_method = ${d.paymentMethod ?? a.payment_method}, active = ${d.active ?? a.active}
               where id = ${a.id} and tenant_id = ${tid}`
      return reply.send({ ok: true })
    })
  })

  // ── Carregar um extracto (as linhas já lidas) ───────────────
  const linhaIn = z.object({
    date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    description: z.string().max(400).nullable().optional(),
    amount: z.number().finite(),
    balance: z.number().finite().nullable().optional(),
    reference: z.string().max(80).nullable().optional(),
  })
  const importBody = z.object({
    accountId: z.string().uuid(), filename: z.string().max(200).nullable().optional(),
    lines: z.array(linhaIn).min(1).max(MAX_LINHAS), mapping: z.record(z.any()).nullable().optional(),
  })
  app.post('/statements/import', { preHandler: [dono], bodyLimit: 2_000_000 }, async (req: any, reply) => {
    const p = importBody.safeParse(req.body)
    if (!p.success) {
      const muitas = Array.isArray((req.body as any)?.lines) && (req.body as any).lines.length > MAX_LINHAS
      return reply.code(400).send({ error: muitas ? `Um extracto leva no máximo ${MAX_LINHAS} linhas de cada vez. Carrega-o por partes (um mês de cada vez).` : 'Não foi possível ler as linhas do extracto.' })
    }
    const d = p.data, tid = req.user.tid
    const linhas = d.lines.map((l, i) => ({ n: i + 1, date: l.date, description: String(l.description || '').replace(/\s+/g, ' ').trim().slice(0, 400),
      amount: n2(l.amount), balance: l.balance == null ? null : n2(l.balance), reference: (l.reference || '').trim().slice(0, 80) || null }))
    for (const l of linhas) {
      const e = erroDeData(l.date)
      if (e) return reply.code(400).send({ error: `Linha ${l.n}: ${e === 'A data não pode ser no futuro.' ? 'a data é no futuro' : 'a data não existe'} (${l.date}). Confirma as colunas e o formato das datas.` })
      if (l.amount === 0 || Math.abs(l.amount) > 100_000_000_000) return reply.code(400).send({ error: `Linha ${l.n}: o valor não se lê.` })
    }
    if (d.mapping && JSON.stringify(d.mapping).length > 4000) d.mapping = null
    return withTenant(tid, async (tx) => {
      const [conta] = await tx`select id, name, payment_method from bank_accounts where id = ${d.accountId} and tenant_id = ${tid} and active`
      if (!conta) return reply.code(400).send({ error: 'Escolhe a conta deste extracto.' })
      // chave de cada linha: a mesma linha noutro carregamento dá a mesma chave (com o número da ocorrência,
      // para duas compras iguais no mesmo dia não se confundirem com uma repetida)
      const vistas = new Map<string, number>()
      const comChave = linhas.map(l => {
        const base = `${l.date}|${cent(l.amount)}|${descNorm(l.description).slice(0, 160)}`
        const k = vistas.get(base) || 0; vistas.set(base, k + 1)
        return { ...l, dedupe: `${base}|${k}`, key: descKey(l.description) }
      })
      const ja = new Set<string>()
      for (let i = 0; i < comChave.length; i += 500) {
        const lote = comChave.slice(i, i + 500).map(l => l.dedupe)
        const r = await tx`select dedupe_key from statement_lines where tenant_id = ${tid} and account_id = ${conta.id} and dedupe_key = any(${lote}::text[])`
        for (const x of r) ja.add(x.dedupe_key)
      }
      const novas = comChave.filter(l => !ja.has(l.dedupe))
      if (d.mapping) await tx`update bank_accounts set mapping = ${JSON.stringify(d.mapping)}::text::jsonb where id = ${conta.id} and tenant_id = ${tid}`
      if (!novas.length) return reply.send({ ok: true, importId: null, read: linhas.length, added: 0, duplicates: linhas.length, recognised: 0 })
      const datas = novas.map(l => l.date).sort()
      const [imp] = await tx`
        insert into statement_imports (tenant_id, account_id, filename, period_from, period_to, lines_total, lines_new, lines_dup, created_by)
        values (${tid}, ${conta.id}, ${d.filename?.trim() || null}, ${datas[0]}, ${datas[datas.length - 1]}, ${linhas.length}, ${novas.length}, ${linhas.length - novas.length}, ${req.user.sub})
        returning id`
      for (let i = 0; i < novas.length; i += 400) {
        const lote = novas.slice(i, i + 400).map(l => ({ tenant_id: tid, import_id: imp.id, account_id: conta.id, seq: l.n, line_date: l.date,
          description: l.description, amount: l.amount, balance: l.balance, reference: l.reference, desc_key: l.key, dedupe_key: l.dedupe }))
        await tx`insert into statement_lines ${(tx as any)(lote, 'tenant_id', 'import_id', 'account_id', 'seq', 'line_date', 'description', 'amount', 'balance', 'reference', 'desc_key', 'dedupe_key')}`
      }
      // Reconhecer sozinho o que já está lançado: mesmo valor, data a 3 dias ou menos, e sem dúvida de parte a parte
      // (a linha só tem um candidato forte, e esse candidato não é forte para mais nenhuma linha deste carregamento).
      const postas = await tx`select id, amount, line_date::text as line_date from statement_lines where tenant_id = ${tid} and import_id = ${imp.id}`
      const us = await unidades(tx, tid, maisDias(datas[0], -DIAS_POSSIVEL), maisDias(datas[datas.length - 1], DIAS_POSSIVEL))
      const fortes = postas.map((l: any) => ({ l, c: candidatosDe({ resto: Number(l.amount), date: l.line_date, method: conta.payment_method }, us).filter(x => x.forte) }))
      const usos = new Map<Unidade, number>()
      for (const f of fortes) for (const x of f.c) usos.set(x.u, (usos.get(x.u) || 0) + 1)
      let reconhecidas = 0
      for (const f of fortes) {
        if (f.c.length !== 1 || usos.get(f.c[0].u) !== 1) continue
        await ligar(tx, tid, req.user.sub, { id: f.l.id, date: f.l.line_date, method: conta.payment_method }, f.c[0].u.ids, { manual: false })
        reconhecidas++
      }
      await audit(tx, tid, req.user.sub, 'statement.import', 'statement_import', imp.id,
        { conta: conta.name, ficheiro: d.filename || null, lidas: linhas.length, novas: novas.length, repetidas: linhas.length - novas.length, reconhecidas })
      return reply.code(201).send({ ok: true, importId: imp.id, read: linhas.length, added: novas.length, duplicates: linhas.length - novas.length, recognised: reconhecidas })
    })
  })

  // ── As linhas de um extracto (ou de todos), com o estado de cada uma ──
  app.get('/statements/lines', { preHandler: [dono] }, async (req: any, reply) => {
    const q = req.query as any, tid = req.user.tid
    const uuid = /^[0-9a-f-]{36}$/i
    const importId = uuid.test(q.importId || '') ? q.importId : null
    const estado = ['open', 'done', 'ignored', 'all'].includes(q.state) ? q.state : 'all'
    return withTenant(tid, async (tx) => {
      if (importId) {
        const [imp] = await tx`select 1 from statement_imports where id = ${importId} and tenant_id = ${tid}`
        if (!imp) return reply.code(404).send({ error: 'Extracto não encontrado' })
      }
      const linhas = await tx`
        select sl.id, sl.import_id, sl.account_id, a.name as account_name, a.payment_method, sl.seq, sl.line_date::text as line_date, sl.description,
               sl.amount, sl.balance, sl.reference, sl.desc_key, sl.ignored, sl.note
        from statement_lines sl join bank_accounts a on a.id = sl.account_id
        where sl.tenant_id = ${tid} and (${importId}::uuid is null or sl.import_id = ${importId}::uuid)
        order by sl.line_date, sl.seq limit 6000`
      const ids = linhas.map((l: any) => l.id as string)
      const ligados = ids.length ? await tx`
        select le.id, le.statement_line_id, le.cost, le.revenue, le.description, le.counterparty, le.plate, le.source, le.job_order_id,
               le.validated, le.pending_review, (le.receipt_path is not null) as has_receipt, le.vat_included,
               c.name as category_name, c.flow, d.name as department, le.is_transversal, u.full_name as created_by_name,
               coalesce(le.settled_on, le.entry_date)::text as acct_date
        from ledger_entries le left join ledger_categories c on c.id = le.category_id left join departments d on d.id = le.department_id
        left join users u on u.id = le.created_by
        where le.tenant_id = ${tid} and le.ignored = false and le.statement_line_id = any(${uuidsLit(ids)}::uuid[])
        order by le.created_at` : []
      const porLinha = new Map<string, any[]>()
      for (const e of ligados) porLinha.set(e.statement_line_id, [...(porLinha.get(e.statement_line_id) || []), e])

      const comEstado = linhas.map((l: any) => {
        const amount = Number(l.amount)
        const linked = (porLinha.get(l.id) || []).map((e: any) => ({ id: e.id, valor: n2(Number(e.revenue) - Number(e.cost)), category: e.category_name, flow: e.flow,
          description: e.description, counterparty: e.counterparty, plate: e.plate, source: e.source, jobOrderId: e.job_order_id, date: e.acct_date,
          validated: !!e.validated, pendingReview: !!e.pending_review, hasReceipt: !!e.has_receipt, vatIncluded: !!e.vat_included,
          department: e.department || (e.is_transversal ? 'Toda a oficina' : null), createdByName: e.created_by_name }))
        const allocated = n2(linked.reduce((a: number, e: any) => a + e.valor, 0))
        const remaining = n2(amount - allocated)
        const state = l.ignored ? 'ignored' : Math.abs(remaining) < 0.005 ? 'done' : Math.abs(allocated) < 0.005 ? 'open' : 'partial'
        return { id: l.id, importId: l.import_id, accountId: l.account_id, accountName: l.account_name, paymentMethod: l.payment_method, seq: l.seq, date: l.line_date,
          description: l.description, amount, balance: l.balance == null ? null : Number(l.balance), reference: l.reference, ignored: !!l.ignored, note: l.note,
          allocated, remaining, state, linked, descKey: l.desc_key as string, candidates: [] as any[], sug: null as any }
      })
      const counts = { open: 0, partial: 0, done: 0, ignored: 0 }
      for (const l of comEstado) (counts as any)[l.state]++

      // Para o que falta tratar: candidatos (lançamentos que podem ser este movimento) e a sugestão de categoria.
      const porTratar = comEstado.filter((l: any) => l.state === 'open' || l.state === 'partial')
      if (porTratar.length) {
        const datas = porTratar.map((l: any) => l.date).sort()
        const us = await unidades(tx, tid, maisDias(datas[0], -DIAS_POSSIVEL), maisDias(datas[datas.length - 1], DIAS_POSSIVEL))
        for (const l of porTratar) {
          l.candidates = candidatosDe({ resto: l.remaining, date: l.date, method: l.paymentMethod }, us).slice(0, 4).map(x => ({
            ids: x.u.ids, valor: x.u.valor, date: x.u.data, strong: x.forte, open: x.u.aberto, method: x.u.meio, carPayment: x.u.os,
            category: x.u.categoria, description: x.u.descricao, counterparty: x.u.quem, plate: x.u.matricula,
            unconfirmed: x.u.porConfirmar, team: x.u.daEquipa, createdByName: x.u.lancadoPor }))
        }
        // Sugestão: o que se fez da última vez com uma linha com a mesma descrição (ou que começa da mesma maneira);
        // sem histórico, as palavras que costumam dizer o que é.
        const hist = await tx`
          select sl.desc_key, sign(sl.amount)::int as sinal, le.category_id, c.name as category_name, c.flow, le.department_id, le.is_transversal, le.vat_included, le.counterparty
          from ledger_entries le join statement_lines sl on sl.id = le.statement_line_id
          join ledger_categories c on c.id = le.category_id and c.active = true
          left join departments dp on dp.id = le.department_id
          where le.tenant_id = ${tid} and le.ignored = false and le.source = 'app' and sl.desc_key <> ''
            and (le.department_id is null or dp.active = true)
          order by le.created_at desc limit 4000`
        const exacta = new Map<string, any>(), prefixo = new Map<string, any>()
        const pre = (k: string) => k.split(' ').slice(0, 3).join(' ')
        for (const h of hist) {
          const k = `${h.sinal}|${h.desc_key}`; if (!exacta.has(k)) exacta.set(k, h)
          if (h.desc_key.split(' ').length >= 3) { const kp = `${h.sinal}|${pre(h.desc_key)}`; if (!prefixo.has(kp)) prefixo.set(kp, h) }
        }
        const cats = await tx`select id, flow, name from ledger_categories where tenant_id = ${tid} and active = true`
        const catPorNome = new Map<string, any>(cats.map((c: any) => [`${c.flow}|${descNorm(c.name)}`, c]))
        for (const l of porTratar) {
          const sinal = l.amount > 0 ? 1 : -1
          const h = l.descKey ? (exacta.get(`${sinal}|${l.descKey}`) || (l.descKey.split(' ').length >= 3 ? prefixo.get(`${sinal}|${pre(l.descKey)}`) : null)) : null
          if (h) {
            l.sug = { by: 'history', flow: h.flow, categoryId: h.category_id, categoryName: h.category_name, departmentId: h.department_id, isTransversal: !!h.is_transversal,
                      vatIncluded: !!h.vat_included, counterparty: h.counterparty }
            continue
          }
          if (sinal > 0) continue
          const txt = descNorm(l.description)
          const regra = PALAVRAS.find(r => r.re.test(txt))
          const c = regra ? catPorNome.get(`${regra.flow}|${regra.categoria}`) : null
          if (c) l.sug = { by: 'words', flow: c.flow, categoryId: c.id, categoryName: c.name, departmentId: null, isTransversal: c.flow !== 'neutral', vatIncluded: false, counterparty: null }
        }
      }
      const filtradas = comEstado.filter((l: any) => estado === 'all' ? true : estado === 'open' ? (l.state === 'open' || l.state === 'partial') : l.state === estado)
      return { lines: filtradas.map(({ descKey: _k, ...l }: any) => l), counts, total: comEstado.length }
    })
  })

  // ── Lançamentos que se podem ligar a uma linha à mão ────────
  // Para quando o movimento já foi lançado mas não com o valor exacto da linha (uma transferência que
  // pagou duas facturas lançadas em separado): mesmo sentido, por ligar, e que caibam no que falta.
  app.get('/statements/lines/:id/entries', { preHandler: [dono] }, async (req: any, reply) => {
    const tid = req.user.tid
    return withTenant(tid, async (tx) => {
      const l = await linhaExtracto(tx, tid, req.params.id)
      if (!l) return reply.code(404).send({ error: 'Linha não encontrada' })
      const sinal = l.amount > 0 ? 1 : -1, falta = Math.abs(l.resto)
      const rows = await tx`
        select le.id, le.cost, le.revenue, le.description, le.counterparty, le.plate, le.source, le.is_open, le.payment_method, le.validated, le.pending_review,
               c.name as category_name, u.full_name as created_by_name, coalesce(le.settled_on, le.entry_date)::text as acct_date
        from ledger_entries le left join ledger_categories c on c.id = le.category_id left join users u on u.id = le.created_by
        where le.tenant_id = ${tid} and le.ignored = false and le.statement_line_id is null
          and sign(le.revenue - le.cost) = ${sinal} and abs(le.revenue - le.cost) <= ${falta + 0.005}
          and ( le.is_open = true or abs(coalesce(le.settled_on, le.entry_date) - ${l.date}::date) <= 62 )
        order by abs(coalesce(le.settled_on, le.entry_date) - ${l.date}::date), le.created_at desc limit 80`
      return { remaining: l.resto, entries: rows.map((e: any) => ({ id: e.id, valor: n2(Number(e.revenue) - Number(e.cost)), date: e.acct_date, open: !!e.is_open,
        category: e.category_name, description: e.description, counterparty: e.counterparty, plate: e.plate, carPayment: e.source === 'os', method: e.payment_method,
        unconfirmed: !e.validated, team: !!e.pending_review, createdByName: e.created_by_name })) }
    })
  })

  // ── «É este»: ligar lançamentos que já existem a uma linha ──
  app.post('/statements/lines/:id/link', { preHandler: [dono] }, async (req: any, reply) => {
    const b = z.object({ entryIds: z.array(z.string().uuid()).min(1).max(40), useStatementDate: z.boolean().optional() }).safeParse(req.body)
    if (!b.success) return reply.code(400).send({ error: 'Escolhe o lançamento.' })
    const tid = req.user.tid, ids = [...new Set(b.data.entryIds)]
    return withTenant(tid, async (tx) => {
      const l = await linhaExtracto(tx, tid, req.params.id)
      if (!l) return reply.code(404).send({ error: 'Linha não encontrada' })
      if (l.ignored) return reply.code(409).send({ error: 'Esta linha foi posta de lado. Repõe-na primeiro.' })
      const es = await tx`select id, cost, revenue, statement_line_id, ignored from ledger_entries where tenant_id = ${tid} and id = any(${uuidsLit(ids)}::uuid[])`
      if (es.length !== ids.length || es.some((e: any) => e.ignored)) return reply.code(404).send({ error: 'Lançamento não encontrado' })
      if (es.some((e: any) => e.statement_line_id && e.statement_line_id !== l.id)) return reply.code(409).send({ error: 'Esse lançamento já está ligado a outra linha de um extracto.' })
      const novos = es.filter((e: any) => !e.statement_line_id)
      if (!novos.length) return reply.send({ ok: true, linked: 0 })
      const soma = n2(novos.reduce((a: number, e: any) => a + Number(e.revenue) - Number(e.cost), 0))
      if (novos.some((e: any) => (Number(e.revenue) - Number(e.cost)) * l.amount <= 0))
        return reply.code(400).send({ error: l.amount < 0 ? 'Esta linha é uma saída de dinheiro: só se liga a gastos.' : 'Esta linha é uma entrada de dinheiro: só se liga a recebimentos.' })
      const naoCabe = cabeNaLinha(l, soma)
      if (naoCabe) return reply.code(400).send({ error: novos.length === 1 ? `Esse lançamento é de ${fmtMT(Math.abs(soma))}. ${naoCabe}` : `Esses lançamentos somam ${fmtMT(Math.abs(soma))}. ${naoCabe}` })
      await ligar(tx, tid, req.user.sub, l, novos.map((e: any) => e.id), { manual: true, usarData: !!b.data.useStatementDate })
      await audit(tx, tid, req.user.sub, 'statement.link', 'statement_line', l.id, { lancamentos: novos.map((e: any) => e.id), dataDoExtracto: !!b.data.useStatementDate })
      return reply.send({ ok: true, linked: novos.length })
    })
  })

  // «Usar a data do extracto»: os lançamentos ligados a esta linha passam a contar no dia em que o dinheiro
  // mexeu no banco (pode mudá-los de mês). Só quando o dono o pede: quem lançou pode ter razão quanto ao dia.
  app.post('/statements/lines/:id/use-date', { preHandler: [dono] }, async (req: any, reply) => {
    const tid = req.user.tid
    return withTenant(tid, async (tx) => {
      const l = await linhaExtracto(tx, tid, req.params.id)
      if (!l) return reply.code(404).send({ error: 'Linha não encontrada' })
      const erro = erroDeData(l.date)
      if (erro) return reply.code(400).send({ error: erro })
      const es = await tx`select id from ledger_entries where tenant_id = ${tid} and statement_line_id = ${l.id} and ignored = false`
      if (!es.length) return reply.code(409).send({ error: 'Esta linha ainda não tem lançamentos ligados.' })
      const n = await mudarDatasLancamentos(tx, tid, es.map((e: any) => e.id as string), l.date)
      await audit(tx, tid, req.user.sub, 'statement.use_date', 'statement_line', l.id, { data: l.date, mudados: n })
      return reply.send({ ok: true, changed: n, month: l.date.slice(0, 7) })
    })
  })

  // Desligar: o lançamento fica como estava (confirmado, saldado), só deixa de estar preso à linha.
  app.post('/statements/lines/:id/unlink', { preHandler: [dono] }, async (req: any, reply) => {
    const b = z.object({ entryId: z.string().uuid() }).safeParse(req.body)
    if (!b.success) return reply.code(400).send({ error: 'Escolhe o lançamento.' })
    const tid = req.user.tid
    return withTenant(tid, async (tx) => {
      const r = await tx`update ledger_entries set statement_line_id = null, reconciled = false, updated_at = now()
                         where tenant_id = ${tid} and id = ${b.data.entryId} and statement_line_id = ${req.params.id} returning id`
      if (!r.length) return reply.code(404).send({ error: 'Esse lançamento não está ligado a esta linha.' })
      await audit(tx, tid, req.user.sub, 'statement.unlink', 'statement_line', req.params.id, { lancamento: b.data.entryId })
      return reply.send({ ok: true })
    })
  })

  // Pôr de lado (não interessa às contas) ou repor.
  app.post('/statements/lines/:id/ignore', { preHandler: [dono] }, async (req: any, reply) => {
    const b = z.object({ ignored: z.boolean().optional(), note: z.string().max(200).nullable().optional() }).safeParse(req.body || {})
    if (!b.success) return reply.code(400).send({ error: 'Dados inválidos' })
    const tid = req.user.tid, por = b.data.ignored !== false
    return withTenant(tid, async (tx) => {
      const l = await linhaExtracto(tx, tid, req.params.id)
      if (!l) return reply.code(404).send({ error: 'Linha não encontrada' })
      if (por && Math.abs(l.alloc) >= 0.005) return reply.code(409).send({ error: 'Esta linha já tem lançamentos ligados. Desliga-os primeiro.' })
      await tx`update statement_lines set ignored = ${por}, note = ${por ? (b.data.note?.trim() || null) : null} where id = ${l.id} and tenant_id = ${tid}`
      await audit(tx, tid, req.user.sub, por ? 'statement.ignore' : 'statement.restore', 'statement_line', l.id, {})
      return reply.send({ ok: true })
    })
  })
  app.post('/statements/ignore-many', { preHandler: [dono] }, async (req: any, reply) => {
    const b = z.object({ ids: z.array(z.string().uuid()).min(1).max(MAX_LINHAS) }).safeParse(req.body)
    if (!b.success) return reply.code(400).send({ error: 'Escolhe as linhas.' })
    const tid = req.user.tid
    return withTenant(tid, async (tx) => {
      const r = await tx`
        update statement_lines sl set ignored = true
        where sl.tenant_id = ${tid} and sl.id = any(${uuidsLit([...new Set(b.data.ids)])}::uuid[]) and sl.ignored = false
          and not exists (select 1 from ledger_entries le where le.statement_line_id = sl.id and le.ignored = false)
        returning sl.id`
      await audit(tx, tid, req.user.sub, 'statement.ignore_many', 'tenant', tid, { pedidas: b.data.ids.length, postas: r.length })
      return reply.send({ ok: true, ignored: r.length })
    })
  })

  // ── Apagar um extracto carregado por engano ─────────────────
  // As linhas desaparecem. Os lançamentos NÃO: ficam como estão, só sem a ligação.
  app.delete('/statements/imports/:id', { preHandler: [dono] }, async (req: any, reply) => {
    const tid = req.user.tid
    return withTenant(tid, async (tx) => {
      const [imp] = await tx`select id, filename from statement_imports where id = ${req.params.id} and tenant_id = ${tid}`
      if (!imp) return reply.code(404).send({ error: 'Extracto não encontrado' })
      const soltos = await tx`
        update ledger_entries set reconciled = false, updated_at = now()
        where tenant_id = ${tid} and statement_line_id in (select id from statement_lines where import_id = ${imp.id} and tenant_id = ${tid}) returning id`
      const [{ n }] = await tx`select count(*)::int as n from statement_lines where import_id = ${imp.id} and tenant_id = ${tid}`
      await tx`delete from statement_imports where id = ${imp.id} and tenant_id = ${tid}`
      await audit(tx, tid, req.user.sub, 'statement.delete_import', 'statement_import', imp.id, { ficheiro: imp.filename, linhas: n, lancamentosSoltos: soltos.length })
      return reply.send({ ok: true, lines: n, entriesKept: soltos.length })
    })
  })
}
