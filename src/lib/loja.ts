// ============================================================
// Loja online — o que é comum ao stock e à API da loja (v128)
//
// Pedido do dono (11 Dez 2026): as fotografias dos artigos carregam-se no
// OficinaHub, não no site da loja; a loja vende por encomenda, mas só os
// artigos que ele marcar.
//
// AS FOTOGRAFIAS DOS ARTIGOS SÃO PÚBLICAS (vão aparecer na loja). Por isso
// vivem num espaço próprio (SHOP_BUCKET), separado do das fotografias dos
// carros, que é privado e continua a sê-lo. Este módulo nunca torna público
// um espaço que já exista: só cria o da loja quando ele ainda não existe.
//
// A CHAVE DA LOJA é um segredo do servidor da loja. Aqui guarda-se só o
// resumo (sha256); a chave em si mostra-se uma única vez, a quem a cria.
// ============================================================
import { createHash, randomBytes } from 'node:crypto'
import { supabase, BUCKET } from './core.js'
import { normSku } from './stock.js'

export const SHOP_BUCKET = process.env.SHOP_BUCKET || 'shop-media'
export const FOTOS_POR_ARTIGO = 8

// O endereço público de uma fotografia de artigo.
export const urlPublico = (path: string | null | undefined): string | null =>
  path ? supabase.storage.from(SHOP_BUCKET).getPublicUrl(path).data.publicUrl : null

// Garante que o espaço público das fotografias da loja existe. Devolve o motivo da recusa, ou null.
let espacoPronto = false
export async function garantirEspacoDaLoja(): Promise<string | null> {
  if (espacoPronto) return null
  if (SHOP_BUCKET === BUCKET) return 'As fotografias da loja não podem ficar no mesmo espaço das fotografias dos carros. Corrige a variável SHOP_BUCKET no servidor.'
  try {
    const { data } = await supabase.storage.getBucket(SHOP_BUCKET)
    if (data) {
      if (!(data as any).public) return `O espaço «${SHOP_BUCKET}» existe no Storage mas não é público: a loja não ia conseguir mostrar as fotografias. Torna-o público no Supabase, ou apaga-o para ser criado de novo.`
      espacoPronto = true
      return null
    }
    const c = await supabase.storage.createBucket(SHOP_BUCKET, { public: true })
    if (c.error && !/exist/i.test(c.error.message || '')) return 'Não foi possível preparar o espaço das fotografias da loja. Tenta outra vez daqui a pouco.'
    espacoPronto = true
    return null
  } catch { return 'Não foi possível preparar o espaço das fotografias da loja. Tenta outra vez daqui a pouco.' }
}

// As fotografias de vários artigos, por ordem (a primeira é a principal).
export type FotoDeArtigo = { id: string; url: string; thumbUrl: string; width: number | null; height: number | null }
export async function fotosDosArtigos(tx: any, tid: string, ids: string[]): Promise<Map<string, FotoDeArtigo[]>> {
  const m = new Map<string, FotoDeArtigo[]>()
  if (!ids.length) return m
  const rows = await tx`
    select id, item_id, path, thumb_path, width, height from stock_item_photos
    where tenant_id = ${tid} and item_id = any(${ids}) order by item_id, position, created_at, id`
  for (const r of rows) {
    const url = urlPublico(r.path) as string
    const f = { id: r.id, url, thumbUrl: urlPublico(r.thumb_path) || url, width: r.width ?? null, height: r.height ?? null }
    if (m.has(r.item_id)) m.get(r.item_id)!.push(f); else m.set(r.item_id, [f])
  }
  return m
}

// Tira do Storage os ficheiros de fotografias (o original e a miniatura). Nunca rebenta: um ficheiro que fique é só lixo.
export async function apagarFicheirosDeFotos(fotos: { path: string; thumb_path?: string | null }[]): Promise<void> {
  const paths = fotos.flatMap(f => [f.path, f.thumb_path]).filter(Boolean) as string[]
  if (!paths.length) return
  try { await supabase.storage.from(SHOP_BUCKET).remove(paths) } catch { /* fica órfão, não estraga nada */ }
}

// De que artigo é um ficheiro de fotografia? O NOME do ficheiro (sem a extensão) é a referência do artigo, comparada
// como sempre (só letras e números): «FB928-20.jpg» é do artigo FB928/20. Para mais fotografias do mesmo artigo, o nome
// acaba em _2, _3… (ou « (2)», como os computadores numeram as cópias): «FB928-20_2.jpg». Devolve os candidatos por
// ordem: primeiro o nome inteiro (uma referência pode acabar em «-2»), depois o nome sem o número do fim.
export function referenciasDoFicheiro(nome: string): { norm: string; ordem: number }[] {
  const base = String(nome || '').replace(/^.*[\\/]/, '').replace(/\.[A-Za-z0-9]{2,5}$/, '').trim()
  const out: { norm: string; ordem: number }[] = []
  const inteiro = normSku(base)
  if (inteiro) out.push({ norm: inteiro, ordem: 0 })
  const m = base.match(/^(.*\S)\s*(?:[_\-\s]\(?([1-9])\)?|\(([1-9])\))$/)
  if (m) {
    const n = normSku(m[1])
    if (n && n !== inteiro) out.push({ norm: n, ordem: Number(m[2] || m[3]) })
  }
  return out
}

// A chave da loja: 32 bytes ao acaso. Reconhece-se pelo prefixo e nunca se parece com um acesso de pessoa (JWT).
export const novaChave = (): string => 'ohs_' + randomBytes(32).toString('base64url')
export const resumoDaChave = (k: string): string => createHash('sha256').update(k).digest('hex')
export const pareceChave = (k: string): boolean => /^ohs_[A-Za-z0-9_-]{40,60}$/.test(k)
