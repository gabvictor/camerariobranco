// "A enchente chega na minha casa?" (/rio)
// Usa uma cópia das camadas públicas do RBGeo (geoportal da Prefeitura de Rio Branco), servida pelo
// próprio CamRB, e compara com a leitura atual do Rio Acre. A conta é feita no aparelho: o ponto
// marcado não é enviado a lugar nenhum. Nada é carregado antes de a pessoa abrir o mapa.
(function () {
    'use strict';

    const URL_DADOS = '/api/alagamento/dados';
    const ESRI = 'https://server.arcgisonline.com/ArcGIS/rest/services/';
    const azulejos = (servico) => `${ESRI}${servico}/MapServer/tile/{z}/{y}/{x}`;
    const ZOOM_INICIAL = 14;
    // Cores das edificações por cota: quanto menor a cota, mais cedo a água chega.
    const FAIXAS = [[15.5, '#b91c1c'], [17, '#ea580c'], [Infinity, '#facc15']];

    const FOLGA_METROS = 10;
    const PRECISAO_MAXIMA_METROS = 30;
    const ZOOM_MINIMO_TOQUE = 17;
    const ZOOM_SIMULACAO = 15;     // na simulação as casas aparecem um pouco mais de longe
    const REGUA = [-9.97832916471767, -67.80769043656174]; // Ponte Metálica (local aproximado)
    const PICO_2024 = 17.89;
    const RECORDE_2015 = 18.40;
    const PRIMEIRA_COTA = 14.05;  // menor régua que a camada de cotas tem
    const ULTIMA_COTA = 18.55;    // maior régua que a camada de cotas tem
    const CENTRO_INICIAL = [-9.975, -67.81];
    const TEMPO_LIMITE_MS = 25000;
    const RAIO_TERRA = 6378137;
    const CELULA_METROS = 100;

    // ─── Leitura das cotas e do rio (funções puras, testadas em tests/rio-alagamento.test.js) ───

    /** "14,05" ou "14,55 m" → número em metros; qualquer outra coisa → null. */
    function lerCota(texto) {
        if (typeof texto !== 'string') return null;
        const m = texto.trim().match(/^(\d{1,2}(?:[.,]\d{1,2})?)\s*m?$/i);
        if (!m) return null;
        const valor = Number(m[1].replace(',', '.'));
        return valor > 0 ? valor : null;
    }

    // ─── Cópia das camadas e cálculo no aparelho ───────────────────────────────

    const paraMercator = (lat, lon) => [
        RAIO_TERRA * lon * Math.PI / 180,
        RAIO_TERRA * Math.log(Math.tan(Math.PI / 4 + lat * Math.PI / 360))
    ];

    const paraLatLon = ([x, y]) => [
        (2 * Math.atan(Math.exp(y / RAIO_TERRA)) - Math.PI / 2) * 180 / Math.PI,
        x / RAIO_TERRA * 180 / Math.PI
    ];

    /** Desfaz a codificação por diferenças (ver AlagamentoDataService). */
    function decodificarAneis(aneis, escala) {
        let x = 0;
        let y = 0;
        return aneis.map(passos => {
            const anel = [];
            for (let i = 0; i < passos.length; i += 2) {
                x += passos[i];
                y += passos[i + 1];
                anel.push([x / escala, y / escala]);
            }
            return anel;
        });
    }

    function limites(aneis) {
        const b = [Infinity, Infinity, -Infinity, -Infinity];
        for (const anel of aneis) for (const [x, y] of anel) {
            if (x < b[0]) b[0] = x;
            if (y < b[1]) b[1] = y;
            if (x > b[2]) b[2] = x;
            if (y > b[3]) b[3] = y;
        }
        return b;
    }

    // Regra par/ímpar sobre todos os anéis: os buracos ficam de fora.
    function contem(aneis, [px, py]) {
        let dentro = false;
        for (const anel of aneis) {
            for (let i = 0, j = anel.length - 1; i < anel.length; j = i++) {
                const [xi, yi] = anel[i];
                const [xj, yj] = anel[j];
                if ((yi > py) !== (yj > py) && px < (xj - xi) * (py - yi) / (yj - yi) + xi) dentro = !dentro;
            }
        }
        return dentro;
    }

    function distanciaAoSegmento([px, py], [ax, ay], [bx, by]) {
        const dx = bx - ax;
        const dy = by - ay;
        const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy || 1)));
        return Math.hypot(px - ax - t * dx, py - ay - t * dy);
    }

    const encosta = (aneis, ponto, raio) => contem(aneis, ponto)
        || aneis.some(anel => anel.some((v, i) => i > 0 && distanciaAoSegmento(ponto, anel[i - 1], v) <= raio));

    /** Prepara a cópia recebida para consulta. Cópia incompleta é erro, nunca "nada encontrado". */
    function criarIndice(dados) {
        if (dados?.versao !== 1 || !dados.cotas?.length || !dados.mancha?.length || !(dados.escala > 0)) {
            throw new Error('cópia dos dados de cheia incompleta');
        }
        const celulas = new Map();
        for (const [cota, codificados] of dados.cotas) {
            const aneis = decodificarAneis(codificados, dados.escala);
            const b = limites(aneis);
            const poligono = { cota, aneis, b };
            for (let i = Math.floor(b[0] / CELULA_METROS); i <= Math.floor(b[2] / CELULA_METROS); i++) {
                for (let j = Math.floor(b[1] / CELULA_METROS); j <= Math.floor(b[3] / CELULA_METROS); j++) {
                    const chave = `${i},${j}`;
                    if (!celulas.has(chave)) celulas.set(chave, []);
                    celulas.get(chave).push(poligono);
                }
            }
        }
        const niveis = [...new Set(dados.cotas.map(([cota]) => cota))].sort((a, b) => a - b);
        return { celulas, niveis, mancha: decodificarAneis(dados.mancha, dados.escala), baixadoEm: dados.baixadoEm };
    }

    /** Menor cota entre as edificações a até 10 m do ponto. */
    function menorCotaNoPonto(indice, lat, lon) {
        const ponto = paraMercator(lat, lon);
        const raio = FOLGA_METROS / Math.cos(lat * Math.PI / 180); // metros no chão → metros do Mercator
        let menor = Infinity;
        for (let i = Math.floor((ponto[0] - raio) / CELULA_METROS); i <= Math.floor((ponto[0] + raio) / CELULA_METROS); i++) {
            for (let j = Math.floor((ponto[1] - raio) / CELULA_METROS); j <= Math.floor((ponto[1] + raio) / CELULA_METROS); j++) {
                for (const p of indice.celulas.get(`${i},${j}`) || []) {
                    if (p.cota >= menor) continue;
                    if (ponto[0] < p.b[0] - raio || ponto[0] > p.b[2] + raio || ponto[1] < p.b[1] - raio || ponto[1] > p.b[3] + raio) continue;
                    if (encosta(p.aneis, ponto, raio)) menor = p.cota;
                }
            }
        }
        return Number.isFinite(menor) ? { status: 'encontrada', cota: menor } : { status: 'nenhuma' };
    }

    /** Na simulação, só entram as edificações com cota registrada até o nível escolhido. */
    const alcancadas = (poligonos, nivel) => (nivel === null ? poligonos : poligonos.filter(p => p.cota <= nivel));

    /** Situa o nível escolhido na simulação em relação às marcas conhecidas. */
    function descreverNivel(nivel) {
        const m = (v) => `${v.toFixed(2).replace('.', ',')} m`;
        if (nivel <= PRIMEIRA_COTA) return 'Aqui começa: primeiras casas com registro de alagamento.';
        if (nivel > RECORDE_2015) return `Acima do recorde de 2015 (${m(RECORDE_2015)}).`;
        if (nivel > PICO_2024) return `Acima do pico de 2024 (${m(PICO_2024)}).`;
        return `${m(PICO_2024 - nivel)} abaixo do pico de 2024 (${m(PICO_2024)}).`;
    }

    const naMancha = (indice, lat, lon) => (contem(indice.mancha, paraMercator(lat, lon)) ? 'dentro' : 'fora');

    function dataDaCopia(iso) {
        const data = new Date(iso);
        return Number.isNaN(data.getTime()) ? null : data.toLocaleDateString('pt-BR', { timeZone: 'America/Rio_Branco' });
    }

    /** Só devolve o nível se a leitura de /api/rio-acre puder ser tratada como atual. */
    function lerRio(dados) {
        if (!dados || typeof dados !== 'object') return { ok: false, motivo: 'indisponivel' };
        if (dados.frescor?.fusoSuspeito) return { ok: false, motivo: 'horario' };
        if (dados.estado === 'desatualizado' || dados.frescor?.desatualizado) return { ok: false, motivo: 'desatualizada' };
        const metros = dados.nivel?.metros;
        if (typeof metros !== 'number' || !Number.isFinite(metros)) return { ok: false, motivo: 'indisponivel' };
        return { ok: true, metros };
    }

    const precisaoAceitavel = (metros) => Number.isFinite(metros) && metros >= 0 && metros <= PRECISAO_MAXIMA_METROS;

    const emMetros = (v) => `${v.toFixed(2).replace('.', ',')} m`;

    /**
     * Texto mostrado à pessoa. Não existe resultado "seguro": os tipos são
     * perigo, atencao, incerto (nada encontrado) e erro.
     * cota: retorno de menorCotaNoPonto() ou {status:'erro'}; mancha: 'dentro' | 'fora' | 'erro'; rio: retorno de lerRio().
     */
    function montarMensagem({ cota, mancha, rio, copiaDe }) {
        const linhas = [];
        let tipo;
        let titulo;

        const semComparacao = {
            desatualizada: 'A última leitura do rio está desatualizada',
            horario: 'O horário da última leitura do rio parece errado',
            indisponivel: 'Não conseguimos a leitura atual do rio'
        };
        const textoRio = rio.ok
            ? `Rio Acre agora: ${emMetros(rio.metros)}.`
            : `${semComparacao[rio.motivo] || semComparacao.indisponivel}, por isso não comparamos com o nível atual.`;

        if (cota.status === 'encontrada') {
            const alcancada = rio.ok && rio.metros >= cota.cota;
            tipo = alcancada ? 'perigo' : 'atencao';
            titulo = alcancada
                ? 'O rio já alcançou a cota registrada para perto deste ponto'
                : `Há registro de alagamento perto deste ponto com o rio em ${emMetros(cota.cota)}`;
            linhas.push(`Menor cota entre as edificações a até ${FOLGA_METROS} m do ponto: ${emMetros(cota.cota)} na régua do rio.`);
            linhas.push(textoRio);
            if (rio.ok && !alcancada) linhas.push(`Pela estimativa, faltam ${emMetros(cota.cota - rio.metros)} para o rio chegar a essa cota.`);
            if (cota.cota <= PRIMEIRA_COTA) linhas.push(`${emMetros(PRIMEIRA_COTA)} é a primeira cota que a camada tem: a água pode chegar antes disso.`);
        } else if (cota.status === 'nenhuma') {
            if (mancha === 'dentro') {
                tipo = 'atencao';
                titulo = 'Este ponto está dentro da mancha da cheia de 2024';
            } else {
                tipo = 'incerto';
                titulo = 'Nada encontrado aqui, e isso não quer dizer que o local é seguro';
            }
            linhas.push(`Não achamos edificação com cota registrada a até ${FOLGA_METROS} m do ponto. A camada vai até ${emMetros(ULTIMA_COTA)} e pode ter falhas.`);
            linhas.push(textoRio);
        } else {
            tipo = mancha === 'dentro' ? 'atencao' : 'erro';
            titulo = mancha === 'dentro'
                ? 'Este ponto está dentro da mancha da cheia de 2024'
                : 'Não foi possível saber a cota deste ponto';
            linhas.push('Não foi possível carregar os dados de cheia. Tente de novo em instantes.');
            linhas.push(textoRio);
        }

        if (mancha === 'dentro') linhas.push('Cheia de 2024: o ponto está dentro da mancha mapeada.');
        else if (mancha === 'fora') linhas.push('Cheia de 2024: o ponto está fora da mancha mapeada. Isso não garante que a água não chegue.');
        else linhas.push('Cheia de 2024: não foi possível consultar a mancha.');

        const rodape = [];
        if (copiaDe) rodape.push(`Dados de cheia: cópia do RBGeo baixada em ${copiaDe}.`);
        rodape.push('É uma estimativa, não uma previsão oficial. Em situação de risco, ligue 199 (Defesa Civil).');

        // Na tela, a cota, o nível e a diferença viram quadros; o restante fica como observação.
        const achou = cota.status === 'encontrada';
        const resumo = {
            cota: achou ? cota.cota : null,
            rio: rio.ok ? rio.metros : null,
            falta: achou && rio.ok ? cota.cota - rio.metros : null
        };
        const notas = achou ? linhas.filter(l => !/^(Menor cota|Rio Acre agora|Pela estimativa)/.test(l)) : [...linhas];
        return { tipo, titulo, linhas: [...linhas, ...rodape], resumo, notas, rodape };
    }

    // ─── Rede ──────────────────────────────────────────────────────────────────

    async function buscarJson(url, opcoes) {
        const controle = new AbortController();
        const relogio = setTimeout(() => controle.abort(), TEMPO_LIMITE_MS);
        try {
            const res = await fetch(url, { ...opcoes, signal: controle.signal });
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            return await res.json();
        } finally {
            clearTimeout(relogio);
        }
    }

    let carregamento = null;

    /** Baixa a cópia uma vez por visita; se falhar, a próxima chamada tenta de novo. */
    function carregarDados() {
        if (!carregamento) {
            carregamento = buscarJson(URL_DADOS).then(criarIndice).catch((erro) => {
                carregamento = null;
                throw erro;
            });
        }
        return carregamento;
    }

    async function consultarPonto(lat, lon) {
        const falhou = (valor) => (erro) => { console.warn('[alagamento]', erro.message); return valor; };
        const [indice, rio] = await Promise.all([
            carregarDados().catch(falhou(null)),
            buscarJson('/api/rio-acre', { cache: 'no-store' }).then(lerRio).catch(falhou({ ok: false, motivo: 'indisponivel' }))
        ]);
        return montarMensagem({
            cota: indice ? menorCotaNoPonto(indice, lat, lon) : { status: 'erro' },
            mancha: indice ? naMancha(indice, lat, lon) : 'erro',
            rio,
            copiaDe: indice ? dataDaCopia(indice.baixadoEm) : null
        });
    }

    // ─── Interface ─────────────────────────────────────────────────────────────

    const ESTILOS = {
        perigo: ['bg-rose-50', 'dark:bg-rose-950/40', 'border-rose-300', 'dark:border-rose-800/60'],
        atencao: ['bg-amber-50', 'dark:bg-amber-950/40', 'border-amber-300', 'dark:border-amber-800/60'],
        incerto: ['bg-gray-50', 'dark:bg-gray-900', 'border-gray-300', 'dark:border-gray-600'],
        erro: ['bg-gray-50', 'dark:bg-gray-900', 'border-gray-300', 'dark:border-gray-600']
    };

    const SELOS = {
        perigo: ['Perigo', 'bg-rose-600'],
        atencao: ['Atenção', 'bg-amber-600'],
        incerto: ['Sem registro', 'bg-gray-600'],
        erro: ['Não foi possível consultar', 'bg-gray-600']
    };

    function iniciar() {
        const botaoAbrir = document.getElementById('alagamento-abrir');
        if (!botaoAbrir) return;

        const painel = document.getElementById('alagamento-painel');
        const areaMapa = document.getElementById('alagamento-mapa');
        const botaoLocal = document.getElementById('alagamento-localizar');
        const botaoMancha = document.getElementById('alagamento-recarregar-mancha');
        const statusMancha = document.getElementById('alagamento-mancha-status');
        const aviso = document.getElementById('alagamento-aviso');
        const resultado = document.getElementById('alagamento-resultado');

        const botaoVoltar = document.getElementById('alagamento-voltar');
        const botaoCidade = document.getElementById('alagamento-cidade');
        const botaoTela = document.getElementById('alagamento-tela');

        const simular = document.getElementById('alagamento-simular');
        const simControles = document.getElementById('alagamento-sim-controles');
        const simNivel = document.getElementById('alagamento-sim-nivel');
        const simValor = document.getElementById('alagamento-sim-valor');
        const simNota = document.getElementById('alagamento-sim-nota');

        const simContexto = document.getElementById('alagamento-sim-contexto');
        const simHoje = document.getElementById('alagamento-sim-hoje');
        const botaoRegua = document.getElementById('alagamento-regua');

        let nivelSimulado = null;
        let rioHoje = null;
        let marcaRegua = null;
        let mapa = null;
        let vistaAnterior = null;
        let casas = null;
        let indiceCarregado = null;
        let marcador = null;
        let circulo = null;
        let pedido = 0; // só a resposta do pedido mais recente aparece na tela

        function avisar(texto) {
            aviso.textContent = texto;
        }

        function limparResultado() {
            resultado.classList.add('hidden');
            resultado.replaceChildren();
        }

        function limparMarcas() {
            marcador?.remove();
            circulo?.remove();
            marcador = circulo = null;
        }

        function criar(tag, classe, texto) {
            const el = document.createElement(tag);
            el.className = classe;
            if (texto !== undefined) el.textContent = texto;
            return el;
        }

        function quadro(rotulo, valor, detalhe) {
            const caixa = criar('div', 'rounded-lg bg-white dark:bg-gray-800 border border-gray-200 dark:border-gray-600 px-1 py-2.5 text-center');
            caixa.append(
                criar('p', 'text-[11px] font-semibold uppercase text-gray-500 dark:text-gray-400', rotulo),
                criar('p', 'text-base sm:text-2xl font-extrabold whitespace-nowrap text-gray-900 dark:text-white leading-tight my-0.5', valor),
                criar('p', 'text-[11px] text-gray-500 dark:text-gray-400', detalhe));
            return caixa;
        }

        function mostrar({ tipo, titulo, resumo, notas, rodape }) {
            const partes = [
                criar('span', `inline-block rounded-full px-2.5 py-0.5 text-[11px] font-bold uppercase text-white ${SELOS[tipo][1]}`, SELOS[tipo][0]),
                criar('p', 'font-bold text-base sm:text-lg text-gray-900 dark:text-white mt-2 mb-3 leading-snug', titulo)
            ];
            if (resumo.cota !== null) {
                const grade = criar('div', 'grid grid-cols-3 gap-2 mb-3');
                const rio = resumo.rio === null ? ['—', 'sem leitura confiável'] : [emMetros(resumo.rio), 'na régua'];
                let falta = ['—', 'sem comparação'];
                if (resumo.rio !== null) falta = resumo.falta > 0 ? [emMetros(resumo.falta), 'estimativa'] : ['0 m', 'cota alcançada'];
                grade.append(
                    quadro('Cota', emMetros(resumo.cota), `menor a até ${FOLGA_METROS} m`),
                    quadro('Rio agora', ...rio),
                    quadro('Faltam', ...falta));
                partes.push(grade);
            }
            const lista = criar('ul', 'space-y-1.5 list-disc pl-4 text-sm text-gray-700 dark:text-gray-300 leading-relaxed');
            for (const nota of notas) lista.appendChild(criar('li', '', nota));
            const pe = criar('div', 'mt-3 pt-3 border-t border-gray-300/70 dark:border-gray-600 flex flex-wrap items-center justify-between gap-2');
            const ligar = criar('a', 'px-4 py-2 rounded-lg bg-rose-600 hover:bg-rose-700 text-white text-sm font-bold', 'Ligar 199');
            ligar.href = 'tel:199';
            pe.append(criar('p', 'text-xs text-gray-600 dark:text-gray-400 flex-1 min-w-[12rem]', rodape.join(' ')), ligar);
            partes.push(lista, pe);
            resultado.className = `mt-3 p-4 rounded-xl border-2 ${ESTILOS[tipo].join(' ')}`;
            resultado.dataset.tipo = tipo;
            resultado.replaceChildren(...partes);
        }

        async function analisar(lat, lon) {
            const meu = ++pedido;
            limparResultado();
            limparMarcas();
            marcador = L.circleMarker([lat, lon], { radius: 5, color: '#fff', weight: 2, fillColor: '#4f46e5', fillOpacity: 1, interactive: false }).addTo(mapa);
            circulo = L.circle([lat, lon], { radius: FOLGA_METROS, color: '#fff', weight: 1, fillOpacity: 0.1, interactive: false }).addTo(mapa);
            avisar('Conferindo os dados e o nível do rio...');
            const mensagem = await consultarPonto(lat, lon);
            if (meu !== pedido) return;
            avisar('Toque em outro ponto para consultar de novo.');
            mostrar(mensagem);
            resultado.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        }

        function guardarVista() {
            vistaAnterior = { centro: mapa.getCenter(), zoom: mapa.getZoom() };
            botaoVoltar.classList.remove('hidden');
        }

        function descartarConsulta() {
            pedido++;
            limparResultado();
            limparMarcas();
        }

        function voltar() {
            if (!vistaAnterior) return;
            descartarConsulta();
            mapa.setView(vistaAnterior.centro, vistaAnterior.zoom);
            vistaAnterior = null;
            botaoVoltar.classList.add('hidden');
            avisar('Toque no mapa sobre a casa ou use a sua localização.');
        }

        function verCidade() {
            descartarConsulta();
            mapa.setView(CENTRO_INICIAL, ZOOM_INICIAL);
            vistaAnterior = null;
            botaoVoltar.classList.add('hidden');
            avisar('Toque no mapa sobre a casa ou use a sua localização.');
        }

        function telaCheia(ligar) {
            for (const classe of ['fixed', 'inset-0', 'z-[2000]', 'overflow-y-auto', 'bg-white', 'dark:bg-gray-800', 'p-3']) {
                painel.classList.toggle(classe, ligar);
            }
            areaMapa.style.height = ligar ? '75vh' : '';
            document.body.style.overflow = ligar ? 'hidden' : '';
            botaoTela.textContent = ligar ? 'Fechar tela cheia' : 'Tela cheia';
            botaoTela.setAttribute('aria-pressed', String(ligar));
            if (ligar) mapa.scrollWheelZoom.enable();
            else mapa.scrollWheelZoom.disable();
            mapa.invalidateSize();
        }

        // Só de perto: são dezenas de milhares de polígonos.
        function desenharCasas() {
            casas.clearLayers();
            const zoomMinimo = nivelSimulado === null ? ZOOM_MINIMO_TOQUE : ZOOM_SIMULACAO;
            if (nivelSimulado !== null) {
                simNota.textContent = mapa.getZoom() < zoomMinimo
                    ? 'Aproxime o mapa para ver as casas.'
                    : 'Coloridas: casas com registro de alagamento até esse nível.';
            }
            if (!indiceCarregado || mapa.getZoom() < zoomMinimo) return;
            const area = mapa.getBounds();
            const [x1, y1] = paraMercator(area.getSouth(), area.getWest());
            const [x2, y2] = paraMercator(area.getNorth(), area.getEast());
            const visiveis = new Set();
            for (let i = Math.floor(x1 / CELULA_METROS); i <= Math.floor(x2 / CELULA_METROS); i++) {
                for (let j = Math.floor(y1 / CELULA_METROS); j <= Math.floor(y2 / CELULA_METROS); j++) {
                    for (const p of indiceCarregado.celulas.get(`${i},${j}`) || []) visiveis.add(p);
                }
            }
            const perto = mapa.getZoom() >= ZOOM_MINIMO_TOQUE; // de longe, contorno branco apagaria as casas
            // As cotas mais baixas são desenhadas por último, para ficarem por cima.
            for (const p of alcancadas([...visiveis], nivelSimulado).sort((a, b) => b.cota - a.cota)) {
                const cor = FAIXAS.find(([limite]) => p.cota <= limite)[1];
                L.polygon(p.aneis.map(anel => anel.map(paraLatLon)), { renderer: casas.pintor, interactive: false, color: perto ? '#ffffff' : cor, weight: perto ? 0.6 : 1, fillColor: cor, fillOpacity: perto ? 0.85 : 1 }).addTo(casas);
            }
        }

        function atualizarSimulacao() {
            nivelSimulado = simular.checked ? indiceCarregado.niveis[Number(simNivel.value)] : null;
            simControles.classList.toggle('hidden', !simular.checked);
            if (nivelSimulado !== null) {
                simValor.textContent = emMetros(nivelSimulado);
                simNivel.setAttribute('aria-valuetext', emMetros(nivelSimulado));
                simContexto.textContent = descreverNivel(nivelSimulado);
                mostrarHoje();
            }
            desenharCasas();
        }

        function mostrarHoje() {
            if (!rioHoje) simHoje.textContent = 'Consultando o nível de hoje...';
            else if (!rioHoje.ok) simHoje.textContent = 'Sem leitura atual confiável do rio para comparar.';
            else if (nivelSimulado !== null) {
                const falta = nivelSimulado - rioHoje.metros;
                simHoje.textContent = falta > 0
                    ? `Hoje o rio está em ${emMetros(rioHoje.metros)}: faltam ${emMetros(falta)} para chegar a esse nível.`
                    : `Hoje o rio está em ${emMetros(rioHoje.metros)}: já alcançou esse nível.`;
            }
        }

        function verRegua() {
            descartarConsulta();
            guardarVista();
            marcaRegua = marcaRegua || L.circleMarker(REGUA, { radius: 9, color: '#fff', weight: 3, fillColor: '#4f46e5', fillOpacity: 1 })
                .bindTooltip('Aqui o rio é medido (local aproximado)', { permanent: true, direction: 'top' });
            marcaRegua.addTo(mapa);
            mapa.setView(REGUA, 17);
            areaMapa.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }

        function ligarSimulacao() {
            if (simular.checked) {
                buscarJson('/api/rio-acre', { cache: 'no-store' }).then(lerRio, () => ({ ok: false })).then((r) => { rioHoje = r; mostrarHoje(); });
            }
            if (simular.checked && mapa.getZoom() < ZOOM_SIMULACAO) {
                guardarVista();
                mapa.setZoom(ZOOM_SIMULACAO, { animate: false });
            }
            atualizarSimulacao();
        }

        async function carregarMancha() {
            botaoMancha.classList.add('hidden');
            statusMancha.textContent = 'Carregando os dados de cheia...';
            try {
                const indice = await carregarDados();
                const aneis = indice.mancha.map(anel => anel.map(paraLatLon));
                L.polygon(aneis, { pane: 'mancha', interactive: false, color: '#2563eb', weight: 0.8, opacity: 0.7, fillColor: '#3b82f6', fillOpacity: 0.3 }).addTo(mapa);
                indiceCarregado = indice;
                simNivel.max = String(indice.niveis.length - 1);
                simular.disabled = false;
                desenharCasas();
                const data = dataDaCopia(indice.baixadoEm);
                statusMancha.textContent = `Em azul: mancha da cheia de 2024. Cópia dos dados do RBGeo${data ? ` baixada em ${data}` : ''}.`;
            } catch (erro) {
                console.warn('[alagamento] dados:', erro.message);
                statusMancha.textContent = 'Não foi possível carregar os dados de cheia. A falta do azul no mapa não significa que não alagou.';
                botaoMancha.classList.remove('hidden');
            }
        }

        function abrir() {
            if (typeof L === 'undefined') {
                painel.classList.remove('hidden');
                avisar('O mapa não carregou. Recarregue a página. Em situação de risco, ligue 199 (Defesa Civil).');
                return;
            }
            painel.classList.remove('hidden');
            botaoAbrir.classList.add('hidden');
            mapa = L.map(areaMapa, { scrollWheelZoom: false }).setView(CENTRO_INICIAL, ZOOM_INICIAL);
            // Em Rio Branco o satélite da Esri vai até o zoom 17; acima disso a imagem é só ampliada.
            const opcoes = { maxZoom: 19, maxNativeZoom: 17 };
            const credito = 'Imagens: Esri, Maxar, Earthstar Geographics • Cheias: RBGeo';
            // O fundo claro só tem imagem até o zoom 16 e deixa a água e as casas em destaque.
            const claro = L.layerGroup([
                L.tileLayer(azulejos('Canvas/World_Light_Gray_Base'), { maxZoom: 19, maxNativeZoom: 16, attribution: 'Mapa: Esri • Cheias: RBGeo' }),
                L.tileLayer(azulejos('Canvas/World_Light_Gray_Reference'), { maxZoom: 19, maxNativeZoom: 16 })
            ]);
            const ruas = L.tileLayer(azulejos('World_Street_Map'), { ...opcoes, attribution: 'Mapa: Esri • Cheias: RBGeo' }).addTo(mapa);
            const satelite = L.layerGroup([
                L.tileLayer(azulejos('World_Imagery'), { ...opcoes, attribution: credito }),
                L.tileLayer(azulejos('Reference/World_Transportation'), opcoes),
                L.tileLayer(azulejos('Reference/World_Boundaries_and_Places'), opcoes)
            ]);
            L.control.layers({ 'Ruas': ruas, 'Claro': claro, 'Satélite': satelite }, null, { collapsed: false }).addTo(mapa);
            mapa.createPane('mancha').style.zIndex = 350; // abaixo das casas, para não tingir as cores
            L.control.scale({ imperial: false }).addTo(mapa);
            casas = L.layerGroup().addTo(mapa);
            casas.pintor = L.canvas({ padding: 0.2 });
            mapa.on('moveend', desenharCasas);
            mapa.on('click', (e) => {
                if (mapa.getZoom() < ZOOM_MINIMO_TOQUE) {
                    pedido++;
                    limparResultado();
                    limparMarcas();
                    guardarVista();
                    mapa.setView(e.latlng, ZOOM_MINIMO_TOQUE + 1);
                    avisar('Aproximamos o mapa. Toque em cima da casa, ou em "Voltar" para desfazer.');
                    return;
                }
                analisar(e.latlng.lat, e.latlng.lng);
            });
            avisar('Toque no mapa sobre a casa ou use a sua localização.');
            carregarMancha();
        }

        function localizar() {
            if (!navigator.geolocation) {
                avisar('Este navegador não informa a localização. Toque no mapa sobre a casa.');
                return;
            }
            const meu = ++pedido;
            limparResultado();
            limparMarcas();
            avisar('Obtendo a sua localização...');
            navigator.geolocation.getCurrentPosition(
                ({ coords }) => {
                    if (meu !== pedido) return;
                    const ponto = [coords.latitude, coords.longitude];
                    guardarVista();
                    mapa.setView(ponto, 18);
                    if (!precisaoAceitavel(coords.accuracy)) {
                        circulo = L.circle(ponto, { radius: coords.accuracy || 0, color: '#f59e0b', weight: 1, fillOpacity: 0.08, interactive: false }).addTo(mapa);
                        if (coords.accuracy > 100) mapa.fitBounds(circulo.getBounds());
                        const quanto = Number.isFinite(coords.accuracy) ? `cerca de ${Math.round(coords.accuracy)} m` : 'desconhecida';
                        avisar(`A localização veio com precisão ${quanto}, pior que ${PRECISAO_MAXIMA_METROS} m. Toque no mapa sobre a casa.`);
                        return;
                    }
                    analisar(ponto[0], ponto[1]);
                },
                () => {
                    if (meu !== pedido) return;
                    avisar('Não conseguimos a sua localização. Toque no mapa sobre a casa.');
                },
                { enableHighAccuracy: true, timeout: 15000, maximumAge: 0 }
            );
        }

        botaoAbrir.addEventListener('click', abrir);
        // Na página própria do mapa, quem chegou já pediu para ver o mapa.
        const abrirSozinho = document.body.hasAttribute('data-abrir-mapa');
        botaoLocal.addEventListener('click', () => { if (mapa) localizar(); });
        botaoMancha.addEventListener('click', carregarMancha);
        simular.addEventListener('change', ligarSimulacao);
        botaoRegua.addEventListener('click', () => { if (mapa) verRegua(); });
        let quadroPendente = 0;
        simNivel.addEventListener('input', () => {
            cancelAnimationFrame(quadroPendente);
            quadroPendente = requestAnimationFrame(atualizarSimulacao);
        });
        botaoVoltar.addEventListener('click', voltar);
        botaoCidade.addEventListener('click', () => { if (mapa) verCidade(); });
        botaoTela.addEventListener('click', () => { if (mapa) telaCheia(botaoTela.getAttribute('aria-pressed') !== 'true'); });
        document.addEventListener('keydown', (e) => {
            if (e.key === 'Escape' && botaoTela.getAttribute('aria-pressed') === 'true') telaCheia(false);
        });
        if (abrirSozinho) abrir();
    }

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = {
            lerCota, lerRio, precisaoAceitavel, montarMensagem, alcancadas, descreverNivel,
            paraMercator, paraLatLon, criarIndice, menorCotaNoPonto, naMancha, consultarPonto
        };
    }
    if (typeof document !== 'undefined') iniciar();
})();
