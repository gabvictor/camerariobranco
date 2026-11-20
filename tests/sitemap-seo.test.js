const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ler = (...p) => fs.readFileSync(path.join(__dirname, '..', ...p), 'utf8');

test('robots.txt não deixa indexar quadros de timelapse nem fotos de alerta guardadas, no bloco geral E no do Googlebot-Image', () => {
    const robots = ler('public', 'robots.txt');
    const inicioGeral = robots.search(/^User-agent: \*/m); // âncora no início da linha: não confunde com o texto do comentário
    const blocoImagem = robots.slice(robots.indexOf('User-agent: Googlebot-Image'), inicioGeral);
    const blocoGeral = robots.slice(inicioGeral);

    for (const bloco of [blocoImagem, blocoGeral]) {
        assert.match(bloco, /Disallow: \/timelapse\//);
        assert.match(bloco, /Disallow: \/uploads\/alertas\//);
    }
    // continua liberando as imagens das câmeras ao vivo (/proxy/camera) e os recursos estáticos
    assert.match(blocoImagem, /Allow: \/proxy\/camera\//);
    assert.match(robots, /Sitemap: https:\/\/camerasriobranco\.com\.br\/sitemap\.xml/);
});

test('o sitemap nunca oferece ao Google uma imagem de câmera morta (bloqueada ou offline)', () => {
    const server = ler('server.js');
    const trechoSitemap = server.slice(server.indexOf("app.get('/sitemap.xml'"), server.indexOf("</urlset>"));

    // calcula o bloqueio e o status antes de montar o xml, uma vez só
    assert.match(trechoSitemap, /const bloqueadas = camerasBloqueadas\(cameraCtrl\._siteConfig\);/);

    // a imagem do /rio é dinâmica (câmera do rio que estiver online agora), nunca fixa numa só câmera
    assert.match(trechoSitemap, /const imagemDoRio = !bloqueadas && \(estaOnline\('001334'\) \? .*: estaOnline\('001426'\) \? .*: null\);/);
    assert.doesNotMatch(trechoSitemap, /img: `\$\{baseUrl\}\/proxy\/camera\/001426`/, 'não pode voltar a apontar fixo para uma câmera que costuma estar offline');

    // cada câmera do grid só ganha <image:image> se o site não estiver bloqueado E ela estiver online
    assert.match(trechoSitemap, /if \(!bloqueadas && isOnline\) \{ \/\/ câmera bloqueada ou offline devolve 451\/404/);
});
