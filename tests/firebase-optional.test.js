const test = require('node:test');
const assert = require('node:assert/strict');
const FirebaseCameraRepository = require('../src/infrastructure/database/FirebaseCameraRepository');

// Sem serviceAccountKey.json, o "db" ainda existe (é um app Firebase de mentira — veja
// src/config/firebaseAdmin.js), mas qualquer chamada de rede rejeita. O repositório não pode
// deixar essa rejeição subir: isso travaria o bootstrap() do server.js (tests/rio-service.test.js
// e outros não cobrem este arquivo, que fica fora do fluxo normal de RioAcreService).

const dbQueBanco = (erro) => ({
    collection: () => ({ get: () => Promise.reject(erro) })
});

test('refresh() sem Firestore disponível não rejeita: avisa e devolve o cache (vazio na primeira vez)', async () => {
    const repo = new FirebaseCameraRepository(dbQueBanco(new Error('Could not load the default credentials.')));
    const resultado = await repo.refresh();
    assert.deepEqual(resultado, []);
});

test('refresh() que falhar de novo mantém o último cache válido, em vez de zerar', async () => {
    let chamadas = 0;
    const db = {
        collection: () => ({
            get: () => {
                chamadas++;
                if (chamadas === 1) {
                    return Promise.resolve({ empty: false, docs: [{ data: () => ({ codigo: '001334' }) }] });
                }
                return Promise.reject(new Error('Firestore fora do ar'));
            }
        })
    };
    const repo = new FirebaseCameraRepository(db);

    const primeira = await repo.refresh();
    assert.equal(primeira.length, 1);

    const segunda = await repo.refresh();
    assert.deepEqual(segunda, primeira, 'mantém o cache anterior em vez de apagar as câmeras já carregadas');
});
