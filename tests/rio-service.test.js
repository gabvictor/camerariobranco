// Testes offline do RioAcreService (Node). Rodar: node --test tests/
const test = require('node:test');
const assert = require('node:assert/strict');
const RioAcreService = require('../src/infrastructure/services/RioAcreService');
const { DadosIndisponiveisError } = RioAcreService;

const pad = (n) => String(n).padStart(2, '0');
// Gera "YYYY-MM-DD HH:mm:ss" no relógio de Rio Branco (UTC-5) para um instante em ms
const rb = (ms) => {
    const d = new Date(ms - 5 * 3600 * 1000);
    return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:00`;
};
const serie = ({ horas = 30, inicio = 1.6, taxaH = 0, idadeMin = 10, status = 0 } = {}) => {
    const fim = Date.now() - idadeMin * 60000;
    const itens = [];
    for (let t = fim - horas * 3600000; t <= fim; t += 15 * 60000) {
        const h = (t - (fim - horas * 3600000)) / 3600000;
        itens.push({ Data_Hora_Medicao: rb(t), Cota_Adotada: Number((inicio + taxaH * h).toFixed(3)), Cota_Adotada_Status: status });
    }
    return itens;
};

function criar({ hw, legacy, credenciais = true } = {}) {
    const calls = { hw: 0, legacy: 0 };
    const hidro = {
        authService: { hasCredentials: () => credenciais },
        normalizeQuality: (c) => ({ 0: { codigo: 0, status: 'OK', confiavel: true }, 1: { codigo: 1, status: 'SUSPEITO', confiavel: false }, 2: { codigo: 2, status: 'RUIM', confiavel: false } }[Number(c)] || { codigo: -1, status: 'DESCONHECIDO', confiavel: true }),
        consultarSerieTelemetricaAdotada: async () => { calls.hw++; if (hw instanceof Error) throw hw; return hw; }
    };
    const svc = new RioAcreService({ hidroWebService: hidro });
    svc._readingsFromLegacy = async () => { calls.legacy++; if (legacy instanceof Error) throw legacy; return { readings: svc._cleanReadings(svc._parseHidroWebReadings(legacy)), fonte: 'WebService Legado (ANA)' }; };
    return { svc, calls };
}

test('HidroWeb tem prioridade e o legado nem é chamado', async () => {
    const { svc, calls } = criar({ hw: serie(), legacy: serie({ inicio: 5 }) });
    const n = await svc.getNivelRioAcre();
    assert.equal(n.fonte, 'HidroWebService (ANA)');
    assert.deepEqual(calls, { hw: 1, legacy: 0 });
    assert.equal(n.estado, 'ok');
});

test('cai para o legado quando a HidroWeb falha; pula HidroWeb sem credenciais', async () => {
    let r = criar({ hw: new Error('401'), legacy: serie() });
    assert.equal((await r.svc.getNivelRioAcre()).fonte, 'WebService Legado (ANA)');
    r = criar({ hw: serie(), legacy: serie(), credenciais: false });
    await r.svc.getNivelRioAcre();
    assert.equal(r.calls.hw, 0);
});

test('tudo falha sem cache: erro explícito, nunca valor inventado', async () => {
    const { svc } = criar({ hw: new Error('a'), legacy: new Error('b') });
    await assert.rejects(() => svc.getNivelRioAcre(), DadosIndisponiveisError);
    await assert.rejects(() => svc.getHistoricoRioAcre(7), DadosIndisponiveisError);
    await assert.rejects(() => svc.getPrevisaoRioAcre(), DadosIndisponiveisError);
});

test('tudo falha com cache: devolve a leitura REAL anterior marcada como desatualizada', async () => {
    const r = criar({ hw: serie(), legacy: new Error('x') });
    const ok = await r.svc.getNivelRioAcre();
    r.svc._lastFetchTime = 0; // expira o cache
    r.svc.hidroWebService.consultarSerieTelemetricaAdotada = async () => { throw new Error('caiu'); };
    const velho = await r.svc.getNivelRioAcre();
    assert.equal(velho.nivel.metros, ok.nivel.metros);
    assert.equal(velho.estado, 'desatualizado');
    assert.equal(velho.frescor.falhaAoAtualizar, true);
});

test('leitura antiga é marcada como desatualizada', async () => {
    const { svc } = criar({ hw: serie({ idadeMin: 300 }) });
    const n = await svc.getNivelRioAcre();
    assert.equal(n.frescor.desatualizado, true);
    assert.match(n.frescor.mensagem, /5 h/);
});

test('descarta qualidade RUIM; chuva ausente vira null (não "0,0 mm"); cm viram m', async () => {
    const itens = [
        { Data_Hora_Medicao: rb(Date.now() - 20 * 60000), Cota_Adotada: 176, Cota_Adotada_Status: 0 },
        { Data_Hora_Medicao: rb(Date.now() - 5 * 60000), Cota_Adotada: 9.99, Cota_Adotada_Status: 2 }
    ];
    const { svc } = criar({ hw: itens });
    const n = await svc.getNivelRioAcre();
    assert.equal(n.nivel.metros, 1.76);
    assert.equal(n.chuva, null);
});

test('datas sem fuso usam ANA_DATA_UTC_OFFSET (padrão -05:00)', () => {
    const { svc } = criar({});
    assert.equal(svc._parseDateToLocal('2026-10-23 14:00:00').toISOString(), '2026-10-23T19:00:00.000Z');
    assert.equal(svc._parseDateToLocal('2026-10-23T14:00:00.0Z').toISOString(), '2026-10-23T14:00:00.000Z');
    svc.dataUtcOffset = '-03:00';
    assert.equal(svc._parseDateToLocal('23/10/2026 14:00').toISOString(), '2026-10-23T17:00:00.000Z');
    assert.equal(svc._parseDateToLocal('lixo'), null);
});

test('XML legado fora de ordem: usa a leitura mais recente', () => {
    const { svc } = criar({});
    const xml = `<a><DadosHidrometereologicos><DataHora>2026-10-23 08:00:00</DataHora><Nivel>1,70</Nivel></DadosHidrometereologicos>
      <DadosHidrometereologicos><DataHora>2026-10-23 12:00:00</DataHora><Nivel>176</Nivel></DadosHidrometereologicos>
      <DadosHidrometereologicos><DataHora>2026-10-23 10:00:00</DataHora><Nivel></Nivel></DadosHidrometereologicos></a>`;
    const rs = svc._cleanReadings(svc._parseLegacyXml(xml));
    assert.equal(rs.length, 2);
    assert.equal(svc._buildNivel(rs, 'x').nivel.metros, 1.76);
});

test('histórico: estrutura esperada pelo front-end', async () => {
    const { svc } = criar({ hw: serie({ horas: 72, taxaH: 0.01 }) });
    const h = await svc.getHistoricoRioAcre(30);
    assert.ok(h.leituras24h.length <= 25 && h.pontos.length >= 3);
    for (const k of ['estatisticas', 'estatisticas24h', 'cotasReferencia', 'frescor', 'fonte']) assert.ok(k in h, k);
    for (const k of ['data', 'diaSemana', 'nivel', 'min', 'max', 'variacaoDia', 'status', 'isHoje']) assert.ok(k in h.pontos[0], k);
});

test('previsão: alta gera "Elevação"; sem % de risco nem afirmações sobre montante', async () => {
    const { svc } = criar({ hw: serie({ taxaH: 0.02 }) });
    const p = await svc.getPrevisaoRioAcre();
    assert.equal(p.disponivel, true);
    assert.equal(p.direcaoPrevisao, 'Elevação');
    assert.ok(p.projecoes['24h'].nivel > p.nivelAtual);
    const txt = (p.riscoInundacao + p.diagnostico + p.aviso).toLowerCase();
    assert.ok(!p.riscoInundacao.includes('%'));
    assert.ok(!txt.includes('probabilidade') && !txt.includes('nula'));
    assert.ok(txt.includes('199'));
});

test('previsão indisponível com dado velho ou escasso', async () => {
    let p = await criar({ hw: serie({ idadeMin: 360 }) }).svc.getPrevisaoRioAcre();
    assert.equal(p.disponivel, false);
    p = await criar({ hw: serie({ horas: 2 }) }).svc.getPrevisaoRioAcre();
    assert.equal(p.disponivel, false);
});

// ─── Histórico de mais de 30 dias: a HidroWeb só devolve 30 dias por chamada, então o serviço busca
// várias janelas de 30 dias (uma por "Data de Busca"), encostadas umas nas outras ────────────────────
const rbItem = (ms, nivel) => ({ Data_Hora_Medicao: rb(ms), Cota_Adotada: nivel, Cota_Adotada_Status: 0 });

/** Simula a HidroWeb: cada janela de 30 dias devolve leituras próprias, a partir de `dataBusca` (ou "hoje" na 1ª). */
function hidroPaginado({ diasTotais = 120, falhaNaJanela = null } = {}) {
    const hoje = Date.now();
    const chamadas = [];
    const hidro = {
        authService: { hasCredentials: () => true },
        normalizeQuality: (c) => ({ 0: { codigo: 0, status: 'OK', confiavel: true } }[Number(c)] || { codigo: -1, status: 'DESCONHECIDO', confiavel: true }),
        consultarSerieTelemetricaAdotada: async (opts) => {
            const janela = opts.dataBusca ? Math.round((hoje - new Date(opts.dataBusca + 'T12:00:00Z').getTime()) / (30 * 86400000)) : 0;
            chamadas.push({ janela, dataBusca: opts.dataBusca, rangeIntervalo: opts.rangeIntervalo });
            if (falhaNaJanela === janela) throw new Error(`janela ${janela} fora do ar`);
            const fim = hoje - janela * 30 * 86400000;
            if (fim < hoje - diasTotais * 86400000) return []; // não há dado tão antigo
            const itens = [];
            for (let t = fim - 29 * 86400000; t <= fim; t += 6 * 3600000) itens.push(rbItem(t, 1.5 + janela * 0.1));
            return itens;
        }
    };
    const svc = new RioAcreService({ hidroWebService: hidro });
    return { svc, chamadas };
}

test('histórico de 90 dias: busca 3 janelas de 30 dias (a 1ª sem "Data de Busca", as outras 30 e 60 dias mais velhas) e junta tudo', async () => {
    const { svc, chamadas } = hidroPaginado({ diasTotais: 120 });
    const r = await svc._readingsFromHidroWeb(90);
    assert.equal(chamadas.length, 3);
    assert.equal(chamadas[0].dataBusca, undefined); // janela mais recente: sem data, pega os últimos 30 dias
    assert.deepEqual(chamadas.map((c) => c.janela).sort(), [0, 1, 2]);
    assert.ok(chamadas.every((c) => c.rangeIntervalo === 'DIAS_30'));
    // ~90 dias de leituras reais, sem duplicar (readings vêm de _cleanReadings, por timestamp)
    const dias = new Set(r.readings.map((x) => x.dayKey));
    assert.ok(dias.size >= 85 && dias.size <= 91, `esperado ~90 dias distintos, veio ${dias.size}`);
    assert.equal(r.fonte, 'HidroWebService (ANA)');
});

test('1 ano (365 dias) é tetado em 13 janelas (~390 dias), não em 13 chamadas por dia pedido', async () => {
    const { svc, chamadas } = hidroPaginado({ diasTotais: 400 });
    await svc._readingsFromHidroWeb(365);
    assert.equal(chamadas.length, 13);
});

test('até 30 dias continua em UMA chamada só (sem paginar à toa)', async () => {
    const { svc, chamadas } = hidroPaginado({});
    await svc._readingsFromHidroWeb(30);
    assert.equal(chamadas.length, 1);
    assert.equal(chamadas[0].rangeIntervalo, 'DIAS_30');
});

test('as janelas de mais de 30 dias são buscadas UMA DE CADA VEZ, nunca em paralelo (a conta da ANA é uma só)', async () => {
    // Regressão: buscar as 13 janelas em paralelo (Promise.all) já derrubou o token da ANA em produção,
    // afetando até a leitura do nível atual. Nunca mais de 1 chamada em voo ao mesmo tempo.
    let emVoo = 0, maxEmVoo = 0;
    const hidro = {
        authService: { hasCredentials: () => true },
        normalizeQuality: () => ({ codigo: 0, status: 'OK', confiavel: true }),
        consultarSerieTelemetricaAdotada: async () => {
            emVoo++; maxEmVoo = Math.max(maxEmVoo, emVoo);
            await new Promise((r) => setTimeout(r, 5));
            emVoo--;
            return [];
        }
    };
    const svc = new RioAcreService({ hidroWebService: hidro });
    await assert.rejects(() => svc._readingsFromHidroWeb(365)); // sem leituras: rejeita, mas o que importa aqui é a concorrência
    assert.equal(maxEmVoo, 1, `chegou a ${maxEmVoo} chamadas simultâneas; deveria ser sempre 1`);
});

test('histórico de mais de 30 dias tem orçamento de tempo: com a ANA lenta, para de pedir mais janelas e devolve o que já tem', async () => {
    let chamadas = 0;
    const hidro = {
        authService: { hasCredentials: () => true },
        normalizeQuality: (c) => ({ 0: { codigo: 0, status: 'OK', confiavel: true } }[Number(c)] || { codigo: -1, status: 'DESCONHECIDO', confiavel: true }),
        consultarSerieTelemetricaAdotada: async () => {
            chamadas++;
            await new Promise((r) => setTimeout(r, 30)); // cada janela "demora" 30ms
            return serie({ horas: 30 * 24, taxaH: 0 }); // qualquer janela sozinha já tem leitura válida
        }
    };
    // Orçamento de 50ms: dá para a 1ª janela (não conta no orçamento) e mais uma, mas não as 13
    const svc = new RioAcreService({ hidroWebService: hidro, orcamentoHistoricoLongoMs: 50 });
    const r = await svc._readingsFromHidroWeb(365);
    assert.ok(chamadas >= 1 && chamadas < 13, `esperado parar antes das 13 janelas por tempo, fez ${chamadas}`);
    assert.ok(r.readings.length > 0, 'mesmo parando cedo, devolve o que já tinha coletado');
});

test('uma janela fora do ar não derruba as outras: o histórico sai, só um pouco mais curto', async () => {
    const { svc, chamadas } = hidroPaginado({ diasTotais: 120, falhaNaJanela: 1 });
    const r = await svc._readingsFromHidroWeb(90);
    assert.equal(chamadas.length, 3);
    assert.ok(r.readings.length > 0, 'as janelas 0 e 2 ainda renderam leituras');
});

test('histórico de 90 dias: só falha de verdade se NENHUMA janela trouxer leitura', async () => {
    const svc = new RioAcreService({
        hidroWebService: {
            authService: { hasCredentials: () => true },
            normalizeQuality: () => ({ codigo: 0, status: 'OK', confiavel: true }),
            consultarSerieTelemetricaAdotada: async () => { throw new Error('ANA fora do ar'); }
        }
    });
    await assert.rejects(() => svc._readingsFromHidroWeb(90), /nenhuma leitura/);
});

test('o histórico de 90 dias, pelo caminho público getHistoricoRioAcre, chega com bem mais de 30 dias de pontos', async () => {
    const { svc } = hidroPaginado({ diasTotais: 120 });
    const h = await svc.getHistoricoRioAcre(90);
    assert.ok(h.diasDisponiveis > 60, `esperado bem mais que os ~28-30 dias de antes, veio ${h.diasDisponiveis}`);
    assert.equal(h.periodoDias, 90);
});

test('previsão: se o histórico curto vem com poucas horas, usa o de 7 dias em vez de ficar indisponível', async () => {
    const { svc } = criar({ hw: serie() });
    svc.hidroWebService.consultarSerieTelemetricaAdotada = async (o) => serie({ horas: o.rangeIntervalo === 'DIAS_2' ? 3 : 30, taxaH: 0.01 });
    svc._analiseMontante = async () => [];
    const prev = await svc.getPrevisaoRioAcre();
    assert.equal(prev.disponivel, true);
    assert.ok(prev.projecoes);
});
