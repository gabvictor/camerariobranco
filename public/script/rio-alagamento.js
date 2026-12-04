// "A enchente chega na minha casa?" (/rio)
// Usa uma cópia das camadas públicas do RBGeo (geoportal da Prefeitura de Rio Branco), servida pelo
// próprio CamRB, e compara com a leitura atual do Rio Acre. A conta é feita no aparelho: o ponto
// marcado não é enviado a lugar nenhum. Nada é carregado antes de a pessoa abrir o mapa.
(function () {
    'use strict';

    const URL_DADOS = '/api/alagamento/dados';
    const SATELITE = 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}';

    const FOLGA_METROS = 10;
    const PRECISAO_MAXIMA_METROS = 30;
    const ZOOM_MINIMO_TOQUE = 17;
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
        return { celulas, mancha: decodificarAneis(dados.mancha, dados.escala), baixadoEm: dados.baixadoEm };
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

        if (copiaDe) linhas.push(`Dados de cheia: cópia do RBGeo baixada em ${copiaDe}.`);
        linhas.push('É uma estimativa, não uma previsão oficial. Em situação de risco, ligue 199 (Defesa Civil).');
        return { tipo, titulo, linhas };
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
        incerto: ['bg-slate-50', 'dark:bg-slate-950', 'border-slate-300', 'dark:border-slate-700'],
        erro: ['bg-slate-50', 'dark:bg-slate-950', 'border-slate-300', 'dark:border-slate-700']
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

        let mapa = null;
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

        function mostrar({ tipo, titulo, linhas }) {
            const cabecalho = document.createElement('p');
            cabecalho.className = 'font-bold text-sm sm:text-base text-slate-900 dark:text-white mb-2';
            cabecalho.textContent = titulo;
            const lista = document.createElement('ul');
            lista.className = 'space-y-1 text-xs sm:text-sm text-slate-700 dark:text-slate-300 leading-relaxed';
            for (const linha of linhas) {
                const item = document.createElement('li');
                item.textContent = linha;
                lista.appendChild(item);
            }
            resultado.className = `mt-3 p-4 rounded-lg border ${ESTILOS[tipo].join(' ')}`;
            resultado.dataset.tipo = tipo;
            resultado.replaceChildren(cabecalho, lista);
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
        }

        async function carregarMancha() {
            botaoMancha.classList.add('hidden');
            statusMancha.textContent = 'Carregando os dados de cheia...';
            try {
                const indice = await carregarDados();
                const aneis = indice.mancha.map(anel => anel.map(paraLatLon));
                L.polygon(aneis, { interactive: false, color: '#38bdf8', weight: 1, fillColor: '#0ea5e9', fillOpacity: 0.35 }).addTo(mapa);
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
            mapa = L.map(areaMapa, { scrollWheelZoom: false }).setView(CENTRO_INICIAL, 14);
            // Em Rio Branco o satélite da Esri vai até o zoom 17; acima disso a imagem é só ampliada.
            L.tileLayer(SATELITE, { maxZoom: 19, maxNativeZoom: 17,attribution: 'Imagens: Esri, Maxar, Earthstar Geographics • Cheias: RBGeo' }).addTo(mapa);
            mapa.on('click', (e) => {
                if (mapa.getZoom() < ZOOM_MINIMO_TOQUE) {
                    pedido++;
                    limparResultado();
                    limparMarcas();
                    mapa.setView(e.latlng, ZOOM_MINIMO_TOQUE + 1);
                    avisar('Aproximamos o mapa. Agora toque em cima da casa.');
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
        botaoLocal.addEventListener('click', () => { if (mapa) localizar(); });
        botaoMancha.addEventListener('click', carregarMancha);
    }

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = {
            lerCota, lerRio, precisaoAceitavel, montarMensagem,
            paraMercator, paraLatLon, criarIndice, menorCotaNoPonto, naMancha, consultarPonto
        };
    }
    if (typeof document !== 'undefined') iniciar();
})();
