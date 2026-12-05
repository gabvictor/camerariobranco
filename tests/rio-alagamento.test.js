const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const zlib = require('node:zlib');

const A = require('../public/script/rio-alagamento.js');
const { permissionsPolicy } = require('../src/utils/permissionsPolicy');
const { AlagamentoDataService, criarAcumuladorDeCotas, montarPacote } = require('../src/infrastructure/services/AlagamentoDataService');

const ler = (...p) => fs.readFileSync(path.join(__dirname, '..', ...p), 'utf8');
const feicoes = (...reguas) => reguas.map(regua => ({ attributes: { regua } }));
const texto = (m) => [m.titulo, ...m.linhas].join(' ');

const RIO_OK = { ok: true, metros: 9.4 };
const RIO_VELHO = { ok: false, motivo: 'desatualizada' };

// ─── Leitura das cotas ──────────────────────────────────────────────────────

test('lerCota entende os dois formatos que a camada usa', () => {
    assert.equal(A.lerCota('14,05'), 14.05);
    assert.equal(A.lerCota('14,55 m'), 14.55);
    assert.equal(A.lerCota(' 18,55 M '), 18.55);
    assert.equal(A.lerCota('15.05'), 15.05);
});

test('lerCota devolve null para o que não dá para ler (inclusive a cota de altitude)', () => {
    for (const ruim of [null, undefined, '', ' ', 'm', 'abc', '14,05 a 15,05', '131,5', '0', '-3', 14.05]) {
        assert.equal(A.lerCota(ruim), null, `esperava null para ${JSON.stringify(ruim)}`);
    }
});

// ─── Cálculo sobre a cópia dos dados ────────────────────────────────────────

const quadrado = (lat, lon, lado, deslocX = 0) => {
    const [x, y] = A.paraMercator(lat, lon);
    const a = x + deslocX, b = a + lado, m = lado / 2;
    return [[a, y - m], [a, y + m], [b, y + m], [b, y - m], [a, y - m]];
};
const feicao = (regua, anel) => ({ attributes: { regua }, geometry: { rings: [anel] } });
const pacoteDe = (feicoes, aneisMancha, extra = {}) => {
    const ac = criarAcumuladorDeCotas();
    ac.adicionar(feicoes);
    return montarPacote({ cotas: ac.lista(), aneisMancha, baixadoEm: '2026-12-04T17:00:00.000Z', edicao: { cotas: 1, mancha: 2 }, ...extra });
};
const LAT = -9.975, LON = -67.81;

test('menor cota dentro da folga de 10 m, pelo número e não pela ordem', () => {
    const indice = A.criarIndice(pacoteDe([
        feicao('18,55', quadrado(LAT, LON, 20, -10)),
        feicao('16,05 m', quadrado(LAT, LON, 5, 8)),    // a cerca de 8 m: entra
        feicao('15,05', quadrado(LAT, LON, 5, 25))      // a cerca de 25 m: fica de fora
    ], [quadrado(LAT, LON, 50, -25)]));
    assert.deepEqual(A.menorCotaNoPonto(indice, LAT, LON), { status: 'encontrada', cota: 16.05 });
    assert.equal(A.naMancha(indice, LAT, LON), 'dentro');
    assert.deepEqual(A.menorCotaNoPonto(indice, LAT + 0.01, LON), { status: 'nenhuma' });
    assert.equal(A.naMancha(indice, LAT + 0.01, LON), 'fora');
});

test('buraco na mancha fica de fora', () => {
    const indice = A.criarIndice(pacoteDe([feicao('15,05', quadrado(LAT, LON, 5, 500))], [quadrado(LAT, LON, 100, -50), quadrado(LAT, LON, 20, -10)]));
    assert.equal(A.naMancha(indice, LAT, LON), 'fora');
});

test('polígonos repetidos entre réguas viram um só, com a menor cota', () => {
    const anel = quadrado(LAT, LON, 10, -5);
    const p = pacoteDe([feicao('18,55', anel), feicao('14,55 m', anel), { attributes: { regua: '14,05' }, geometry: null }], [anel]);
    assert.equal(p.cotas.length, 1);
    assert.equal(p.cotas[0][0], 14.55);
});

test('cópia incompleta é erro, nunca "nada encontrado"', () => {
    for (const ruim of [null, {}, { versao: 1, escala: 2, cotas: [], mancha: [[0, 0]] }, { error: 'x' }]) {
        assert.throws(() => A.criarIndice(ruim), /incompleta/);
    }
});

const SEMENTE = path.join(__dirname, '..', 'public', 'dados', 'alagamento-rbgeo.json.gz');

test('a cópia do repositório responde como o RBGeo respondeu ao vivo em 04/12/2026', () => {
    const indice = A.criarIndice(JSON.parse(zlib.gunzipSync(fs.readFileSync(SEMENTE))));
    for (const [lat, lon, cota] of [[-9.977044, -67.795159, 14.05], [-9.994164, -67.811061, 15.05], [-9.942660, -67.772331, 15.05]]) {
        assert.deepEqual(A.menorCotaNoPonto(indice, lat, lon), { status: 'encontrada', cota });
        assert.equal(A.naMancha(indice, lat, lon), 'dentro');
    }
});

// ─── Leitura do rio e precisão da localização ───────────────────────────────

test('lerRio só aceita leitura atual', () => {
    assert.deepEqual(A.lerRio({ estado: 'ok', nivel: { metros: 9.4 }, frescor: { desatualizado: false } }), RIO_OK);
    assert.equal(A.lerRio({ estado: 'desatualizado', nivel: { metros: 9.4 } }).motivo, 'desatualizada');
    assert.equal(A.lerRio({ estado: 'ok', nivel: { metros: 9.4 }, frescor: { desatualizado: true } }).motivo, 'desatualizada');
    assert.equal(A.lerRio({ estado: 'ok', nivel: { metros: 9.4 }, frescor: { fusoSuspeito: true } }).motivo, 'horario');
    for (const ruim of [null, {}, { nivel: {} }, { nivel: { metros: null } }, { nivel: { metros: NaN } }]) {
        assert.deepEqual(A.lerRio(ruim), { ok: false, motivo: 'indisponivel' });
    }
});

test('localização só vale com precisão de 30 m ou melhor', () => {
    assert.equal(A.precisaoAceitavel(5), true);
    assert.equal(A.precisaoAceitavel(30), true);
    assert.equal(A.precisaoAceitavel(30.1), false);
    assert.equal(A.precisaoAceitavel(undefined), false);
    assert.equal(A.precisaoAceitavel(NaN), false);
});

// ─── Mensagens ──────────────────────────────────────────────────────────────

test('rio na cota ou acima dela: perigo', () => {
    for (const metros of [15.05, 16]) {
        const m = A.montarMensagem({ cota: { status: 'encontrada', cota: 15.05 }, mancha: 'dentro', rio: { ok: true, metros } });
        assert.equal(m.tipo, 'perigo');
        assert.doesNotMatch(texto(m), /faltam/);
    }
});

test('rio abaixo da cota: mostra quanto falta, com vírgula decimal', () => {
    const m = A.montarMensagem({ cota: { status: 'encontrada', cota: 15.05 }, mancha: 'dentro', rio: RIO_OK });
    assert.equal(m.tipo, 'atencao');
    assert.match(texto(m), /faltam 5,65 m/);
    assert.match(texto(m), /15,05 m/);
});

test('leitura desatualizada ou ausente: não compara nem mostra o valor antigo', () => {
    for (const rio of [RIO_VELHO, { ok: false, motivo: 'horario' }, { ok: false, motivo: 'indisponivel' }]) {
        const m = A.montarMensagem({ cota: { status: 'encontrada', cota: 15.05 }, mancha: 'fora', rio });
        assert.equal(m.tipo, 'atencao');
        assert.match(texto(m), /não comparamos/);
        assert.doesNotMatch(texto(m), /faltam|Rio Acre agora/);
    }
});

test('avisa quando a cota é a primeira da camada e informa a data da cópia', () => {
    const m = A.montarMensagem({ cota: { status: 'encontrada', cota: 14.05 }, mancha: 'dentro', rio: RIO_OK, copiaDe: '04/12/2026' });
    assert.match(texto(m), /pode chegar antes/);
    assert.match(texto(m), /cópia do RBGeo baixada em 04\/12\/2026/);
});

test('nada encontrado: diz que não é seguro', () => {
    const m = A.montarMensagem({ cota: { status: 'nenhuma' }, mancha: 'fora', rio: RIO_OK });
    assert.equal(m.tipo, 'incerto');
    assert.match(m.titulo, /não quer dizer que o local é seguro/);
    assert.match(texto(m), /não garante/);
});

test('sem cota mas dentro da mancha de 2024: atenção', () => {
    for (const cota of [{ status: 'nenhuma' }, { status: 'erro' }]) {
        const m = A.montarMensagem({ cota, mancha: 'dentro', rio: RIO_OK });
        assert.equal(m.tipo, 'atencao');
        assert.match(m.titulo, /dentro da mancha da cheia de 2024/);
    }
});

test('falha nas consultas é dita como falha, não como "nada encontrado"', () => {
    const m = A.montarMensagem({ cota: { status: 'erro' }, mancha: 'erro', rio: RIO_VELHO });
    assert.equal(m.tipo, 'erro');
    assert.match(texto(m), /Não foi possível carregar os dados/);
    assert.match(texto(m), /não foi possível consultar a mancha/);
    assert.doesNotMatch(texto(m), /Nada encontrado|Não achamos/);
});

test('nenhuma combinação promete segurança, e todas trazem o aviso de estimativa e o 199', () => {
    const cotas = [{ status: 'encontrada', cota: 18.55 }, { status: 'nenhuma' }, { status: 'erro' }];
    for (const cota of cotas) for (const mancha of ['dentro', 'fora', 'erro']) for (const rio of [RIO_OK, RIO_VELHO]) {
        const m = A.montarMensagem({ cota, mancha, rio });
        assert.ok(['perigo', 'atencao', 'incerto', 'erro'].includes(m.tipo));
        const t = texto(m).replace(/não quer dizer que o local é seguro/g, '');
        assert.doesNotMatch(t, /segur[oa]\b|sem risco|não alaga/i, t);
        assert.match(t, /estimativa, não uma previsão oficial/);
        assert.match(t, /199/);
    }
});

// ─── Consulta completa, com a rede simulada ─────────────────────────────────

const comRede = async (responder, fn) => {
    const { fetch } = global;
    const { warn } = console;
    const pedidos = [];
    global.fetch = async (url) => {
        pedidos.push(String(url));
        const corpo = responder(String(url));
        return { ok: corpo !== 503, status: corpo === 503 ? 503 : 200, json: async () => corpo };
    };
    console.warn = () => {};
    try { return { resultado: await fn(), pedidos }; } finally { global.fetch = fetch; console.warn = warn; }
};

// A ordem importa: a cópia carregada com sucesso fica guardada para o resto da visita.
test('consultarPonto: falha ao baixar a cópia é dita como falha e tentada de novo', async () => {
    const falha = await comRede(() => 503, () => A.consultarPonto(LAT, LON));
    assert.equal(falha.resultado.tipo, 'erro');
    assert.match(texto(falha.resultado), /não comparamos/);

    const dados = pacoteDe([feicao('15,05', quadrado(LAT, LON, 10, -5))], [quadrado(LAT, LON, 50, -25)]);
    const ok = await comRede((url) => (url === '/api/rio-acre' ? { estado: 'ok', nivel: { metros: 9.4 } } : dados), () => A.consultarPonto(LAT, LON));
    assert.match(texto(ok.resultado), /faltam 5,65 m/);
    // o ponto marcado não sai do aparelho
    assert.deepEqual([...falha.pedidos, ...ok.pedidos].sort(), ['/api/alagamento/dados', '/api/alagamento/dados', '/api/rio-acre', '/api/rio-acre']);
});

// ─── Cópia no servidor: atualização e entrega ───────────────────────────────

const preparar = (feicoesIniciais) => {
    const pasta = fs.mkdtempSync(path.join(os.tmpdir(), 'alagamento-'));
    const inicial = path.join(pasta, 'inicial.json.gz');
    const atualizado = path.join(pasta, 'novo', 'atual.json.gz');
    const anel = quadrado(LAT, LON, 10);
    fs.writeFileSync(inicial, zlib.gzipSync(JSON.stringify(pacoteDe(feicoesIniciais || [feicao('15,05', anel)], [anel]))));
    return { inicial, atualizado, anel };
};

// RBGeo de mentira; "muda" troca respostas específicas
const rbgeo = (anel, { edicao = 10, feicoes = [feicao('14,05', anel)], total, muda } = {}) => {
    const pedidos = [];
    const buscar = async (url) => {
        const u = new URL(url);
        pedidos.push(u);
        let corpo;
        if (!u.pathname.endsWith('/query')) corpo = { editingInfo: { lastEditDate: edicao } };
        else if (u.searchParams.get('returnCountOnly')) corpo = { count: total ?? feicoes.length };
        else if (u.pathname.includes('EDIFICACAO')) {
            const inicio = Number(u.searchParams.get('resultOffset'));
            corpo = { features: feicoes.slice(inicio, inicio + 1) };
        } else corpo = { features: [{ geometry: { rings: [anel] } }] };
        return { ok: true, status: 200, json: async () => muda?.(u) ?? corpo };
    };
    return { buscar, pedidos };
};

const servico = (arq, buscar, avisos = []) => new AlagamentoDataService({
    arquivoInicial: arq.inicial, arquivoAtualizado: arq.atualizado, fetch: buscar, pausaMs: 0,
    log: { log() {}, warn: (m) => avisos.push(m) }
});

test('sem mudança na data de edição, não baixa nada além dos dois metadados', async () => {
    const arq = preparar();
    const falso = rbgeo(arq.anel);
    const buscar = async (url) => {
        const res = await falso.buscar(url);
        return { ...res, json: async () => ({ editingInfo: { lastEditDate: new URL(url).pathname.includes('EDIFICACAO') ? 1 : 2 } }) };
    };
    assert.equal(await servico(arq, buscar).atualizar(), 'sem-mudanca');
    assert.equal(falso.pedidos.length, 2);
    assert.ok(!fs.existsSync(arq.atualizado));
});

test('quando as camadas mudam, baixa por páginas, grava e passa a usar a cópia nova', async () => {
    const arq = preparar();
    const falso = rbgeo(arq.anel, { feicoes: [feicao('14,05', arq.anel), feicao('16,05 m', quadrado(LAT, LON, 10, 100))] });
    const s = servico(arq, falso.buscar);
    assert.equal(await s.atualizar(), 'atualizada');
    assert.equal(s.copia().pacote.cotas.length, 2);
    assert.equal(servico(arq, falso.buscar).copia().pacote.cotas.length, 2, 'a cópia gravada vale depois de reiniciar');
    for (const u of falso.pedidos) assert.doesNotMatch(u.pathname, /applyEdits|addFeatures|updateFeatures|deleteFeatures/);
});

test('qualquer falha mantém a cópia anterior e avisa uma vez só', async () => {
    const anel = quadrado(LAT, LON, 10);
    const casos = {
        'conexão derrubada': async () => { throw new Error('ECONNRESET'); },
        'HTTP 500': async () => ({ ok: false, status: 500 }),
        'erro com HTTP 200': rbgeo(anel, { muda: () => ({ error: { code: 500, message: 'x' } }) }).buscar,
        'download incompleto': rbgeo(anel, { total: 5 }).buscar,
        'cota ilegível': rbgeo(anel, { feicoes: [feicao('??', anel)] }).buscar,
        'mancha vazia': rbgeo(anel, { muda: (u) => (u.pathname.includes('INUNDA') && u.searchParams.get('returnGeometry') ? { features: [] } : undefined) }).buscar,
        'cópia muito menor': rbgeo(anel).buscar
    };
    for (const [nome, buscar] of Object.entries(casos)) {
        const muitas = nome === 'cópia muito menor' ? [0, 100, 200].map(d => feicao('15,05', quadrado(LAT, LON, 10, d))) : undefined;
        const arq = preparar(muitas);
        const avisos = [];
        const s = servico(arq, buscar, avisos);
        const antes = s.copia().etag;
        assert.equal(await s.atualizar(), 'falhou', nome);
        assert.equal(await s.atualizar(), 'falhou', nome);
        assert.equal(s.copia().etag, antes, nome);
        assert.ok(!fs.existsSync(arq.atualizado), nome);
        assert.equal(avisos.length, 1, nome);
    }
});

test('arquivo atualizado estragado não derruba a cópia do repositório', () => {
    const arq = preparar();
    fs.mkdirSync(path.dirname(arq.atualizado), { recursive: true });
    fs.writeFileSync(arq.atualizado, 'lixo');
    assert.equal(servico(arq).copia().pacote.cotas.length, 1);
});

test('a entrega usa gzip quando o navegador aceita', () => {
    const arq = preparar();
    const pedir = (headers) => {
        const res = { h: {}, setHeader(k, v) { this.h[k] = v; }, send(b) { this.corpo = b; }, status() { return this; }, json() {} };
        servico(arq).responder({ headers }, res);
        return res;
    };
    const comGzip = pedir({ 'accept-encoding': 'gzip, br' });
    assert.equal(comGzip.h['Content-Encoding'], 'gzip');
    assert.equal(JSON.parse(zlib.gunzipSync(comGzip.corpo)).versao, 1);
    assert.equal(JSON.parse(pedir({}).corpo).versao, 1);
});

// ─── Página e cabeçalhos ────────────────────────────────────────────────────

test('/minha-casa tem o mapa com os avisos, a cheia de 2024 com fontes, e carrega o script depois do Leaflet', () => {
    const html = ler('public', 'minha-casa.html');
    const i = html.indexOf('id="alagamento"');
    const secao = html.slice(i, html.indexOf('</section>', i));
    assert.match(secao, /A enchente chega na minha casa\?/);
    assert.match(secao, /não uma previsão oficial/);
    assert.match(secao, /não são enviados/);
    assert.match(secao, /cópia dos dados do RBGeo/);
    assert.match(secao, /tel:199/);
    assert.match(secao, /não quer dizer que o local é seguro/);
    assert.match(secao, /id="alagamento-painel" class="hidden"/);
    assert.match(html, /<body[^>]*data-abrir-mapa/);
    assert.match(html, /17,89 m em 6 de março/);
    assert.match(html, /agazetadoacre\.com/);
    assert.match(html, /leaflet\.js[\s\S]*rio-alagamento\.js/);
    assert.match(ler('server.js'), /app\.get\('\/minha-casa'/);
});

test('/rio chama a página do mapa, sem carregar o mapa de alagamento nem abas', () => {
    const html = ler('public', 'rio.html');
    assert.ok(html.indexOf('href="/minha-casa"') > 0 && html.indexOf('href="/minha-casa"') < html.indexOf('id="rio-nivel-grande"'));
    assert.doesNotMatch(html, /rio-alagamento\.js|data-painel|rio-abas/);
});

test('o satélite não pede à Esri zoom sem imagem em Rio Branco', () => {
    assert.match(ler('public', 'script', 'rio-alagamento.js'), /maxNativeZoom: 17/);
});

test('geolocalização é liberada só em /minha-casa', () => {
    for (const p of ['/minha-casa', '/minha-casa/', '/MINHA-CASA']) assert.match(permissionsPolicy(p), /geolocation=\(self\)/);
    for (const p of ['/', '/mapa', '/rio', '/minha-casa/outra', '/rio-acre', '/api/rio-acre']) {
        assert.match(permissionsPolicy(p), /geolocation=\(\)/);
    }
    assert.match(ler('server.js'), /setHeader\('Permissions-Policy', permissionsPolicy\(req\.path\)\)/);
});

test('simulação: só entram as cotas até o nível escolhido; desligada, entram todas', () => {
    const casas = [{ cota: 14.05 }, { cota: 15.05 }, { cota: 18.55 }];
    assert.deepEqual(A.alcancadas(casas, 15.05).map(p => p.cota), [14.05, 15.05]);
    assert.deepEqual(A.alcancadas(casas, 14), []);
    assert.equal(A.alcancadas(casas, null).length, 3);
});

test('/rio tem o guia: cada link e cada passo aponta para um item que existe na página', () => {
    const html = ler('public', 'rio.html');
    const guia = html.slice(html.indexOf('id="guia-rio"'), html.indexOf('</details>', html.indexOf('id="guia-rio"')));
    const tour = ler('public', 'script', 'tour.js');
    const passos = tour.slice(tour.indexOf("pathname.includes('/rio')"), tour.indexOf('Página de Timelapses'));
    const alvos = [...guia.matchAll(/href="#([\w-]+)"/g), ...passos.matchAll(/element: '#([\w-]+)'/g)].map(m => m[1]);
    assert.ok(alvos.length >= 14);
    for (const id of alvos) assert.ok(html.includes(`id="${id}"`), id);
    assert.match(html, /id="start-tour-btn"/);
    assert.match(html, /driver\.js\.iife\.js/);
});


test('simulação: situa o nível em relação ao começo, ao pico de 2024 e ao recorde de 2015', () => {
    assert.match(A.descreverNivel(14.05), /primeiras casas/);
    assert.match(A.descreverNivel(17.55), /0,34 m abaixo do pico de 2024/);
    assert.match(A.descreverNivel(18.05), /Acima do pico de 2024/);
    assert.match(A.descreverNivel(18.55), /Acima do recorde de 2015/);
});
