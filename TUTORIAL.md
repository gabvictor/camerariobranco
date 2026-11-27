# Como rodar o CamRB localmente (sem precisar de Firebase)

Este tutorial é para quem só quer **abrir o projeto e ver funcionando** no próprio computador — por
exemplo, para avaliar o código. Você **não precisa** de conta no Firebase, chave de API nem `.env`
para isso: o site sobe e mostra as câmeras, o mapa e o nível do rio normalmente.

Sem Firebase, só ficam fora do ar as partes que dependem de login/banco: criar conta, favoritar
câmera, painel `/admin`, enviar reporte/comentário e alertas por e-mail. Tudo isso é opcional para
só rodar e navegar pelo site.

## 1. Pré-requisitos

- **Node.js 18 ou mais novo** — [nodejs.org](https://nodejs.org) (baixe a versão "LTS").
- Internet (o servidor busca as imagens das câmeras na Prefeitura de Rio Branco em tempo real).

Verifique se o Node está instalado:

```bash
node -v
```

Se der "comando não encontrado", instale o Node primeiro.

## 2. Baixe o projeto e instale as dependências

Abra um terminal na pasta do projeto (onde está o `package.json`) e rode:

```bash
npm install
```

## 3. Gere o CSS (só na primeira vez)

O site usa Tailwind CSS, com um build local — não tem CDN. Esse arquivo (`public/css/output.css`)
já deve vir pronto no projeto, mas se ele faltar ou você mudar algo visual, gere de novo com:

```bash
npm run build:css
```

## 4. Inicie o servidor

```bash
npm start
```

Ou, se quiser que ele reinicie sozinho a cada mudança de código (útil para desenvolver):

```bash
npm run dev
```

Na primeira vez, o terminal mostra uns avisos em amarelo — é esperado, veja a seção abaixo. Espere
aparecer:

```
🚀 Servidor rodando!
Local:   http://localhost:3001
```

Abra **http://localhost:3001** no navegador. Pronto, o site está no ar.

## 5. Os avisos que aparecem no terminal (sem Firebase/.env)

Isso é normal e **não impede o site de funcionar**:

```
[FIREBASE] Não inicializado: Arquivo serviceAccountKey.json não encontrado...
[FIREBASE] O site vai subir mesmo assim, mas login, favoritos, painel admin,
reportes e comentários não vão funcionar.
[AVISO] Envio de e-mail NÃO configurado...
```

O que isso quer dizer, funcionalidade por funcionalidade:

| Funciona sem configurar nada | Fica fora do ar sem Firebase |
|---|---|
| Ver as câmeras ao vivo (`/`) | Criar conta / login |
| Mapa interativo (`/mapa`) | Favoritar câmera |
| Nível do Rio Acre (`/rio`) | Painel admin (`/admin`) |
| Páginas institucionais, novidades, timelapses | Enviar reporte/comentário de câmera |
| | Alertas por e-mail do nível do rio |

Se alguma dessas três primeiras páginas não abrir, o problema **não é o Firebase** — veja a seção
de solução de problemas abaixo.

## 6. (Opcional) Habilitar login, painel admin e o resto

Só faça isso se quiser testar essa parte também. Precisa de uma conta Google gratuita no Firebase:

1. Crie um projeto em [console.firebase.google.com](https://console.firebase.google.com).
2. Ative **Firestore Database** e **Authentication** (método de login "E-mail/senha" e/ou "Google").
3. Vá em **Configurações do projeto → Contas de serviço → Gerar nova chave privada** — isso baixa
   um arquivo `.json`.
4. Renomeie esse arquivo para `serviceAccountKey.json` e coloque na **raiz do projeto** (mesma pasta
   do `package.json`).
5. Adicione seu e-mail como admin: abra o `serviceAccountKey.json` com um editor de texto e acrescente
   a linha `"admin_email": "seu-email@gmail.com",` (seu e-mail do Firebase).
6. Reinicie o servidor (`Ctrl+C` e `npm start` de novo).

Detalhes de cada campo opcional (e-mail transacional, API da ANA para o nível do rio, etc.) estão
comentados no arquivo [`.env.example`](.env.example) — nenhum deles é necessário só para navegar pelo site.

## 7. Problemas comuns

**"Error: Cannot find module..."** → rode `npm install` novamente (passo 2).

**A porta 3001 já está em uso** → outra coisa no seu computador está usando essa porta. Rode com
outra porta: `PORT=3002 npm start` (Linux/Mac) ou, no PowerShell, `$env:PORT=3002; npm start`.

**As câmeras aparecem todas offline / não carrega nenhuma imagem** → confira sua internet; o
servidor busca as imagens em tempo real do site da Prefeitura de Rio Branco, então sem internet
não tem imagem para mostrar. Isso também é independente do Firebase.

**Quero ver os testes automatizados passando** → `node --test tests/*.test.js` (não precisa do
servidor rodando nem de Firebase; são só testes de unidade).
