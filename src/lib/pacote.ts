// O número do pacote que este servidor está a correr. Tem de ser o mesmo de frontend/vite.config.ts (PACOTE).
// A aplicação lê-o em /health e compara-o com o seu: quando o servidor fica para trás num deploy (o frontend já
// novo, o backend ainda não), avisa em vez de deixar as pessoas a adivinhar (v125).
export const PACOTE = 'v128'
