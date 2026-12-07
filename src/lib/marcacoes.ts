import { audit } from './core.js'

// ── Marcações que ninguém tratou (v122) ───────────────────────
// Ao fim de N dias (tenants.booking_expiry_days) depois da data marcada, uma marcação por tratar sai sozinha
// das listas. Uma marcação sem data conta de quando alguém lhe mexeu pela última vez.
// Fica como se tivesse sido cancelada à mão, com o motivo «Expirou»: nada se apaga, e a ficha de entrada que
// vinha com ela (se já tinha sido começada) continua em Carros → Por acabar, como em qualquer cancelamento.
// Não há relógio a correr no servidor: a limpeza faz-se quando alguém abre o Hoje ou as Marcações.
export async function expirarMarcacoes(tx: any, tid: string): Promise<number> {
  // primeiro só se olha — quase sempre não há nada a fazer, e assim não se escreve nem se tranca nada
  const [c] = await tx`
    select t.booking_expiry_days as dias,
           exists (select 1 from job_orders jo
                   where jo.tenant_id = t.id and jo.status = 'draft' and jo.booking_date is not null
                     and coalesce(jo.booking_status, '') <> 'cancelled'
                     and jo.booking_date < now() - make_interval(days => t.booking_expiry_days)) as fichas,
           exists (select 1 from quick_bookings qb
                   where qb.tenant_id = t.id and qb.status = 'pending'
                     and coalesce(qb.booking_date, qb.updated_at, qb.created_at) < now() - make_interval(days => t.booking_expiry_days)) as simples
    from tenants t where t.id = ${tid}`
  const dias = Number(c?.dias) || 0
  if (!(dias > 0) || !(c.fichas || c.simples)) return 0
  // dois ecrãs abertos ao mesmo tempo não varrem as mesmas marcações em duplicado
  await tx`select pg_advisory_xact_lock(hashtext(${'marcacoes:' + tid}))`
  const fichas = await tx`
    update job_orders set booking_status = 'cancelled', cancel_reason = 'Expirou',
           cancel_reason_note = ${`${dias} dias por tratar depois da data marcada`}, cancelled_by = null, cancelled_at = now()
    where tenant_id = ${tid} and status = 'draft' and booking_date is not null and coalesce(booking_status, '') <> 'cancelled'
      and booking_date < now() - make_interval(days => ${dias}::int)
    returning number`
  const simples = await tx`
    update quick_bookings set status = 'cancelled', cancel_reason = ${`Expirou: ${dias} dias por tratar`}, updated_at = now()
    where tenant_id = ${tid} and status = 'pending'
      and coalesce(booking_date, updated_at, created_at) < now() - make_interval(days => ${dias}::int)
    returning id`
  const n = fichas.length + simples.length
  if (n) await audit(tx, tid, null, 'booking.expired', 'tenant', tid, {
    dias, fichas: fichas.slice(0, 50).map((f: any) => f.number), simples: simples.length,
  })
  return n
}
