const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ler = (...p) => fs.readFileSync(path.join(__dirname, '..', ...p), 'utf8');

test('/rio carrega o Leaflet e tem o container do mapa de reserva, escondido por padrão, dentro do viewport da câmera', () => {
    const html = ler('public', 'rio.html');
    assert.match(html, /leaflet@1\.9\.4\/dist\/leaflet\.css/);
    assert.match(html, /leaflet@1\.9\.4\/dist\/leaflet\.js/);
    assert.match(html, /<script[^>]*leaflet\.js[^>]*>[\s\S]{0,400}<script type="module" src="\/script\/rio-script\.js/);

    const m = html.match(/id="hero-rio-map-fallback" style="display:none"[^>]*>[\s\S]*?<div id="hero-rio-map"/);
    assert.ok(m, 'o container do mapa existe, começa escondido e contém a div do Leaflet');

    // está dentro do viewport da câmera, depois do feed e antes de fechar esse bloco
    const iFeed = html.indexOf('id="hero-camera-feed"');
    const iMap = html.indexOf('id="hero-rio-map-fallback"');
    const iThumb = html.indexOf('id="hero-camera-secondary-thumb"');
    assert.ok(iFeed > 0 && iFeed < iMap && iMap < iThumb, 'o fallback fica dentro do viewport, antes da miniatura secundária');
});

test('o mapa de reserva está dentro do data-cb-hide, então some junto com as câmeras durante o bloqueio por investigação', () => {
    const html = ler('public', 'rio.html');
    const iHide = html.indexOf('data-cb-hide');
    const iMap = html.indexOf('id="hero-rio-map-fallback"');
    const iEndHide = html.indexOf('hero-camera-secondary-thumb');
    assert.ok(iHide > 0 && iHide < iMap && iMap < iEndHide);
});

test('rio-script.js centra o mapa na coordenada pedida, usa satélite (Esri World_Imagery) e uma boia que pisca (CSS)', () => {
    const js = ler('public', 'script', 'rio-script.js');
    assert.match(js, /RIO_BOIA_COORDS\s*=\s*\[-9\.97832916471767,\s*-67\.80769043656174\]/);
    assert.match(js, /World_Imagery\/MapServer\/tile/);
    assert.match(js, /rio-buoy-marker/);
    assert.match(js, /setView\(RIO_BOIA_COORDS/);

    const html = ler('public', 'rio.html');
    assert.match(html, /@keyframes rio-buoy-blink/);
    assert.match(html, /\.rio-buoy-marker\s*\{[^}]*animation:\s*rio-buoy-blink/s);
});

test('o mapa só aparece quando as DUAS câmeras do rio estão offline, e some de novo quando alguma volta', () => {
    const js = ler('public', 'script', 'rio-script.js');
    assert.match(js, /mapFallback\.setVisible\(!isCurrentOnline && !isOtherOnline\)/);
    // a função de visibilidade alterna o display do container e só monta o mapa (ensureMap) quando precisa mostrar
    assert.match(js, /container\.style\.display = show \? 'block' : 'none'/);
    assert.match(js, /if \(show\) \{\s*ensureMap\(\);/);
});
