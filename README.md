# Sinuca Exchange (v0.1)

Exchange de apostas em jogos de sinuca: **a casa não aposta contra ninguém** — ela só casa as duas pontas, segura o dinheiro e cobra comissão sobre o lucro de quem ganha.

- Cliente cria uma **oferta**: "boto R$ 1.000 no Baianinho e, se perder, pago R$ 800" (odd equivalente 1,80).
- Outro cliente **pega** a oferta (inteira ou parte). O dinheiro dos dois fica **bloqueado** na carteira até o resultado.
- Admin lança o **resultado** pela transmissão → abre a janela de **contestação** (padrão 60 min) → admin **liquida**: quem ganha recebe o que arriscou de volta + o lucro − comissão (padrão 5%). A comissão cai na conta da casa.
- Ofertas não casadas voltam para o dono quando o jogo fecha. Jogo anulado devolve tudo.
- **Vantagem (handicap)**: partidas somadas ao placar do lado contrário; empate ajustado anula a aposta.

Tudo em centavos inteiros, com livro-razão (`ledger`) por cliente e log de auditoria (`audit_log`) das ações.

## O que já está pronto

| Área | Estado |
|---|---|
| Site do cliente (celular): jogos, livro de ofertas, criar/pegar/cancelar oferta, minhas apostas, carteira com extrato, conta | ✅ |
| Cadastro com CPF validado, maior de 18, senha com bcrypt, sessão por cookie | ✅ |
| Painel do dono: criar/editar jogo, placar ao vivo, fechar apostas, lançar resultado, liquidar, anular, contestações, clientes (bloquear, ajuste manual), configurações (comissão, limites, chave Pix) | ✅ |
| Caixa: depósito e saque **manuais** (cliente pede, você confere o Pix no banco e marca pago) | ✅ v0.1 |
| Pix automático (gateway), notificações WhatsApp, estatísticas | ⏳ próximos passos |

Regras de proteção já embutidas: só maiores de 18; saque **só para a chave Pix do CPF do titular**; limites de oferta mínima/máxima; autoexclusão (30 a 365 dias); jogador cadastrado não aposta no próprio jogo; cliente bloqueado é deslogado na hora.

## Stack

Node 22 + Fastify 5 + PostgreSQL 16 + EJS (páginas renderizadas no servidor, sem framework de front). Um processo só, roda em qualquer VPS com Docker.

```
src/
  server.js          servidor HTTP, sessão, segurança (CSP, CSRF básico)
  db.js              conexão, transações, migrações (src/migrations/*.sql)
  services/wallet.js carteira: crédito, débito, bloqueio, liquidação (toda mexida em saldo passa aqui)
  services/exchange.js regras: oferta, pegar, cancelar, resultado, liquidação, anulação, contestação, caixa
  routes/            auth.js (login/cadastro), site.js (cliente), admin.js (painel)
  views/             páginas EJS (layouts/app = celular, layouts/admin = painel)
public/              app.css (visual aprovado) e app.js (calculadora da oferta, "pegar")
scripts/seed.js      cria o admin e, com --demo, jogos e clientes de exemplo
tests/               testes das regras de dinheiro (node --test)
```

## Rodar no computador (desenvolvimento)

Precisa de Node 22 e um Postgres.

```bash
npm install
cp .env.example .env            # ajuste DATABASE_URL, ADMIN_CPF, ADMIN_PASSWORD
npm run migrate                 # cria as tabelas
npm run seed -- --demo          # cria o admin + 3 jogos e 2 clientes (senha: senha123)
npm run dev                     # http://localhost:3000  (painel: /admin)
```

Testes das regras (apagam e recriam o banco de teste!):

```bash
TEST_DATABASE_URL=postgres://postgres@localhost:5432/sinuca_test npm test
```

## Subir no servidor (Hetzner) sem mexer no que já roda

Tudo fica dentro de containers Docker, com rede e volume próprios. O app só escuta em `127.0.0.1:3000` — **não** ocupa as portas do servidor até você querer.

```bash
# 1) no servidor, uma vez
sudo apt-get update && sudo apt-get install -y docker.io docker-compose-v2 git
git clone https://github.com/rafaelguedesdesouza-prog/sinuca-exchange.git
cd sinuca-exchange
cp .env.example .env && nano .env      # POSTGRES_PASSWORD, ADMIN_CPF, ADMIN_PASSWORD

# 2) subir (banco + app). Primeira vez demora ~1 min para baixar as imagens.
docker compose up -d --build
docker compose run --rm app node scripts/seed.js   # cria o seu usuário admin

# 3) testar do seu computador por túnel SSH (sem abrir porta nenhuma)
ssh -L 3000:127.0.0.1:3000 root@IP_DO_SERVIDOR   # depois abra http://localhost:3000
```

Quando tiver um domínio apontando para o IP do servidor **e as portas 80/443 estiverem livres** (`ss -ltnp | grep -E ':80 |:443 '` não pode mostrar nada):

```bash
# DOMAIN=sinuca.seudominio.com no .env
docker compose -f docker-compose.yml -f docker-compose.caddy.yml up -d --build
```

O Caddy emite o certificado HTTPS sozinho. Se as portas 80/443 já estiverem em uso pelo outro serviço, não use o Caddy daqui: aponte o proxy que já existe (nginx/caddy do bot) para `127.0.0.1:3000`.

Comandos do dia a dia:

```bash
docker compose logs -f app            # ver o que está acontecendo
docker compose pull && git pull && docker compose up -d --build   # atualizar
docker compose exec db pg_dump -U sinuca sinuca > backup-$(date +%F).sql   # backup do banco
docker compose down                   # parar (os dados ficam no volume sinuca_pgdata)
```

## Como o dinheiro anda (para auditar)

- `users.balance_cents` = disponível; `users.locked_cents` = preso em ofertas abertas e apostas valendo. O banco não deixa nenhum dos dois ficar negativo.
- Cada mexida vira uma linha em `ledger` com `balance_after` e `locked_after` — é o extrato do cliente e a trilha de auditoria.
- Caixa que precisa existir no Pix da casa = soma do disponível + bloqueado de todos os clientes + saques pendentes. O painel mostra isso no Resumo. A comissão acumulada fica na conta do admin.
- Saque: o valor sai do disponível **no pedido** (não dá para apostar com dinheiro que está saindo); se você recusar, volta.
- Depósito: só entra quando você marcar "Pix recebido".

## Próximos passos sugeridos

1. Pix automático: depósito com QR Code e saque automático via gateway (PaganoPay/SoftPay) com webhook — tira o trabalho manual do caixa.
2. Aviso no WhatsApp quando a oferta for pega, resultado lançado e saque pago.
3. Placar ao vivo atualizando sozinho na tela (hoje o cliente atualiza a página).
4. Relatórios: comissão por dia/semana, clientes mais ativos, exposição por jogo.
5. Domínio + HTTPS (Caddy acima), backup automático diário do banco, 2FA no login do admin.
