// Gera as imagens de prévia de links (1200×630) usadas nos metadados. Rodar: node scripts/gerar-imagens-compartilhamento.js
const path = require('path');
const sharp = require('sharp');

const FONTE = "font-family='Segoe UI, Inter, Arial, sans-serif'";

// Ilustração: um rio e quarteirões com casas coloridas. Não representa dados reais.
function desenhoMapa() {
    const cores = ['#b91c1c', '#ea580c', '#facc15', '#e2e8f0', '#e2e8f0'];
    let casas = '';
    for (let l = 0; l < 7; l++) {
        for (let c = 0; c < 6; c++) {
            const x = 735 + c * 70 + (l % 2) * 12;
            const y = 70 + l * 74;
            const distancia = Math.abs(x - (930 + Math.sin(y / 110) * 90));
            if (distancia < 62) continue;
            const cor = distancia < 100 ? cores[0] : distancia < 135 ? cores[1] : distancia < 175 ? cores[2] : cores[3];
            casas += `<rect x='${x}' y='${y}' width='46' height='46' rx='8' fill='${cor}'/>`;
        }
    }
    let rio = 'M ';
    for (let y = -40; y <= 680; y += 20) rio += `${930 + Math.sin(y / 110) * 90} ${y} L `;
    return `<rect x='700' y='0' width='500' height='630' fill='#1e293b'/>
        <path d='${rio.slice(0, -2)}' fill='none' stroke='#3b82f6' stroke-width='92' stroke-linecap='round' opacity='0.95'/>
        ${casas}`;
}

function imagem({ selo, titulo, apoio, rodape }) {
    const linhas = titulo.map((t, i) => `<text x='72' y='${250 + i * 84}' ${FONTE} font-size='70' font-weight='800' fill='#ffffff'>${t}</text>`).join('');
    const sub = apoio.map((t, i) => `<text x='72' y='${280 + titulo.length * 84 + i * 40}' ${FONTE} font-size='29' fill='#c7d2fe'>${t}</text>`).join('');
    return `<svg xmlns='http://www.w3.org/2000/svg' width='1200' height='630'>
        <defs><linearGradient id='f' x1='0' y1='0' x2='1' y2='1'><stop offset='0' stop-color='#1e3a8a'/><stop offset='1' stop-color='#111827'/></linearGradient></defs>
        <rect width='1200' height='630' fill='url(#f)'/>
        ${desenhoMapa()}
        <rect x='72' y='84' width='${selo.length * 15 + 44}' height='52' rx='26' fill='#4f46e5'/>
        <text x='94' y='119' ${FONTE} font-size='25' font-weight='700' fill='#ffffff'>${selo}</text>
        ${linhas}${sub}
        <text x='72' y='566' ${FONTE} font-size='30' font-weight='700' fill='#ffffff'>${rodape}</text>
    </svg>`;
}

const IMAGENS = {
    'og-minha-casa.jpg': { selo: 'CamRB • Rio Branco', titulo: ['A enchente chega', 'na minha casa?'], apoio: ['Veja no mapa e simule o nível do Rio Acre.', 'Estimativa, não é previsão oficial.'], rodape: 'camerasriobranco.com.br/minha-casa' },
    'og-rio.jpg': { selo: 'CamRB • Rio Branco', titulo: ['Nível do', 'Rio Acre'], apoio: ['Leitura da estação, histórico, cotas', 'e câmeras do rio.'], rodape: 'camerasriobranco.com.br/rio' },
    'og-camrb.jpg': { selo: 'Projeto independente', titulo: ['CamRB', 'Rio Branco'], apoio: ['Câmeras públicas, mapa e nível', 'do Rio Acre.'], rodape: 'camerasriobranco.com.br' }
};

Promise.all(Object.entries(IMAGENS).map(async ([nome, dados]) => {
    const info = await sharp(Buffer.from(imagem(dados))).jpeg({ quality: 86 }).toFile(path.join(__dirname, '..', 'public', 'assets', nome));
    console.log(`${nome}: ${info.width}x${info.height}, ${Math.round(info.size / 1024)} KB`);
})).catch((e) => { console.error(e); process.exit(1); });
