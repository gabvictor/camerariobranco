const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { IpBlocklist, ipBlockMiddleware, isScannerPath, parseList, criarListaPadrao, IPS_BLOQUEADOS_FIXOS } = require('../src/application/ipBlocklist');

test('o IP de ataque conhecido já vem bloqueado, e IP comum não', () => {
    const { lista } = criarListaPadrao({});
    assert.ok(IPS_BLOQUEADOS_FIXOS.includes('85.204.70.118'));
    assert.equal(lista.isBlocked('85.204.70.118'), true);
    assert.equal(lista.isBlocked('::ffff:85.204.70.118'), true);   // IPv4 embutido em IPv6
    assert.equal(lista.isBlocked('85.204.70.119'), false);
    assert.equal(lista.isBlocked('200.100.50.25'), false);
});

test('BLOCKED_IPS aceita IP, faixa CIDR e IPv6, e devolve as entradas inválidas', () => {
    const { lista, invalidos } = criarListaPadrao({ BLOCKED_IPS: '1.2.3.4, 9.9.9.0/24 2001:db8::5;lixo 5.5.5.5/40' });
    assert.deepEqual(invalidos, ['lixo', '5.5.5.5/40']);
    assert.equal(lista.isBlocked('1.2.3.4'), true);
    assert.equal(lista.isBlocked('9.9.9.200'), true);
    assert.equal(lista.isBlocked('9.9.10.1'), false);
    assert.equal(lista.isBlocked('2001:db8::5'), true);
    assert.deepEqual(parseList(' a,b  c;d '), ['a', 'b', 'c', 'd']);
});

test('IP interno nunca é bloqueado nem banido, mesmo se estiver na lista', () => {
    const l = new IpBlocklist({ fixed: ['10.0.0.0/8', '127.0.0.1'] });
    assert.equal(l.isBlocked('10.1.2.3'), false);
    assert.equal(l.isBlocked('127.0.0.1'), false);
    for (let i = 0; i < 10; i++) assert.equal(l.strike('172.19.0.1'), false);
    assert.equal(l.isBlocked('172.19.0.1'), false);
});

test('caminhos de scanner são reconhecidos e as páginas do site, não', () => {
    for (const u of ['/.env', '/.git/config', '/wp-login.php', '/wp-admin/setup-config.php', '/phpmyadmin/', '/index.php?x=1',
        '/cgi-bin/luci', '/boaform/admin/formLogin', '/actuator/health', '/vendor/phpunit/phpunit/src/Util/PHP/eval-stdin.php',
        '/backup.zip', '/a/../../etc/passwd', '/x%2e%2e/y', '/%2e%2e/%2e%2e/etc/passwd']) {
        assert.equal(isScannerPath(u), true, u);
    }
    for (const u of ['/', '/rio', '/camera/001302', '/api/rio/nivel?x=1', '/guias/como-ler-o-nivel-do-rio', '/admin', '/dashboard',
        '/.well-known/security.txt', '/robots.txt', '/sitemap.xml', '/script/index-script.js?v=2', '/uploads/alertas/rio-grafico-1.png']) {
        assert.equal(isScannerPath(u), false, u);
    }
});

test('3 pedidos de scanner dentro da janela banem por 24 h; fora da janela, não; depois do prazo o IP volta', () => {
    let t = 1_000_000;
    const l = new IpBlocklist({ now: () => t });
    assert.equal(l.strike('203.0.113.9'), false);
    assert.equal(l.strike('203.0.113.9'), false);
    assert.equal(l.isBlocked('203.0.113.9'), false);
    assert.equal(l.strike('203.0.113.9'), true);
    assert.equal(l.isBlocked('203.0.113.9'), true);
    assert.equal(l.activeBans().length, 1);
    t += 23 * 3600 * 1000;
    assert.equal(l.isBlocked('203.0.113.9'), true);
    t += 2 * 3600 * 1000;
    assert.equal(l.isBlocked('203.0.113.9'), false);

    // dois pedidos, longa pausa, mais um: a contagem recomeça
    assert.equal(l.strike('198.51.100.7'), false);
    assert.equal(l.strike('198.51.100.7'), false);
    t += 11 * 60 * 1000;
    assert.equal(l.strike('198.51.100.7'), false);
    assert.equal(l.isBlocked('198.51.100.7'), false);
});

test('a memória de tentativas tem teto, mesmo sob ataque com milhares de IPs', () => {
    const l = new IpBlocklist({ maxEntries: 50 });
    for (let i = 0; i < 500; i++) l.strike(`203.0.${Math.floor(i / 250)}.${i % 250 + 1}`);
    assert.ok(l._hits.size <= 50);
});

test('middleware: IP da lista leva 403 vazio; scanner é banido e as páginas normais passam', async () => {
    const express = require('express');
    const lista = new IpBlocklist({ fixed: ['85.204.70.118'] });
    const avisos = [];
    let ipAtual = '200.1.1.1';
    const app = express();
    app.use(ipBlockMiddleware(lista, () => ipAtual, { onBan: (ip) => avisos.push(['ban', ip]), onBlock: (ip) => avisos.push(['block', ip]) }));
    app.get('/', (req, res) => res.send('inicio'));
    app.use((req, res) => res.status(404).send('nada'));
    const srv = await new Promise((ok) => { const s = app.listen(0, () => ok(s)); });
    const base = `http://127.0.0.1:${srv.address().port}`;
    try {
        assert.equal((await fetch(base + '/')).status, 200);
        ipAtual = '85.204.70.118';
        const r = await fetch(base + '/');
        assert.equal(r.status, 403);
        assert.equal(await r.text(), '');
        ipAtual = '45.9.9.9';
        assert.equal((await fetch(base + '/.env')).status, 404);          // 1º e 2º: ainda passa (404 normal)
        assert.equal((await fetch(base + '/wp-login.php')).status, 404);
        assert.equal((await fetch(base + '/xmlrpc.php')).status, 403);    // 3º: banido
        assert.equal((await fetch(base + '/')).status, 403);              // e agora nem a página inicial
        ipAtual = '200.1.1.1';
        assert.equal((await fetch(base + '/')).status, 200);              // outra pessoa não é afetada
        assert.deepEqual(avisos.filter((a) => a[0] === 'ban'), [['ban', '45.9.9.9']]);
    } finally { srv.close(); }
});

test('o servidor liga o bloqueio antes de tudo e a lista já nasce com o IP de ataque', () => {
    const server = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
    const iniApp = server.indexOf('const app = express();');
    const bloqueio = server.indexOf('app.use(ipBlockMiddleware(');
    assert.ok(bloqueio > iniApp && bloqueio < server.indexOf('app.use(helmet('), 'bloqueio vem antes do helmet e de qualquer rota');
    assert.match(server, /getClientIp, \{/);   // usa o IP real (Cloudflare), não o do túnel
});

test('unban() tira um IP do banimento automático (e só dele); isFixed() reconhece a lista fixa', () => {
    let t = 1_000_000;
    const l = new IpBlocklist({ now: () => t, fixed: ['9.9.9.9'] });
    l.strike('1.1.1.1'); l.strike('1.1.1.1'); l.strike('1.1.1.1'); // bane
    l.strike('2.2.2.2'); l.strike('2.2.2.2'); l.strike('2.2.2.2'); // bane também
    assert.equal(l.isBlocked('1.1.1.1'), true);

    assert.equal(l.unban('1.1.1.1'), true);
    assert.equal(l.isBlocked('1.1.1.1'), false);
    assert.equal(l.isBlocked('2.2.2.2'), true, 'desbanir um não afeta o outro');
    assert.equal(l.unban('1.1.1.1'), false, 'desbanir de novo: não tinha mais nada para tirar');

    assert.equal(l.isFixed('9.9.9.9'), true);
    assert.equal(l.isFixed('2.2.2.2'), false); // banido automático não é "fixo"
    assert.equal(l.unban('9.9.9.9'), false, 'a lista fixa nem passa pelos banimentos automáticos: não tem o que desbanir');
    assert.equal(l.isBlocked('9.9.9.9'), true, 'segue bloqueado: unban não mexe na lista fixa');
});

test('painel: GET lista os banidos automáticos (nunca a lista fixa) e POST desbane, com as validações certas', () => {
    const server = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
    const trecho = server.slice(server.indexOf("'/api/admin/security/ip-bans'"), server.indexOf("'/api/admin/security/ip-bans/unban'") + 500);
    assert.match(trecho, /verifyAdmin/g);
    assert.match(trecho, /ipBloqueados\.activeBans\(\)/);
    assert.match(trecho, /ipBloqueados\.isFixed\(ip\)/);
    assert.match(trecho, /ipBloqueados\.unban\(ip\)/);
    assert.match(trecho, /status\(409\)/); // lista fixa: recusa com mensagem, não finge que desbaniu
    assert.match(trecho, /status\(404\)/); // IP que não estava banido
});
