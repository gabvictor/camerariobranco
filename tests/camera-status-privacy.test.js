// Regressão: /status-cameras (rota pública) não pode vazar o e-mail de quem editou a câmera.
const test = require('node:test');
const assert = require('node:assert/strict');
const CameraController = require('../src/presentation/http/controllers/CameraController');

const CAMERAS = [
    { codigo: '001334', nome: 'Passarela', level: 1, status: 'online', updatedBy: 'admin@exemplo.com', updatedAt: { _seconds: 1 } },
    { codigo: '001999', nome: 'Favorita de admin', level: 2, status: 'online', updatedBy: 'outro-admin@exemplo.com' }
];

function criarControlador() {
    const cache = { getAll: () => CAMERAS };
    const metrics = { topCameras: {} };
    const c = new CameraController(cache, metrics, {}, () => {});
    return c;
}

function resposta() {
    const r = { json(v) { r.corpo = v; return r; } };
    return r;
}

test('visitante comum (sem admin): nenhuma câmera traz updatedBy, e as de nível 2 nem aparecem', () => {
    const c = criarControlador();
    const r = resposta();
    c.getStatuses({ userIsAdmin: false }, r);
    assert.equal(r.corpo.length, 1); // só a de level 1 (pública)
    for (const cam of r.corpo) {
        assert.ok(!('updatedBy' in cam), `câmera ${cam.codigo} ainda tem updatedBy`);
    }
    assert.equal(r.corpo[0].codigo, '001334');
    assert.equal(r.corpo[0].nome, 'Passarela'); // o resto dos dados continua normal
});

test('painel administrativo continua recebendo updatedBy (uso interno)', () => {
    const c = criarControlador();
    const r = resposta();
    c.getStatuses({ userIsAdmin: true }, r);
    assert.equal(r.corpo.length, 2);
    assert.equal(r.corpo.find((x) => x.codigo === '001334').updatedBy, 'admin@exemplo.com');
});
