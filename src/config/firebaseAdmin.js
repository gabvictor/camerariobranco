const admin = require('firebase-admin');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const LOCAL_SECRET_PATH = path.resolve(process.cwd(), 'serviceAccountKey.json');
const DEPLOY_SECRET_PATH = '/etc/secrets/serviceAccountKey.json';
const ENV_SECRET_PATH = process.env.FIREBASE_SERVICE_ACCOUNT_PATH;

const resolveSecretPath = () => {
    const candidates = [ENV_SECRET_PATH, DEPLOY_SECRET_PATH, LOCAL_SECRET_PATH].filter(Boolean);
    return candidates.find(candidate => {
        try {
            return fs.existsSync(candidate) && fs.statSync(candidate).isFile();
        } catch {
            return false;
        }
    });
};

let db;
let serviceAccount = {};
let firebaseDisponivel = false;

try {
    const secretPath = resolveSecretPath();

    if (!secretPath) {
        throw new Error('Arquivo serviceAccountKey.json não encontrado. Defina FIREBASE_SERVICE_ACCOUNT_PATH ou adicione o arquivo na raiz do projeto.');
    }

    serviceAccount = JSON.parse(fs.readFileSync(secretPath, 'utf8'));

    const defaultBucket = process.env.FIREBASE_STORAGE_BUCKET
        || serviceAccount.storage_bucket
        || `${serviceAccount.project_id}.firebasestorage.app`;

    admin.initializeApp({
        credential: admin.credential.cert(serviceAccount),
        storageBucket: defaultBucket
    });

    db = admin.firestore();
    firebaseDisponivel = true;
    console.log(`✔ Firebase Admin inicializado com credenciais de: ${secretPath}`);
} catch (error) {
    // Sem serviceAccountKey.json o site ainda sobe: só login, favoritos, painel admin,
    // reportes e comentários (tudo que depende do Firestore/Auth) ficam fora do ar.
    // Inicializamos um app "de mentira" (sem credenciais reais) só para admin.auth()/
    // admin.firestore() não quebrarem na hora de criar os serviços em server.js — qualquer
    // chamada de rede real feita por eles vai falhar de forma tratada (try/catch já existente
    // nas rotas), em vez de travar o processo inteiro na inicialização.
    console.warn('[FIREBASE] Não inicializado:', error.message);
    console.warn('[FIREBASE] O site vai subir mesmo assim, mas login, favoritos, painel admin, reportes e comentários não vão funcionar.');
    console.warn('[FIREBASE] Para habilitar: coloque um serviceAccountKey.json na raiz do projeto (veja o TUTORIAL.md).');
    try {
        admin.initializeApp({ projectId: 'camrb-sem-firebase-configurado' });
        db = admin.firestore();
    } catch {
        // já tinha um app inicializado (ex.: em testes) — nada a fazer
        db = admin.apps.length ? admin.firestore() : undefined;
    }
}

const ADMIN_EMAIL = (serviceAccount.admin_email || process.env.ADMIN_EMAIL || '').toLowerCase();

let tokenSecret = process.env.ALERT_TOKEN_SECRET || serviceAccount.private_key || '';
if (!tokenSecret) {
    // Sem serviceAccountKey.json nem ALERT_TOKEN_SECRET: gera um segredo só para esta execução.
    // Os links de confirmar/cancelar alerta ficam válidos só enquanto o processo estiver de pé
    // (reinicia o servidor, invalida os links antigos) — tudo bem para rodar localmente, já que
    // sem Firestore não existe inscrito nenhum para esses links valerem de verdade.
    tokenSecret = crypto.randomBytes(32).toString('hex');
    console.warn('[FIREBASE] ALERT_TOKEN_SECRET não definido: usando um segredo temporário só desta execução.');
}

// Campos extras lidos do serviceAccountKey.json (fonte principal; variáveis de ambiente só preenchem o que faltar)
const KEY_FILE_CONFIG = {
    resend: serviceAccount.resend || {},
    // Segredo estável usado para assinar links de confirmação/cancelamento de alertas
    tokenSecret
};

module.exports = { admin, db, ADMIN_EMAIL, KEY_FILE_CONFIG, firebaseDisponivel };
