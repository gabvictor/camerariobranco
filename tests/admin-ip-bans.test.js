const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ler = (...p) => fs.readFileSync(path.join(__dirname, '..', ...p), 'utf8');

test('logs.html tem o card de IPs banidos, montado via admin-nav e protegido por token de admin', () => {
    const html = ler('src', 'views', 'admin', 'logs.html');
    assert.match(html, /id="ip-bans-list"/);
    assert.match(html, /id="ip-bans-count"/);
    assert.match(html, /id="refresh-ip-bans-btn"/);
    assert.match(html, /setupIpBans\(user\)/);
    assert.match(html, /fetch\('\/api\/admin\/security\/ip-bans', \{ headers: \{ 'Authorization': `Bearer \$\{token\}` \} \}\)/);
    assert.match(html, /fetch\('\/api\/admin\/security\/ip-bans\/unban'/);
});

test('a linha de cada IP banido é montada por DOM (createElement/textContent), nunca por innerHTML com o IP interpolado', () => {
    const html = ler('src', 'views', 'admin', 'logs.html');
    const trecho = html.slice(html.indexOf('for (const b of bans)'), html.indexOf('list.querySelectorAll'));
    assert.doesNotMatch(trecho, /innerHTML = `/, 'nada de template literal em innerHTML aqui: usa textContent');
    assert.match(trecho, /ipSpan\.textContent = b\.ip;/);
    assert.match(trecho, /btn\.dataset\.ip = b\.ip;/);
});

test('as rotas do painel (GET lista, POST desbane) exigem admin', () => {
    const server = ler('server.js');
    assert.match(server, /app\.get\('\/api\/admin\/security\/ip-bans', verifyAdmin,/);
    assert.match(server, /app\.post\('\/api\/admin\/security\/ip-bans\/unban', verifyAdmin,/);
});
