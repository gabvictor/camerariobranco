// Cópia local das camadas de cheia do RBGeo usada pelo mapa de /rio.
//
// Há uma cópia inicial no repositório (public/dados/). De tempos em tempos o servidor pergunta ao RBGeo
// se as camadas mudaram e, só nesse caso, baixa tudo de novo. Qualquer falha ou resposta estranha
// mantém a cópia que já existe. Apenas consultas de leitura.
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const { lerCota } = require('../../../public/script/rio-alagamento.js');

const RBGEO = 'https://rbgeo.riobranco.ac.gov.br/server/rest/services/Hosted/';
const CAMADA_COTAS = RBGEO + 'EDIFICACAO_POR_COTA_REV1/FeatureServer/0';
const CAMADA_MANCHA = RBGEO + encodeURIComponent('INUNDAÇÃO_2024') + '/FeatureServer/0';

const ESCALA = 2;            // coordenadas Web Mercator guardadas em passos de 0,5 m
const POR_PAGINA = 2000;
const HORA = 60 * 60 * 1000;
const MINIMO_COTAS = 0.8;    // cópia nova com muito menos dados que a atual é tratada como defeito
const MINIMO_MANCHA = 0.5;
const IDADE_SEM_DATA_DE_EDICAO = 30 * 24 * HORA;

// Cada vértice é guardado como a diferença para o anterior: o arquivo fica várias vezes menor.
function codificarAneis(aneis) {
    let px = 0;
    let py = 0;
    return aneis.map(anel => anel.flatMap(([x, y]) => {
        const qx = Math.round(x * ESCALA);
        const qy = Math.round(y * ESCALA);
        const passo = [qx - px, qy - py];
        px = qx;
        py = qy;
        return passo;
    }));
}

/** Junta polígonos idênticos de réguas diferentes, ficando com a menor cota. */
function criarAcumuladorDeCotas() {
    const poligonos = new Map();
    return {
        adicionar(feicoes) {
            for (const f of feicoes) {
                if (!f.geometry?.rings?.length) continue; // a camada tem alguns registros sem desenho
                const cota = lerCota(f.attributes?.regua);
                if (cota === null) throw new Error(`cota ilegível: ${JSON.stringify(f.attributes?.regua)}`);
                const aneis = codificarAneis(f.geometry.rings);
                const chave = JSON.stringify(aneis);
                const atual = poligonos.get(chave);
                if (!atual || cota < atual[0]) poligonos.set(chave, [cota, aneis]);
            }
        },
        lista: () => [...poligonos.values()]
    };
}

const montarPacote = ({ cotas, aneisMancha, baixadoEm, edicao }) => ({
    versao: 1,
    fonte: 'RBGeo, geoportal da Prefeitura de Rio Branco',
    baixadoEm,
    edicao,
    escala: ESCALA,
    cotas,
    mancha: codificarAneis(aneisMancha)
});

const pacoteValido = (p) => p?.versao === 1 && Number.isFinite(Date.parse(p.baixadoEm))
    && Array.isArray(p.cotas) && p.cotas.length > 0
    && Array.isArray(p.mancha) && p.mancha.length > 0;

const vertices = (aneis) => aneis.reduce((soma, anel) => soma + anel.length / 2, 0);

class AlagamentoDataService {
    constructor({ arquivoInicial, arquivoAtualizado, fetch: buscar, pausaMs = 3000, intervaloMs = 24 * HORA, repetirMs = 6 * HORA, agora = () => Date.now(), log = console } = {}) {
        this._arquivoInicial = arquivoInicial;
        this._arquivoAtualizado = arquivoAtualizado;
        this._fetch = buscar || ((...a) => fetch(...a));
        this._pausaMs = pausaMs;
        this._intervaloMs = intervaloMs;
        this._repetirMs = repetirMs;
        this._agora = agora;
        this._log = log;
        this._atual = undefined;
        this._emAndamento = null;
        this._falhando = false;
        this._timer = null;
    }

    _ler(arquivo) {
        try {
            const gz = fs.readFileSync(arquivo);
            const pacote = JSON.parse(zlib.gunzipSync(gz).toString('utf8'));
            return pacoteValido(pacote) ? this._embalar(pacote, gz) : null;
        } catch (e) {
            if (e.code !== 'ENOENT') this._log.warn(`[ALAGAMENTO] Cópia ilegível em ${arquivo}: ${e.message}`);
            return null;
        }
    }

    _embalar(pacote, gz) {
        return { pacote, gz, etag: `"${crypto.createHash('sha1').update(gz).digest('hex')}"` };
    }

    /** A cópia mais nova entre a que veio com o código e a baixada pelo servidor. */
    copia() {
        if (this._atual === undefined) {
            const candidatas = [this._ler(this._arquivoAtualizado), this._ler(this._arquivoInicial)].filter(Boolean);
            candidatas.sort((a, b) => Date.parse(b.pacote.baixadoEm) - Date.parse(a.pacote.baixadoEm));
            this._atual = candidatas[0] || null;
        }
        return this._atual;
    }

    /** GET /api/alagamento/dados */
    responder(req, res) {
        const copia = this.copia();
        if (!copia) return res.status(503).json({ error: 'Os dados de cheia não estão disponíveis.' });
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.setHeader('Cache-Control', 'no-cache');
        res.setHeader('Vary', 'Accept-Encoding');
        res.setHeader('ETag', copia.etag);
        if (/\bgzip\b/.test(req.headers['accept-encoding'] || '')) {
            res.setHeader('Content-Encoding', 'gzip');
            return res.send(copia.gz);
        }
        return res.send(zlib.gunzipSync(copia.gz));
    }

    async _pedir(url, parametros) {
        const res = await this._fetch(`${url}?${new URLSearchParams({ f: 'json', ...parametros })}`, { signal: AbortSignal.timeout(60000) });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const json = await res.json();
        if (!json || json.error) throw new Error(`RBGeo: ${json?.error?.message || 'resposta vazia'}`); // erro pode vir com HTTP 200
        if (this._pausaMs) await new Promise(ok => setTimeout(ok, this._pausaMs));
        return json;
    }

    async _baixar() {
        const atual = this.copia()?.pacote;
        const edicao = {
            cotas: (await this._pedir(CAMADA_COTAS, {})).editingInfo?.lastEditDate ?? null,
            mancha: (await this._pedir(CAMADA_MANCHA, {})).editingInfo?.lastEditDate ?? null
        };
        if (atual) {
            const temData = edicao.cotas !== null && edicao.mancha !== null;
            const igual = temData
                ? edicao.cotas === atual.edicao?.cotas && edicao.mancha === atual.edicao?.mancha
                : this._agora() - Date.parse(atual.baixadoEm) < IDADE_SEM_DATA_DE_EDICAO;
            if (igual) return 'sem-mudanca';
        }

        const { count: total } = await this._pedir(`${CAMADA_COTAS}/query`, { where: '1=1', returnCountOnly: 'true' });
        if (!Number.isInteger(total) || total <= 0) throw new Error('contagem de cotas inválida');

        const geometria = { where: '1=1', returnGeometry: 'true', outSR: '3857', geometryPrecision: '2' };
        const acumulador = criarAcumuladorDeCotas();
        let recebidos = 0;
        while (recebidos < total) {
            const { features } = await this._pedir(`${CAMADA_COTAS}/query`, {
                ...geometria, outFields: 'fid,regua', orderByFields: 'fid',
                resultOffset: String(recebidos), resultRecordCount: String(POR_PAGINA)
            });
            if (!features?.length) throw new Error(`download incompleto: ${recebidos} de ${total}`);
            acumulador.adicionar(features);
            recebidos += features.length;
        }
        if (recebidos !== total) throw new Error(`download inconsistente: ${recebidos} de ${total}`);

        const mancha = await this._pedir(`${CAMADA_MANCHA}/query`, { ...geometria, outFields: 'fid' });
        if (mancha.exceededTransferLimit) throw new Error('mancha incompleta');
        const aneisMancha = (mancha.features || []).flatMap(f => f.geometry?.rings || []);

        const pacote = montarPacote({ cotas: acumulador.lista(), aneisMancha, baixadoEm: new Date(this._agora()).toISOString(), edicao });
        if (!pacoteValido(pacote)) throw new Error('o RBGeo devolveu camadas vazias');
        if (atual && (pacote.cotas.length < atual.cotas.length * MINIMO_COTAS || vertices(pacote.mancha) < vertices(atual.mancha) * MINIMO_MANCHA)) {
            throw new Error(`cópia nova muito menor que a atual (${pacote.cotas.length} contra ${atual.cotas.length} polígonos de cota)`);
        }
        this._gravar(pacote);
        return 'atualizada';
    }

    _gravar(pacote) {
        const gz = zlib.gzipSync(JSON.stringify(pacote), { level: 9 });
        fs.mkdirSync(path.dirname(this._arquivoAtualizado), { recursive: true });
        const temporario = `${this._arquivoAtualizado}.tmp`;
        fs.writeFileSync(temporario, gz);
        fs.renameSync(temporario, this._arquivoAtualizado); // troca de uma vez: nunca fica arquivo pela metade
        this._atual = this._embalar(pacote, gz);
    }

    /** Nunca lança: devolve 'atualizada', 'sem-mudanca' ou 'falhou' (a cópia anterior continua valendo). */
    atualizar() {
        if (!this._emAndamento) {
            this._emAndamento = this._baixar()
                .then((resultado) => {
                    this._falhando = false;
                    if (resultado === 'atualizada') this._log.log(`[ALAGAMENTO] Cópia dos dados do RBGeo atualizada (${this._atual.pacote.cotas.length} polígonos de cota).`);
                    return resultado;
                })
                .catch((e) => {
                    // Avisa uma vez só enquanto a falha persistir
                    if (!this._falhando) this._log.warn(`[ALAGAMENTO] Não foi possível atualizar a cópia do RBGeo; segue a anterior. Motivo: ${e.cause?.code || e.message}`);
                    this._falhando = true;
                    return 'falhou';
                })
                .finally(() => { this._emAndamento = null; });
        }
        return this._emAndamento;
    }

    iniciar(atrasoInicialMs = 5 * 60 * 1000) {
        const agendar = (ms) => {
            this._timer = setTimeout(async () => {
                const resultado = await this.atualizar();
                if (this._timer) agendar(resultado === 'falhou' ? this._repetirMs : this._intervaloMs);
            }, ms);
            this._timer.unref?.();
        };
        this.parar();
        agendar(atrasoInicialMs);
    }

    parar() {
        clearTimeout(this._timer);
        this._timer = null;
    }
}

module.exports = { AlagamentoDataService, codificarAneis, criarAcumuladorDeCotas, montarPacote };
