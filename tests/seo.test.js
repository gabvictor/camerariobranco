const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ler = (...p) => fs.readFileSync(path.join(__dirname, '..', ...p), 'utf8');

test('/rio: título e descrição cobrem a busca por "nível do rio hoje", com Twitter Card completo', () => {
    const html = ler('public', 'rio.html');
    assert.match(html, /<title>Nível do Rio Acre Hoje em Rio Branco \| Câmera ao Vivo - CamRB<\/title>/);
    assert.match(html, /name="description"\s+content="Nível do Rio Acre em tempo real em Rio Branco[^"]*"/);
    assert.match(html, /property="og:locale" content="pt_BR"/);
    assert.match(html, /property="twitter:card" content="summary_large_image"/);
    assert.match(html, /property="twitter:title" content="Nível do Rio Acre Hoje em Rio Branco \| CamRB"/);
    assert.match(html, /name="twitter:image:alt"/);
});

test('/rio: dados estruturados válidos com WebPage, BreadcrumbList e FAQPage (mesmas perguntas que aparecem na tela)', () => {
    const html = ler('public', 'rio.html');
    const m = html.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/);
    assert.ok(m, 'tem um bloco de JSON-LD');
    const data = JSON.parse(m[1]); // explode se o JSON estiver quebrado
    const tipos = data['@graph'].map((n) => n['@type']);
    assert.deepEqual(tipos, ['WebPage', 'BreadcrumbList', 'FAQPage']);

    const webpage = data['@graph'][0];
    assert.equal(webpage.isPartOf['@id'], 'https://camerasriobranco.com.br/#website'); // liga no WebSite da home

    const faq = data['@graph'][2];
    assert.equal(faq.mainEntity.length, 4);
    for (const q of faq.mainEntity) {
        assert.ok(html.includes(q.name), `a pergunta "${q.name}" também deveria estar visível na página`);
    }
});

test('o visitante vê as mesmas 4 perguntas do FAQPage, numa seção de verdade (não só no <head>)', () => {
    const html = ler('public', 'rio.html');
    assert.match(html, /id="rio-faq"/);
    assert.match(html, /Qual é o nível do Rio Acre em Rio Branco agora\?/);
    assert.match(html, /Tem câmera ao vivo do Rio Acre em Rio Branco\?/);
    assert.match(html, /O que significam as cotas de atenção, alerta e transbordamento do Rio Acre\?/);
    assert.match(html, /De onde vêm os dados do nível do rio mostrados no CamRB\?/);
});

for (const f of ['contato', 'novidades', 'timelapses']) {
    test(`${f}.html agora tem Twitter Card completo (og:locale incluso)`, () => {
        const html = ler('public', `${f}.html`);
        assert.match(html, /property="og:locale" content="pt_BR"/);
        assert.match(html, /property="twitter:card" content="summary_large_image"/);
        assert.match(html, /property="twitter:title"/);
        assert.match(html, /property="twitter:description"/);
        assert.match(html, /property="twitter:image"/);
    });
}

test('mapa.html tem um <h1> (sr-only: a página é o mapa em tela cheia) e og:locale', () => {
    const html = ler('public', 'mapa.html');
    assert.match(html, /<h1 class="sr-only">Mapa Interativo de Câmeras de Rio Branco<\/h1>/);
    assert.match(html, /property="og:locale" content="pt_BR"/);
});

test('metrics.html não é indexado (página técnica, sem conteúdo para buscador)', () => {
    const html = ler('public', 'metrics.html');
    assert.match(html, /name="robots" content="noindex, follow"/);
});

test('og:locale chegou nas páginas públicas que ainda não tinham', () => {
    for (const f of ['index', 'sobre', 'termos', 'patrocine', 'camera']) {
        assert.match(ler('public', `${f}.html`), /property="og:locale" content="pt_BR"/, `${f}.html`);
    }
    assert.match(ler('src', 'views', 'guias', 'guia.html'), /property="og:locale" content="pt_BR"/);
});

test('/camera/:code continua com título, canonical, JSON-LD (VideoObject + BreadcrumbList) por câmera, gerados no servidor', () => {
    const server = ler('server.js');
    const trecho = server.slice(server.indexOf('const serveCameraPage'), server.indexOf('const mjpegStreams'));
    assert.match(trecho, /const canonical = `\$\{baseUrl\}\/camera\/\$\{camera\.codigo\}`;/);
    assert.match(trecho, /'@type': 'VideoObject'/);
    assert.match(trecho, /'@type': 'BreadcrumbList'/);
});

test('imagens de compartilhamento: 1200×630, leves, e declaradas nas páginas', () => {
    for (const [pagina, img] of [['minha-casa', 'og-minha-casa.jpg'], ['rio', 'og-rio.jpg'], ['index', 'og-camrb.jpg'], ['sobre', 'og-camrb.jpg']]) {
        const html = ler('public', `${pagina}.html`);
        assert.ok(html.includes(`property="og:image" content="https://camerasriobranco.com.br/assets/${img}"`), pagina);
        assert.match(html, /property="og:image:width" content="1200"/);
        assert.equal((html.match(/property="og:image"/g) || []).length, 1, pagina);
        assert.ok(fs.statSync(path.join(__dirname, '..', 'public', 'assets', img)).size < 300 * 1024, img);
    }
});

test('/minha-casa tem dados estruturados válidos e está no sitemap com imagem', () => {
    const html = ler('public', 'minha-casa.html');
    const ld = JSON.parse(html.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/)[1]);
    assert.deepEqual(ld['@graph'].map((n) => n['@type']), ['WebPage', 'BreadcrumbList']);
    assert.match(ler('server.js'), /path: 'minha-casa'[^\n]*og-minha-casa\.jpg/);
});
