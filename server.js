/**
 * server.js — Bootstrap declarativo
 *
 * Este arquivo é uma Facade: apenas conecta as peças.
 * Toda lógica de negócio está na camada de Aplicação.
 * Toda persistência está na camada de Infraestrutura.
 */

const express = require('express');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const helmet = require('helmet');
const axios = require('axios');
const os = require('os');

// Configura limites estritos de cache e memória nativa do Sharp (libvips)
try {
    const sharp = require('sharp');
    sharp.cache({ memory: 16, files: 0, items: 10 });
    sharp.concurrency(1);
    sharp.simd(true);
} catch (_) {}

const PUBLIC_FOLDER = path.join(__dirname, 'public');
const ADMIN_VIEWS_FOLDER = path.join(__dirname, 'src', 'views', 'admin');
const ERROR_IMAGE_PATH = path.join(PUBLIC_FOLDER, 'assets', 'offline.png');

// ─── Infraestrutura ───────────────────────────────────────────────────────────
const { admin, db, ADMIN_EMAIL, KEY_FILE_CONFIG } = require('./src/config/firebaseAdmin');
const { getClientIp } = require('./src/utils/clientIp');
const { criarListaPadrao, ipBlockMiddleware } = require('./src/application/ipBlocklist');
const { resolveLocation, maskIp } = require('./src/utils/geoUtils');
const { resolveDevice } = require('./src/utils/deviceUtils');
const nodeCrypto = require('crypto');
const CONFIG = require('./src/config/appConfig');
const { tarpit, verifyAdminPageSession, verifyAuthAllowUnverified, createRateLimiter, isUserAdmin, isVerifiedAdmin, parseCookies } = require('./src/middlewares/security');
const { getRioBrancoDateStr } = require('./src/utils/dateUtils');
const { permissionsPolicy } = require('./src/utils/permissionsPolicy');
const { AlagamentoDataService } = require('./src/infrastructure/services/AlagamentoDataService');

const escapeXml = (unsafe) => {
    if (!unsafe) return '';
    return String(unsafe).replace(/[<>&'"]/g, (c) => {
        switch (c) {
            case '<': return '&lt;';
            case '>': return '&gt;';
            case '&': return '&amp;';
            case '\'': return '&apos;';
            case '"': return '&quot;';
            default: return c;
        }
    });
};

// Repositories (Infrastructure)
const FirebaseCameraRepository = require('./src/infrastructure/database/FirebaseCameraRepository');
const FirebaseReportRepository = require('./src/infrastructure/database/FirebaseReportRepository');
const FirebaseSponsorRepository = require('./src/infrastructure/database/FirebaseSponsorRepository');
const SponsorLogoUploadService = require('./src/infrastructure/services/SponsorLogoUploadService');
const MailService = require('./src/infrastructure/services/MailService');

// Scanner (Strategy + Factory)
const ScannerFactory = require('./src/infrastructure/scanner/ScannerFactory');
const ScanScheduler = require('./src/infrastructure/scheduler/ScanScheduler');
const TimelapseScheduler = require('./src/infrastructure/scheduler/TimelapseScheduler');
const RioAcreService = require('./src/infrastructure/services/RioAcreService');
const systemLogger = require('./src/infrastructure/logging/SystemLogger');
const resourceMonitor = require('./src/infrastructure/services/ResourceMonitorService');

// ─── Aplicação ────────────────────────────────────────────────────────────────
const MetricsService = require('./src/application/services/MetricsService');
const CameraCache = require('./src/application/services/CameraCache');
const HealthCheckService = require('./src/application/services/HealthCheckService');
const CreateReportUseCase = require('./src/application/use-cases/CreateReportUseCase');
const TrackVisitUseCase = require('./src/application/use-cases/TrackVisitUseCase');
const GetDashboardDataUseCase = require('./src/application/use-cases/GetDashboardDataUseCase');
const SponsorService = require('./src/application/services/SponsorService');
const ManageSponsorUseCase = require('./src/application/use-cases/ManageSponsorUseCase');
const GetSponsorPublicDataUseCase = require('./src/application/use-cases/GetSponsorPublicDataUseCase');
const EmailVerificationService = require('./src/application/services/EmailVerificationService');

// ─── Apresentação ─────────────────────────────────────────────────────────────
const CameraController = require('./src/presentation/http/controllers/CameraController');
const ReportController = require('./src/presentation/http/controllers/ReportController');
const DashboardController = require('./src/presentation/http/controllers/DashboardController');
const SponsorController = require('./src/presentation/http/controllers/SponsorController');
const EmailVerificationController = require('./src/presentation/http/controllers/EmailVerificationController');
const cameraRoutes = require('./src/presentation/http/routes/cameraRoutes');
const adminRoutes = require('./src/presentation/http/routes/adminRoutes');
const sponsorRoutes = require('./src/presentation/http/routes/sponsorRoutes');
const alertRoutes = require('./src/presentation/http/routes/alertRoutes');
const visitorRoutes = require('./src/presentation/http/routes/visitorRoutes');
const VisitorController = require('./src/presentation/http/controllers/VisitorController');
const VisitorSessionService = require('./src/application/services/VisitorSessionService');
const FirebaseVisitorSessionRepository = require('./src/infrastructure/database/FirebaseVisitorSessionRepository');
const AlertController = require('./src/presentation/http/controllers/AlertController');
const RioAlertService = require('./src/application/services/RioAlertService');
const CameraSnapshotService = require('./src/infrastructure/services/CameraSnapshotService');
const RiverChartService = require('./src/infrastructure/services/RiverChartService');
const GuideRenderer = require('./src/infrastructure/services/GuideRenderer');
const { camerasBloqueadas, podeVerCamera, pedidoDoPainel, MENSAGEM_BLOQUEIO } = require('./src/application/cameraAccess');
const { noticeMiddleware } = require('./src/application/cameraNotice');
const { GUIAS } = require('./src/content/guias');
const FirebaseAlertSubscriberRepository = require('./src/infrastructure/database/FirebaseAlertSubscriberRepository');

// ─── Helper: SSR Theme Inlining (Zero Flash Visual de Tema) ───────────────────
const applySsrTheme = (html, req) => {
    const cookies = parseCookies(req);
    if (cookies.theme === 'dark') {
        return html
            .replace('<html lang="pt-br">', '<html lang="pt-br" class="dark">')
            .replace('<html lang="pt-BR">', '<html lang="pt-BR" class="dark">')
            .replace('<html>', '<html class="dark">');
    } else if (cookies.theme === 'light') {
        return html
            .replace('<html lang="pt-br" class="dark">', '<html lang="pt-br">')
            .replace('<html lang="pt-BR" class="dark">', '<html lang="pt-BR">')
            .replace('<html class="dark">', '<html>');
    }
    return html;
};

// ─── Composição (Dependency Injection manual) ─────────────────────────────────
const metrics = new MetricsService();
const cameraCache = new CameraCache();
const cameraRepo = new FirebaseCameraRepository(db);
const reportRepo = new FirebaseReportRepository(db);
const sponsorRepo = new FirebaseSponsorRepository(db);
const sponsorLogoUpload = new SponsorLogoUploadService(path.join(PUBLIC_FOLDER, 'uploads', 'sponsors'));
const sponsorService = new SponsorService(sponsorRepo, cameraRepo, metrics);
const manageSponsorUC = new ManageSponsorUseCase(sponsorRepo);
const getSponsorPublicDataUC = new GetSponsorPublicDataUseCase(sponsorRepo, cameraRepo);

const scanner = ScannerFactory.create();
const scheduler = new ScanScheduler(scanner, cameraRepo);

const createReport = new CreateReportUseCase(reportRepo);
const trackVisit = new TrackVisitUseCase(db);
const dashboardUC = new GetDashboardDataUseCase(admin.auth(), cameraRepo, metrics, trackVisit);
const rioAcreService = new RioAcreService();
const timelapseScheduler = new TimelapseScheduler(cameraRepo, cameraCache, path.join(PUBLIC_FOLDER, 'timelapse'));
const healthCheckService = new HealthCheckService(rioAcreService, cameraRepo);

const cameraCtrl = new CameraController(cameraCache, metrics, cameraRepo, trackVisit)
    .setDb(db)
    .setSiteConfig({ showAppBanner: true })
    .setRioAcreService(rioAcreService)
    .setTimelapseScheduler(timelapseScheduler);

const reportCtrl = new ReportController(createReport, reportRepo).setDb(db);
const dashboardCtrl = new DashboardController(dashboardUC);
const sponsorCtrl = new SponsorController(sponsorService, manageSponsorUC, getSponsorPublicDataUC, sponsorLogoUpload);

// Verificação de e-mail por código (cadastro/login com e-mail e senha)
const mailService = new MailService(process.env, { keyFileConfig: KEY_FILE_CONFIG.resend });
const emailVerificationService = new EmailVerificationService({ db, admin, mailService });
const emailVerificationCtrl = new EmailVerificationController(emailVerificationService);

// Alertas do Rio Acre por e-mail (opt-in com confirmação e cancelamento)
const rioCameraSnapshots = new CameraSnapshotService({
    http: axios,
    cameraCache, // status online/offline vem da varredura (o cadastro do Firestore não tem status)
    cameraRepo,
    codes: (process.env.RIO_ALERT_CAMERAS || '001334,001426').split(',').map((c) => c.trim()).filter(Boolean),
    baseUrl: process.env.SITE_BASE_URL || 'https://camerasriobranco.com.br',
    dir: path.join(PUBLIC_FOLDER, 'uploads', 'alertas'),
    minKb: CONFIG.MIN_IMAGE_SIZE_KB
});
const rioChart = new RiverChartService({
    rioService: rioAcreService,
    baseUrl: process.env.SITE_BASE_URL || 'https://camerasriobranco.com.br',
    dir: path.join(PUBLIC_FOLDER, 'uploads', 'alertas')
});
const rioAlertService = new RioAlertService({
    repo: new FirebaseAlertSubscriberRepository(db),
    mailService,
    rioService: rioAcreService,
    // Com o bloqueio ligado o e-mail sai sem fotos de câmera (só nível e gráfico); a limpeza de arquivos antigos continua.
    cameras: {
        capture: (tag) => (camerasBloqueadas(cameraCtrl._siteConfig) ? Promise.resolve({ images: [], skipped: [] }) : rioCameraSnapshots.capture(tag)),
        cleanup: (dias) => rioCameraSnapshots.cleanup(dias)
    },
    chart: rioChart,
    tokenSecret: KEY_FILE_CONFIG.tokenSecret,
    baseUrl: process.env.SITE_BASE_URL
});
const alertCtrl = new AlertController(rioAlertService);

// Perfis de visitantes: tempo no site, páginas e câmeras assistidas (sessão = aba do navegador)
// Só pessoas logadas entram nos perfis: anônimos podem ser robôs ou a mesma pessoa abrindo o site várias vezes.
const visitors = new VisitorSessionService({ repo: new FirebaseVisitorSessionRepository(db, admin), options: { requireLogin: true } });
const visitorCtrl = new VisitorController(visitors);

/** Identificador da sessão: a aba do navegador; sem ela, uma assinatura anônima do aparelho. */
const visitorTab = (req) => {
    const tab = req.query && req.query.tabId;
    return typeof tab === 'string' && /^[\w-]{6,80}$/.test(tab) ? tab : null;
};
const visitorSid = (req, ip, uid = null) => {
    if (uid) return 'u_' + String(uid).replace(/[^\w-]/g, '').slice(0, 40); // logado: uma sessão por pessoa, em qualquer aba
    return visitorTab(req) || 'ip_' + nodeCrypto.createHash('sha1').update(`${ip}|${req.headers['user-agent'] || ''}`).digest('hex').slice(0, 12);
};

/** Dados do aparelho e da região, sem IP completo e sem identificar ninguém. */
const visitorMeta = (req, ip) => {
    const ua = req.headers['user-agent'] || '';
    if (VisitorSessionService.isBot(ua)) return { bot: true };
    const geo = resolveLocation(ip, req.headers) || {};
    const dev = resolveDevice(ua, 0) || {};
    return {
        device: dev.device, browser: dev.browser, os: dev.os,
        city: geo.city, region: geo.region, country: geo.country,
        ipMasked: maskIp(ip)
    };
};
if (mailService.driver === 'console') {
    console.warn('[AVISO] MODO DE TESTE (MAIL_DRIVER=console): nenhum e-mail é enviado; os códigos de verificação aparecem neste log.');
} else if (!mailService.isConfigured()) {
    console.warn(`[AVISO] Envio de e-mail NÃO configurado (defina RESEND_API_KEY ou SMTP_HOST/SMTP_USER/SMTP_PASS). Cadastros e logins com e-mail/senha não conseguirão receber o código de verificação.${mailService.disabledReason ? ' ' + mailService.disabledReason : ''}`);
} else {
    console.log(`✔ Envio de e-mail de verificação via ${mailService.driver}`);
}

// ─── Observer: Conecta Scanner → Cache ───────────────────────────────────────
scheduler.on('scan:complete', async ({ statuses }) => {
    const allCameras = await cameraRepo.findAll();
    cameraCache.update(statuses, allCameras);
});

// ─── Express App ─────────────────────────────────────────────────────────────
const app = express();

// ─── Bloqueio de IPs de ataque (primeiro de tudo: quem está na lista não chega a nada do site) ───────────────────
const { lista: ipBloqueados, invalidos: ipsInvalidos } = criarListaPadrao();
if (ipsInvalidos.length) console.warn(`[SEGURANÇA] BLOCKED_IPS: entradas ignoradas por serem inválidas: ${ipsInvalidos.join(', ')}`);
const _bloqueioAvisado = new Map();   // ip -> última vez que avisamos no log (1 aviso por hora, para não encher o painel)
app.use(ipBlockMiddleware(ipBloqueados, getClientIp, {
    onBan: (ip, url) => console.warn(`[SEGURANÇA] IP ${ip} banido por 24 h: sondou caminhos de scanner (último: ${String(url).slice(0, 80)})`),
    onBlock: (ip) => {
        const t = Date.now();
        if (t - (_bloqueioAvisado.get(ip) || 0) < 3600000) return;
        if (_bloqueioAvisado.size > 2000) _bloqueioAvisado.clear();
        _bloqueioAvisado.set(ip, t);
        console.warn(`[SEGURANÇA] IP ${ip} bloqueado (403)`);
    }
}));

app.use(helmet({
    contentSecurityPolicy: false,
    crossOriginEmbedderPolicy: false,
    crossOriginResourcePolicy: false,
    crossOriginOpenerPolicy: { policy: 'same-origin-allow-popups' },
    originAgentCluster: false,
    frameguard: { action: 'sameorigin' },  // bloqueia iframes por padrão
    referrerPolicy: { policy: 'same-origin' } // o painel precisa saber de que página veio a imagem da câmera (isenção de admin); nada vai para sites de fora
}));

app.use((req, res, next) => {
    res.setHeader('Permissions-Policy', permissionsPolicy(req.path));
    next();
});

// Plano de contingência: o aviso das câmeras é escrito dentro do HTML de toda página pública (sem depender de JavaScript).
app.use(noticeMiddleware(() => cameraCtrl._siteConfig));

// ─── Middleware: libera iframes apenas para /embed/* ──────────────────────────
app.use('/embed', (req, res, next) => {
    // Remove o X-Frame-Options herdado do Helmet e permite qualquer origem
    res.removeHeader('X-Frame-Options');
    res.setHeader('Content-Security-Policy', "frame-ancestors *");
    next();
});

const allowedOrigins = [
    CONFIG.SITE_BASE_URL,
    `https://${CONFIG.SITE_DOMAIN}`,
    'http://localhost:3001',
    'http://127.0.0.1:3001',
    'http://10.10.0.71:3001',
    'http://10.10.0.71'
].filter(Boolean);

const allowedOriginSet = new Set(allowedOrigins);

app.use(cors({
    origin(origin, callback) {
        if (!origin) return callback(null, true);
        if (allowedOriginSet.has(origin)) return callback(null, true);
        if (/^https:\/\/([a-z0-9-]+\.)?camerasriobranco\.(com\.br|site)$/.test(origin)) return callback(null, true);
        if (/^https?:\/\/(localhost|127\.0\.0\.1|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(1[6-9]|2\d|3[0-1])\.\d+\.\d+)(:\d+)?$/.test(origin)) {
            return callback(null, true);
        }
        return callback(null, false);
    },
    credentials: true
}));

app.use(express.json({ limit: CONFIG.JSON_BODY_LIMIT }));
app.use(tarpit);
app.use((req, res, next) => {
    // Evita cache persistente de HTML, JS e CSS para refletir alterações instantaneamente no navegador
    if (req.path === '/' || req.path.endsWith('.html') || req.path.endsWith('.js') || req.path.endsWith('.css') || req.path.startsWith('/script/') || req.path.startsWith('/css/')) {
        res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
        res.setHeader('Pragma', 'no-cache');
        res.setHeader('Expires', '0');
    }
    const start = Date.now();
    res.on('finish', () => {
        const duration = Date.now() - start;
        metrics.recordRequest(duration, res.statusCode >= 500);
        // Evita poluir console e buffer de logs com transmissões contínuas e healthchecks
        if (!req.originalUrl.startsWith('/stream/camera') && !req.originalUrl.startsWith('/proxy/camera') && !req.originalUrl.startsWith('/api/presence') && req.originalUrl !== '/health') {
            console.log(`[${new Date().toISOString()}] ${req.method} ${req.originalUrl} → ${res.statusCode} (${duration}ms)`);
        }
    });
    next();
});

// ─── Firebase Session Cookie Auth ───────────────────────────────────────────
app.post('/api/auth/session-login', async (req, res) => {
    const idToken = req.body?.idToken;
    if (!idToken) return res.status(400).json({ error: 'Token não fornecido.' });

    try {
        const decoded = await admin.auth().verifyIdToken(idToken);
        if (!isVerifiedAdmin(decoded)) {
            return res.status(403).json({ error: 'Permissões insuficientes.' });
        }

        const expiresIn = 60 * 60 * 24 * 5 * 1000; // 5 dias
        const sessionCookie = await admin.auth().createSessionCookie(idToken, { expiresIn });

        const isHttps = req.secure || req.headers['x-forwarded-proto'] === 'https';
        res.setHeader('Set-Cookie', `__session=${sessionCookie}; Max-Age=${expiresIn / 1000}; Path=/; HttpOnly; SameSite=Lax${isHttps ? '; Secure' : ''}`);
        res.json({ success: true });
    } catch (error) {
        console.error('[SESSION_LOGIN_ERROR]', error.message);
        res.status(401).json({ error: 'Falha ao criar sessão de administrador.' });
    }
});

app.post('/api/auth/session-logout', (req, res) => {
    res.setHeader('Set-Cookie', `__session=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax`);
    res.json({ success: true });
});

// ─── Verificação de e-mail por código ────────────────────────────────────────
const sendCodeLimiter = createRateLimiter({
    windowMs: 60 * 1000,
    max: 10,
    message: 'Muitos pedidos de código. Aguarde um minuto e tente novamente.'
});
const verifyCodeLimiter = createRateLimiter({
    windowMs: 60 * 1000,
    max: 20,
    message: 'Muitas tentativas. Aguarde um minuto e tente novamente.'
});

app.post('/api/auth/send-code', sendCodeLimiter, verifyAuthAllowUnverified, emailVerificationCtrl.sendCode);
app.post('/api/auth/verify-code', verifyCodeLimiter, verifyAuthAllowUnverified, emailVerificationCtrl.verifyCode);

// ─── Well-known / App Links ───────────────────────────────────────────────────
app.get('/.well-known/assetlinks.json', async (req, res) => {
    const filePath = path.join(PUBLIC_FOLDER, '.well-known', 'assetlinks.json');
    try {
        res.setHeader('Content-Type', 'application/json');
        res.status(200).send(fs.readFileSync(filePath, 'utf8'));
    } catch {
        res.status(200).json([{
            relation: ['delegate_permission/common.handle_all_urls'],
            target: {
                namespace: 'android_app',
                package_name: 'com.gabvictor.camrb',
                sha256_cert_fingerprints: ['95:B7:14:22:06:61:38:B2:46:32:45:18:72:7B:B4:0F:85:4B:0C:24:CF:DE:2C:FD:E4:39:3F:BC:7A:88:8C:34']
            }
        }]);
    }
});

app.get(['/apple-app-site-association', '/.well-known/apple-app-site-association'], (req, res) => {
    const teamId = process.env.APPLE_TEAM_ID;
    const bundleId = process.env.IOS_BUNDLE_ID;
    const details = (teamId && bundleId)
        ? [{ appID: `${teamId}.${bundleId}`, paths: ['/camera*', '/camera.html*'] }]
        : [];
    res.setHeader('Content-Type', 'application/json');
    res.json({ applinks: { apps: [], details } });
});

// ─── SSR: Homepage com Injeção Instantânea de Câmeras e Tema ──────────────────
const escapeHtml = (value = '') => String(value || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

function renderSsrCameraCard(camera) {
    const isOnline = camera.status === 'online';
    const imageUrl = isOnline ? `/proxy/camera/${escapeHtml(camera.codigo)}` : `/assets/offline.png`;
    const viewsBadge = camera.views > 0
        ? `<span class="flex items-center text-xs font-medium text-gray-500 dark:text-gray-400 bg-gray-100 dark:bg-gray-700 px-2 py-0.5 rounded" title="${camera.views} visualizações"><i data-lucide="eye" class="w-3 h-3 mr-1 opacity-70"></i>${camera.views}</span>`
        : '';
    const isRio = ['001426', '001334'].includes(camera.codigo);

    return `
        <div class="camera-card group flex flex-col bg-white dark:bg-gray-800 rounded-xl shadow-sm hover:shadow-md border border-gray-200 dark:border-gray-700 hover:border-indigo-400 dark:hover:border-indigo-500 transition-all duration-200 overflow-hidden cursor-pointer" data-codigo="${escapeHtml(camera.codigo)}" data-status="${escapeHtml(camera.status)}">
            <div class="relative w-full aspect-video bg-gray-900 overflow-hidden">
                <div class="w-full h-full">
                    <img src="${imageUrl}" alt="Câmera ${escapeHtml(camera.nome)}" class="w-full h-full object-cover group-hover:scale-105 transition-transform duration-300 ease-out" loading="lazy" onerror="this.src='/assets/offline.png'">
                    <div class="absolute inset-0 bg-gradient-to-t from-black/60 via-transparent to-transparent opacity-0 group-hover:opacity-100 transition-opacity duration-200"></div>
                    <div class="absolute inset-0 flex items-center justify-center opacity-0 group-hover:opacity-100 transition-opacity duration-200 pointer-events-none">
                        <span class="bg-white/90 dark:bg-gray-900/90 text-gray-900 dark:text-white text-xs font-semibold px-3 py-1.5 rounded-lg shadow flex items-center gap-1.5">
                            <i data-lucide="play" class="w-3.5 h-3.5 text-indigo-600"></i>
                            Ver câmera
                        </span>
                    </div>
                </div>
                <div class="absolute top-2 left-2 flex items-center gap-1.5 pointer-events-none z-20 flex-wrap">
                    ${isOnline ? `
                        <span class="inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-bold rounded bg-black/75 text-emerald-400 border border-emerald-500/40 shadow-sm">
                            <span class="w-2 h-2 rounded-full bg-emerald-400 animate-pulse"></span>
                            Ao Vivo
                        </span>
                    ` : `
                        <span class="inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-bold rounded bg-black/75 text-red-400 border border-red-500/40 shadow-sm">
                            <span class="w-2 h-2 rounded-full bg-red-400"></span>
                            Offline
                        </span>
                    `}
                    ${isRio ? `
                        <span class="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-extrabold rounded bg-blue-900/80 text-cyan-300 border border-cyan-400/40 shadow-sm">
                            <i data-lucide="waves" class="w-3 h-3 text-cyan-300"></i>
                            Rio Acre
                        </span>
                    ` : ''}
                </div>
                <div class="absolute top-2 right-2 z-20">
                    <button title="Favoritar câmera" class="favorite-btn p-2.5 rounded-lg bg-black/60 hover:bg-black/80 text-white shadow transition-all active:scale-95 cursor-pointer">
                        <i data-lucide="star" class="w-4 h-4 pointer-events-none text-white"></i>
                    </button>
                </div>
            </div>
            <div class="p-3.5 flex-grow flex flex-col justify-between gap-2.5 bg-white dark:bg-gray-800">
                <span class="font-semibold text-gray-900 dark:text-white truncate text-base leading-snug group-hover:text-indigo-600 dark:group-hover:text-indigo-400 transition-colors" title="${escapeHtml(camera.nome)}">
                    ${escapeHtml(camera.nome)}
                </span>
                <div class="flex justify-between items-center gap-2 pt-2 border-t border-gray-100 dark:border-gray-700/60">
                    <span class="text-xs font-medium text-gray-500 dark:text-gray-400 bg-gray-100 dark:bg-gray-700/80 px-2 py-1 rounded truncate max-w-[140px]" title="${escapeHtml(camera.categoria)}">
                        ${escapeHtml(camera.categoria)}
                    </span>
                    <div class="flex items-center gap-1.5">
                        ${viewsBadge}
                        <span class="flex items-center gap-1 px-2.5 py-1 rounded-md bg-indigo-50 dark:bg-indigo-900/30 group-hover:bg-indigo-600 group-hover:text-white dark:group-hover:bg-indigo-600 dark:group-hover:text-white text-indigo-600 dark:text-indigo-400 text-xs font-medium transition-colors" title="Abrir câmera">
                            <span class="hidden sm:inline">Ver</span>
                            <i data-lucide="chevron-right" class="w-3.5 h-3.5"></i>
                        </span>
                    </div>
                </div>
            </div>
        </div>
    `;
}

const serveIndexPage = (req, res) => {
    let html;
    try {
        html = fs.readFileSync(path.join(PUBLIC_FOLDER, 'index.html'), 'utf8');
    } catch {
        return res.status(500).send('Erro interno ao carregar a página inicial.');
    }

    html = applySsrTheme(html, req);

    const allPublicCameras = cameraCache.getAll().filter(c => c.level === 1 || !c.level).map(cam => ({
        ...cam,
        views: metrics.topCameras[cam.codigo] || 0
    }));

    const totalCount = allPublicCameras.length;
    const onlineCameras = allPublicCameras.filter(c => c.status === 'online');
    const onlineCount = onlineCameras.length;
    const offlineCount = totalCount - onlineCount;

    // Preenche os contadores reais diretamente no HTML antes do envio
    html = html
        .replace(/(<span id="count-online"[^>]*>)[^<]*(<\/span>)/, `$1${onlineCount}$2`)
        .replace(/(<span id="count-all"[^>]*>)[^<]*(<\/span>)/, `$1${totalCount}$2`)
        .replace(/(<span id="count-offline"[^>]*>)[^<]*(<\/span>)/, `$1${offlineCount}$2`)
        .replace(/(<span id="count-online-header"[^>]*>)[^<]*(<\/span>)/, `$1${onlineCount}$2`)
        .replace(/(<span id="count-all-header"[^>]*>)[^<]*(<\/span>)/, `$1${totalCount}$2`);

    // Renderização SSR dos cards iniciais (primeiras 20 câmeras online) para renderização instantânea em 0ms
    const initialList = onlineCameras.length > 0 ? onlineCameras : allPublicCameras;
    const initialCards = initialList.slice(0, 20);
    const initialCardsHtml = initialCards.map(cam => renderSsrCameraCard(cam)).join('\n');
    html = html.replace(/(<main id="camera-grid"[^>]*>)([\s\S]*?)(<\/main>)/, `$1\n${initialCardsHtml}\n$3`);

    // Pré-renderiza categorias
    const categories = [...new Set(onlineCameras.map(c => (c.categoria || '').trim()))]
        .filter(c => c.length > 0)
        .sort();
    const categoryButtonsHtml = [
        '<button data-filter-group="category" data-filter="all" class="filter-chip active-chip">Todas</button>',
        ...categories.map(cat => {
            const count = onlineCameras.filter(c => (c.categoria || '').trim() === cat).length;
            return `<button data-filter-group="category" data-filter="${escapeHtml(cat)}" class="filter-chip">${escapeHtml(cat)} (${count})</button>`;
        })
    ].join('\n');
    html = html.replace(/(<div id="category-filters"[^>]*>)([\s\S]*?)(<\/div>)/, `$1\n${categoryButtonsHtml}\n$3`);

    // Injeta dados de câmeras no script do head para hidratação no cliente
    const injectedScript = `<script>window.INITIAL_CAMERAS = ${JSON.stringify(allPublicCameras)};</script>`;
    html = html.replace('</head>', `${injectedScript}\n</head>`);

    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(html);
};

app.get('/', serveIndexPage);
app.get('/index.html', serveIndexPage);

// ─── SSR: Camera Page ─────────────────────────────────────────────────────────
const serveCameraPage = async (req, res) => {
    const code = req.query.code || req.params.code;
    const protocol = req.headers['x-forwarded-proto'] || req.protocol;
    const baseUrl = `${protocol}://${req.get('host')}`;

    let html;
    try { html = fs.readFileSync(path.join(PUBLIC_FOLDER, 'camera.html'), 'utf8'); }
    catch { return res.status(500).send('Erro interno ao carregar a página.'); }

    html = applySsrTheme(html, req);
    metrics.recordPageView(code);
    html = html.replace('<head>', `<head>\n    <base href="${baseUrl}/">`);

    const camera = cameraCache.findByCode(code) || cameraRepo.getCached().find(c => c.codigo === code);
    if (camera?.level === 3) return res.redirect(301, '/');

    if (!camera) {
        const errorPath = path.join(PUBLIC_FOLDER, '404.html');
        try {
            let errorHtml = fs.readFileSync(errorPath, 'utf8');
            errorHtml = applySsrTheme(errorHtml, req);
            return res.status(404).setHeader('Content-Type', 'text/html; charset=utf-8').send(errorHtml);
        } catch {
            return res.status(404).sendFile(errorPath);
        }
    }

    const title = `🔴 Ao Vivo: ${camera.nome} | Câmeras Rio Branco`;
    const description = `Assista agora às imagens em tempo real da câmera ${camera.nome}. Monitoramento de trânsito e segurança 24h em Rio Branco, Acre.`;
    const canonical = `${baseUrl}/camera/${camera.codigo}`;
    const isOnline = camera.status === 'online';
    const imageUrl = isOnline ? `${baseUrl}/proxy/camera/${camera.codigo}?t=${Date.now()}` : `${baseUrl}/assets/offline.png`;
    const staticSnapshotUrl = `${baseUrl}/proxy/camera/${camera.codigo}`;

    const metaMap = [
        [/<title>.*?<\/title>/is, `<title>${title}</title>`],
        [/<meta\s+name=["']description["']\s+content=["'][^"']*["']>/is, `<meta name="description" content="${description}">`],
        [/<link\s+rel=["']canonical["']\s+href=["'][^"']*["']>/is, `<link rel="canonical" href="${canonical}">`],
        [/<meta\s+name=["']robots["']\s+content=["'][^"']*["']>/is, `<meta name="robots" content="index, follow, max-snippet:-1, max-image-preview:large, max-video-preview:-1">`],
        [/<meta\s+property=["']og:title["']\s+content=["'][^"']*["']>/is, `<meta property="og:title" content="${title}">`],
        [/<meta\s+property=["']og:description["']\s+content=["'][^"']*["']>/is, `<meta property="og:description" content="${description}">`],
        [/<meta\s+property=["']og:url["']\s+content=["'][^"']*["']>/is, `<meta property="og:url" content="${canonical}">`],
        [/<meta\s+property=["']og:image["']\s+content=["'][^"']*["']>/is, `<meta property="og:image" content="${imageUrl}">`],
        [/<meta\s+property=["']og:image:secure_url["']\s+content=["'][^"']*["']>/is, `<meta property="og:image:secure_url" content="${imageUrl}">`],
        [/<meta\s+property=["']twitter:title["']\s+content=["'][^"']*["']>/is, `<meta property="twitter:title" content="${title}">`],
        [/<meta\s+property=["']twitter:description["']\s+content=["'][^"']*["']>/is, `<meta property="twitter:description" content="${description}">`],
        [/<meta\s+property=["']twitter:url["']\s+content=["'][^"']*["']>/is, `<meta property="twitter:url" content="${canonical}">`],
        [/<meta\s+property=["']twitter:image["']\s+content=["'][^"']*["']>/is, `<meta property="twitter:image" content="${imageUrl}">`]
    ];
    metaMap.forEach(([pattern, replacement]) => {
        html = html.replace(pattern, replacement);
    });

    if (isOnline) {
        html = html
            .replace('Verificando status...', 'Online')
            .replace('text-sm font-medium text-gray-500 dark:text-gray-400 tracking-wide', 'text-sm font-medium text-emerald-600 dark:text-emerald-400 font-bold tracking-wide')
            .replace('bg-gray-300 dark:bg-gray-600', 'bg-emerald-500')
            .replace('animate-ping absolute inline-flex h-full w-full rounded-full bg-emerald-400 opacity-75 hidden', 'animate-ping absolute inline-flex h-full w-full rounded-full bg-emerald-400 opacity-75');
    }

    const structuredData = {
        '@context': 'https://schema.org',
        '@graph': [
            {
                '@type': 'VideoObject',
                name: title,
                description,
                thumbnailUrl: [staticSnapshotUrl, `${baseUrl}/assets/camrb.png`],
                uploadDate: new Date().toISOString(),
                contentUrl: `${baseUrl}/proxy/camera/${camera.codigo}`,
                embedUrl: `${baseUrl}/embed/${camera.codigo}`,
                isLiveBroadcast: true,
                publication: {
                    '@type': 'BroadcastEvent',
                    isLiveBroadcast: true,
                    startDate: new Date().toISOString()
                }
            },
            {
                '@type': 'BreadcrumbList',
                itemListElement: [
                    {
                        '@type': 'ListItem',
                        position: 1,
                        name: 'Início',
                        item: `${baseUrl}/`
                    },
                    {
                        '@type': 'ListItem',
                        position: 2,
                        name: 'Câmeras',
                        item: `${baseUrl}/`
                    },
                    {
                        '@type': 'ListItem',
                        position: 3,
                        name: camera.nome,
                        item: canonical
                    }
                ]
            }
        ]
    };

    const sponsor = await sponsorRepo.findByCameraCode(code);
    if (sponsor) {
        html = html.replace('</head>', `<script>window.SERVER_CAM_SPONSOR = ${JSON.stringify(sponsor.toPublicJSON())};</script>\n</head>`);
    }

    html = html
        .replace('</head>', `<script>window.SERVER_CAM_CODE = "${code}";</script>\n</head>`)
        .replace('</head>', `<script type="application/ld+json">${JSON.stringify(structuredData)}</script>\n</head>`)
        .replace(/<img id="camera-feed" src="[^"]*"/, `<img id="camera-feed" src="${isOnline ? `${baseUrl}/proxy/camera/${camera.codigo}` : `${baseUrl}/assets/offline.png`}"`);

    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(html);
};

// Gerenciador central de transmissão MJPEG contínua de alta velocidade (Multipart/x-mixed-replace)
const mjpegStreams = new Map();

// Cache em memória de snapshots estáticos de curtíssima duração (TTL 3s) para resposta instantânea (0ms)
const snapshotCache = new Map();

// Gerenciador de presença em tempo real de todas as páginas do site
const sitePresence = new Map(); // chave: res (Response), valor: viewerInfo object

// ─── Camera Proxy ─────────────────────────────────────────────────────────────
// ─── Bloqueio das imagens das câmeras (configuração `camerasBloqueadas`, ligada por padrão) ─────────────────────
/** O pedido é de um administrador, vindo do painel? (token no pedido ou cookie de sessão, e só se partir de /admin ou /dashboard) */
const requestIsAdmin = async (req) => {
    if (!pedidoDoPainel(req)) return false; // páginas públicas e endereços abertos direto não ganham a isenção de admin
    try {
        const token = req.query.token || (req.headers.authorization?.startsWith('Bearer ') ? req.headers.authorization.split('Bearer ')[1] : null);
        if (token) return isVerifiedAdmin(await admin.auth().verifyIdToken(token));
        const cookies = parseCookies(req);
        if (cookies.__session) return isVerifiedAdmin(await admin.auth().verifySessionCookie(cookies.__session, true));
    } catch (_) { /* sem login válido: não é admin */ }
    return false;
};

/** Pode receber a imagem de câmera? Só o painel de administração passa enquanto o bloqueio estiver ligado (inclusive as câmeras do rio). */
const cameraImageAllowed = async (req) => {
    if (podeVerCamera({ config: cameraCtrl._siteConfig })) return true;
    return requestIsAdmin(req);
};

const sendCamerasBlocked = (res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.status(451).type('text/plain; charset=utf-8').send(MENSAGEM_BLOQUEIO);
};

const proxyCameraHandler = async (req, res) => {
    const code = req.params.code || req.query.code;
    if (!code || !/^\d{6}$/.test(code)) return res.status(400).send('Código inválido.');
    if (!(await cameraImageAllowed(req))) return sendCamerasBlocked(res);

    const camera = cameraRepo.getCached().find(c => c.codigo === code);
    if (camera?.level === 3) {
        const token = req.query.token || (req.headers.authorization?.startsWith('Bearer ') ? req.headers.authorization.split('Bearer ')[1] : null);
        let isAdminUser = false;
        if (token) {
            try {
                const decoded = await admin.auth().verifyIdToken(token);
                if (isVerifiedAdmin(decoded)) isAdminUser = true;
            } catch (_) { }
        }
        if (!isAdminUser) return res.status(403).send('Acesso negado.');
    }

    // 1. Se houver stream MJPEG ativo para esta câmera, usa o frame mais recente em memória (0ms)
    const activeStream = mjpegStreams.get(code);
    if (activeStream && activeStream.lastFrame) {
        res.setHeader('Cache-Control', 'public, max-age=3, stale-while-revalidate=5');
        res.setHeader('Content-Type', 'image/jpeg');
        res.setHeader('Access-Control-Allow-Origin', '*');
        return res.send(activeStream.lastFrame);
    }

    // 2. Se houver snapshot recente em cache (< 3 segundos), responde instantaneamente (0ms)
    const cached = snapshotCache.get(code);
    if (cached && (Date.now() - cached.timestamp < 3500)) {
        res.setHeader('Cache-Control', 'public, max-age=3, stale-while-revalidate=5');
        res.setHeader('Content-Type', cached.contentType || 'image/jpeg');
        res.setHeader('Access-Control-Allow-Origin', '*');
        return res.send(cached.buffer);
    }

    const url = `https://cameras.riobranco.ac.gov.br/api/camera?code=${code}&timestamp=${Date.now()}`;
    try {
        const response = await axios.get(url, {
            responseType: 'arraybuffer',
            timeout: 6000,
            headers: {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
                'Referer': 'https://deolhonotransito.riobranco.ac.gov.br',
                'Origin': 'https://deolhonotransito.riobranco.ac.gov.br',
                'Accept': 'image/jpeg,image/webp,image/*,*/*'
            }
        });
        const dataLength = response.data ? Buffer.byteLength(response.data) : 0;
        if (dataLength / 1024 < CONFIG.MIN_IMAGE_SIZE_KB || dataLength === 20500) {
            return res.status(404).sendFile(ERROR_IMAGE_PATH);
        }

        const contentType = response.headers['content-type'] || 'image/jpeg';
        snapshotCache.set(code, {
            buffer: response.data,
            contentType,
            timestamp: Date.now()
        });

        // Limita tamanho do snapshotCache para economizar RAM
        if (snapshotCache.size > 80) {
            const oldestKey = snapshotCache.keys().next().value;
            snapshotCache.delete(oldestKey);
        }

        res.setHeader('Cache-Control', 'public, max-age=3, stale-while-revalidate=5');
        res.setHeader('Content-Type', contentType);
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.send(response.data);
        metrics.recordProxySuccess();
    } catch {
        metrics.recordProxyFailure();
        res.status(502).sendFile(ERROR_IMAGE_PATH);
    }
};

function getOrCreateCameraStream(code) {
    if (mjpegStreams.has(code)) {
        return mjpegStreams.get(code);
    }

    const streamInfo = {
        subscribers: new Map(), // chave: res (Response), valor: viewerInfo object
        timer: null,
        lastFrame: null,
        isFetching: false
    };

    const fetchAndBroadcast = async () => {
        if (streamInfo.subscribers.size === 0) {
            if (streamInfo.timer) clearTimeout(streamInfo.timer);
            streamInfo.lastFrame = null;
            mjpegStreams.delete(code);
            return;
        }

        let nextDelay = 600;
        if (!streamInfo.isFetching) {
            streamInfo.isFetching = true;
            try {
                const response = await axios.get(`https://cameras.riobranco.ac.gov.br/api/camera?code=${code}&timestamp=${Date.now()}`, {
                    responseType: 'arraybuffer',
                    timeout: 5000,
                    headers: {
                        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
                        'Referer':    'https://deolhonotransito.riobranco.ac.gov.br',
                        'Origin':     'https://deolhonotransito.riobranco.ac.gov.br',
                        'Accept':     'image/jpeg,*/*'
                    }
                });

                const frameLength = response.data ? Buffer.byteLength(response.data) : 0;
                if (frameLength / 1024 >= CONFIG.MIN_IMAGE_SIZE_KB && frameLength !== 20500) {
                    const frameData = Buffer.from(response.data);
                    streamInfo.lastFrame = frameData;

                    // Alimenta o cache de snapshots para que qualquer requisição /proxy/camera receba 0ms
                    snapshotCache.set(code, {
                        buffer: frameData,
                        contentType: 'image/jpeg',
                        timestamp: Date.now()
                    });

                    const header = `--myboundary\r\nContent-Type: image/jpeg\r\nContent-Length: ${frameData.length}\r\n\r\n`;
                    for (const [clientRes] of streamInfo.subscribers.entries()) {
                        try {
                            if (!clientRes.writableEnded && !clientRes.closed && !clientRes.destroyed) {
                                // Controle de Backpressure: se o cliente tiver mais de 256KB enfileirados, pula o frame para evitar acúmulo na RAM
                                if (clientRes.writableLength > 256 * 1024) {
                                    continue;
                                }
                                clientRes.write(header);
                                clientRes.write(frameData);
                                clientRes.write('\r\n');
                            } else {
                                streamInfo.subscribers.delete(clientRes);
                            }
                        } catch (_) {
                            streamInfo.subscribers.delete(clientRes);
                        }
                    }
                }

                let configuredInterval = 0;
                if (cameraCtrl && typeof cameraCtrl.getStreamIntervalMs === 'function') {
                    const rawVal = cameraCtrl.getStreamIntervalMs();
                    if (typeof rawVal === 'number' && Number.isFinite(rawVal)) {
                        configuredInterval = Math.max(0, rawVal);
                    }
                }
                nextDelay = configuredInterval;
            } catch (_) {
                // Se a prefeitura demorar ou oscilar, aguarda 1.5s antes de tentar novamente
                nextDelay = 1500;
            } finally {
                streamInfo.isFetching = false;
            }
        }

        if (streamInfo.subscribers.size > 0) {
            if (nextDelay === 0) {
                setImmediate(fetchAndBroadcast);
            } else {
                streamInfo.timer = setTimeout(fetchAndBroadcast, nextDelay);
            }
        } else {
            if (streamInfo.timer) clearTimeout(streamInfo.timer);
            streamInfo.lastFrame = null;
            mjpegStreams.delete(code);
        }
    };

    streamInfo.timer = setTimeout(fetchAndBroadcast, 0);
    mjpegStreams.set(code, streamInfo);
    return streamInfo;
}

const streamCameraHandler = async (req, res) => {
    const code = req.params.code || req.query.code;
    if (!code || !/^\d{6}$/.test(code)) return res.status(400).send('Código inválido.');
    if (!(await cameraImageAllowed(req))) return sendCamerasBlocked(res);

    const camera = cameraRepo.getCached().find(c => c.codigo === code);
    
    // Identificação do espectador: Logado com conta ou Anônimo
    const viewerInfo = {
        name: 'Anônimo',
        email: null,
        isLoggedIn: false,
        ip: getClientIp(req),
        connectedAt: new Date().toISOString()
    };

    const token = req.query.token || (req.headers.authorization?.startsWith('Bearer ') ? req.headers.authorization.split('Bearer ')[1] : null);
    if (token) {
        try {
            const decoded = await admin.auth().verifyIdToken(token);
            viewerInfo.name = decoded.name || (decoded.email ? decoded.email.split('@')[0] : 'Usuário Logado');
            viewerInfo.email = decoded.email || null;
            viewerInfo.uid = decoded.uid || null;
            viewerInfo.isLoggedIn = true;
        } catch (_) {}
    } else {
        const cookies = parseCookies(req);
        if (cookies.__session) {
            try {
                const decoded = await admin.auth().verifySessionCookie(cookies.__session, true);
                viewerInfo.name = decoded.name || (decoded.email ? decoded.email.split('@')[0] : 'Usuário Logado');
                viewerInfo.email = decoded.email || null;
                viewerInfo.uid = decoded.uid || null;
                viewerInfo.isLoggedIn = true;
            } catch (_) {}
        }
    }

    if (camera?.level === 3) {
        let isAdminUser = false;
        if (viewerInfo.isLoggedIn && isUserAdmin(viewerInfo.email)) {
            isAdminUser = true;
        }
        if (!isAdminUser) return res.status(403).send('Acesso negado.');
    }

    res.writeHead(200, {
        'Content-Type': 'multipart/x-mixed-replace; boundary=--myboundary',
        'Cache-Control': 'no-store, no-cache, must-revalidate, private',
        'Pragma': 'no-cache',
        'Connection': 'close',
        'Access-Control-Allow-Origin': '*'
    });

    const stream = getOrCreateCameraStream(code);

    if (stream.lastFrame) {
        try {
            res.write(`--myboundary\r\nContent-Type: image/jpeg\r\nContent-Length: ${stream.lastFrame.length}\r\n\r\n`);
            res.write(stream.lastFrame);
            res.write('\r\n');
        } catch (_) {}
    }

    stream.subscribers.set(res, viewerInfo);
    visitors.cameraOpened({
        tab: visitorTab(req),
        sid: visitorSid(req, viewerInfo.ip, viewerInfo.isLoggedIn ? viewerInfo.uid : null),
        connId: res,
        code,
        name: camera ? camera.nome : null,
        user: viewerInfo.isLoggedIn ? { uid: viewerInfo.uid, name: viewerInfo.name } : null,
        meta: visitorMeta(req, viewerInfo.ip)
    });

    const cleanupSubscriber = () => {
        visitors.cameraClosed(res);
        stream.subscribers.delete(res);
        if (stream.subscribers.size === 0) {
            if (stream.timer) clearTimeout(stream.timer);
            stream.lastFrame = null;
            mjpegStreams.delete(code);
        }
    };

    req.on('close', cleanupSubscriber);
    req.on('error', cleanupSubscriber);
    req.on('aborted', cleanupSubscriber);
    res.on('close', cleanupSubscriber);
    res.on('finish', cleanupSubscriber);
    res.on('error', cleanupSubscriber);
};

// ─── Rotas Especiais (SSR + Proxy + Stream) ──────────────────────────────────
app.get('/camera.html', (req, res) => {
    const code = req.query.code || req.query.id;
    if (code && /^\d{6}$/.test(code)) return res.redirect(301, `/camera/${code}`);
    return res.redirect(301, '/');
});
app.get('/camera', (req, res) => {
    const code = req.query.code || req.query.id;
    if (code && /^\d{6}$/.test(code)) return res.redirect(301, `/camera/${code}`);
    return res.redirect(301, '/');
});
app.get('/camera/:code', (req, res) => {
    if (!/^\d{6}$/.test(req.params.code)) return res.redirect(301, '/');
    serveCameraPage(req, res);
});
app.get('/proxy/camera', proxyCameraHandler);
app.get('/proxy/camera/:code', proxyCameraHandler);
app.get('/stream/camera', streamCameraHandler);
app.get('/stream/camera/:code', streamCameraHandler);

// ─── Rastreamento Global de Presença em Tempo Real (Todas as Páginas) ───────
const handlePresenceConnection = async (req, res) => {
    const rawPath = req.query.path || req.path || '/';
    const cleanPath = typeof rawPath === 'string' ? rawPath.split('?')[0] : '/';
    const tabId = req.query.tabId || null;

    // Deduplicação: se a mesma guia (tabId) já tinha uma conexão anterior aberta, encerra e remove
    if (tabId) {
        for (const [oldRes, oldViewer] of sitePresence.entries()) {
            if (oldViewer.tabId === tabId && oldRes !== res) {
                if (oldRes._presencePingTimer) {
                    clearInterval(oldRes._presencePingTimer);
                }
                try {
                    if (!oldRes.writableEnded && !oldRes.closed) {
                        oldRes.end();
                    }
                } catch (_) {}
                sitePresence.delete(oldRes);
            }
        }
    }

    const viewerInfo = {
        tabId: tabId || null,
        name: 'Anônimo',
        email: null,
        isLoggedIn: false,
        ip: getClientIp(req),
        connectedAt: new Date().toISOString(),
        path: cleanPath,
        pageTitle: req.query.title || 'Página',
        pageCode: req.query.code || 'PAGE',
        pageCategory: req.query.category || 'Navegação Web'
    };

    const token = req.query.token || (req.headers.authorization?.startsWith('Bearer ') ? req.headers.authorization.split('Bearer ')[1] : null);
    if (token) {
        try {
            const decoded = await admin.auth().verifyIdToken(token);
            viewerInfo.name = decoded.name || (decoded.email ? decoded.email.split('@')[0] : 'Usuário Logado');
            viewerInfo.email = decoded.email || null;
            viewerInfo.uid = decoded.uid || null;
            viewerInfo.isLoggedIn = true;
        } catch (_) {}
    } else {
        const cookies = parseCookies(req);
        if (cookies.__session) {
            try {
                const decoded = await admin.auth().verifySessionCookie(cookies.__session, true);
                viewerInfo.name = decoded.name || (decoded.email ? decoded.email.split('@')[0] : 'Usuário Logado');
                viewerInfo.email = decoded.email || null;
                viewerInfo.uid = decoded.uid || null;
                viewerInfo.isLoggedIn = true;
            } catch (_) {}
        }
    }

    res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache, no-transform',
        'Connection': 'keep-alive',
        'X-Accel-Buffering': 'no',
        'Access-Control-Allow-Origin': '*'
    });

    res.write(': connected\n\n');
    sitePresence.set(res, viewerInfo);
    visitors.pageOpened({
        tab: visitorTab(req),
        sid: visitorSid(req, viewerInfo.ip, viewerInfo.isLoggedIn ? viewerInfo.uid : null),
        connId: res,
        path: cleanPath,
        title: viewerInfo.pageTitle,
        user: viewerInfo.isLoggedIn ? { uid: viewerInfo.uid, name: viewerInfo.name } : null,
        meta: visitorMeta(req, viewerInfo.ip)
    });

    const pingInterval = setInterval(() => {
        try {
            if (res.writableEnded || res.closed) {
                clearInterval(pingInterval);
                sitePresence.delete(res);
                return;
            }
            res.write(': ping\n\n');
        } catch (_) {
            clearInterval(pingInterval);
            sitePresence.delete(res);
        }
    }, 10000);

    const cleanupPresence = () => {
        if (pingInterval) {
            clearInterval(pingInterval);
        }
        if (res._presencePingTimer) {
            clearInterval(res._presencePingTimer);
            res._presencePingTimer = null;
        }
        sitePresence.delete(res);
        visitors.pageClosed(res);
    };

    req.on('close', cleanupPresence);
    req.on('error', cleanupPresence);
    req.on('aborted', cleanupPresence);
    res.on('close', cleanupPresence);
    res.on('finish', cleanupPresence);
    res.on('error', cleanupPresence);
};

app.get('/api/presence/stream', handlePresenceConnection);
app.get('/api/presence/home', handlePresenceConnection);

// ─── Rotas Modulares ─────────────────────────────────────────────────────────
app.use('/', cameraRoutes(cameraCtrl));
app.use('/', sponsorRoutes(sponsorCtrl));
app.use('/', alertRoutes(alertCtrl));
app.use('/', visitorRoutes(visitorCtrl));
app.use('/api', adminRoutes(reportCtrl, dashboardCtrl, {
    healthCheckService,
    scheduler,
    cameraRepo,
    cameraCache,
    resourceMonitor,
    mjpegStreams,
    sitePresence,
    metrics,
    timelapseScheduler,
    rioAcreService
}));

// ─── System Resources API & SSE Stream (Protegida) ───────────────────────────
const { verifyAdmin } = require('./src/middlewares/security');

app.get('/api/admin/system-resources/stream', verifyAdmin, (req, res) => {
    res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache, no-transform',
        'Connection': 'keep-alive',
        'X-Accel-Buffering': 'no'
    });

    const sendSnapshot = () => {
        try {
            if (!res.writableEnded && !res.closed) {
                const data = resourceMonitor.getSystemResources(mjpegStreams, cameraRepo, metrics, timelapseScheduler, scheduler, rioAcreService, cameraCache, sitePresence);
                res.write(`data: ${JSON.stringify(data)}\n\n`);
            }
        } catch (_) {}
    };

    sendSnapshot();
    const interval = setInterval(sendSnapshot, 1000);

    req.on('close', () => {
        clearInterval(interval);
    });
});

app.get('/api/admin/system-resources', verifyAdmin, (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json(resourceMonitor.getSystemResources(mjpegStreams, cameraRepo, metrics, timelapseScheduler, scheduler, rioAcreService, cameraCache, sitePresence));
});

// ─── IPs banidos automaticamente (scanners de .env, wp-login.php etc. — ver src/application/ipBlocklist.js) ──
// A lista fixa (85.204.70.118 e BLOCKED_IPS) não aparece aqui: ela não expira e só sai tirando do código/ambiente.
app.get('/api/admin/security/ip-bans', verifyAdmin, (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json(ipBloqueados.activeBans().map(({ ip, until }) => ({ ip, ate: new Date(until).toISOString() })));
});

app.post('/api/admin/security/ip-bans/unban', verifyAdmin, (req, res) => {
    const ip = String(req.body?.ip || '').trim().slice(0, 64);
    if (!ip) return res.status(400).json({ error: 'Informe o IP.' });
    if (ipBloqueados.isFixed(ip)) return res.status(409).json({ error: 'Esse IP está na lista fixa (código/BLOCKED_IPS); não dá para tirar por aqui.' });
    const tinha = ipBloqueados.unban(ip);
    if (!tinha) return res.status(404).json({ error: 'Esse IP não está banido agora.' });
    console.log(`[SEGURANÇA] IP ${ip} desbanido manualmente pelo painel (${req.user?.email || req.user?.uid || 'admin'})`);
    res.json({ ok: true });
});

// ─── Health / Sync ───────────────────────────────────────────────────────────
app.get('/health', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const snap = scheduler.getStatus();
    res.json({
        status: 'ok',
        isScanning: snap.isScanning,
        nextScanTimestamp: snap.nextScanTimestamp,
        cachedCount: cameraCache.count,
        onlineCount: cameraCache.onlineCount,
        uptimeMs: Date.now() - metrics.startTime,
        metrics: metrics.getSnapshot()
    });
});

app.get('/api/sync-info', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const snap = scheduler.getStatus();
    res.json({
        updateInterval: CONFIG.UPDATE_INTERVAL_MS,
        nextScanTimestamp: snap.nextScanTimestamp,
        scanTimeoutOccurred: snap.scanTimeoutOccurred
    });
});

// ─── Robots.txt Dinâmico ──────────────────────────────────────────────────────
app.get('/robots.txt', (req, res) => {
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Cache-Control', 'public, max-age=86400');
    const robotsPath = path.join(PUBLIC_FOLDER, 'robots.txt');
    try {
        let content = fs.readFileSync(robotsPath, 'utf8');
        content = content.replace(/Sitemap: .*/, `Sitemap: ${CONFIG.SITE_BASE_URL}/sitemap.xml`);
        res.send(content);
    } catch {
        res.sendFile(robotsPath);
    }
});

// ─── Sitemap Dinâmico Otimizado (Google Search & Imagens) ────────────────────
app.get('/sitemap.xml', (req, res) => {
    res.setHeader('Content-Type', 'application/xml; charset=utf-8');
    res.setHeader('Cache-Control', 'public, max-age=3600, s-maxage=3600');
    res.setHeader('X-Robots-Tag', 'noindex');

    const baseUrl = CONFIG.SITE_BASE_URL;
    const lastMod = getRioBrancoDateStr();
    // Imagem morta no sitemap (404/451) é pior do que nenhuma: nunca aponta para uma câmera bloqueada
    // ou offline. Para o /rio, usa a câmera do rio que estiver online agora (Passarela ou Ponte Metálica).
    const bloqueadas = camerasBloqueadas(cameraCtrl._siteConfig);
    const statusDasCameras = bloqueadas ? [] : (cameraCache.getPublic ? cameraCache.getPublic() : cameraRepo.getCached());
    const estaOnline = (codigo) => statusDasCameras.some((c) => c.codigo === codigo && c.status === 'online');
    const imagemDoRio = !bloqueadas && (estaOnline('001334') ? `${baseUrl}/proxy/camera/001334` : estaOnline('001426') ? `${baseUrl}/proxy/camera/001426` : null);

    let xml = '<?xml version="1.0" encoding="UTF-8"?>\n';
    xml += '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"\n';
    xml += '        xmlns:image="http://www.google.com/schemas/sitemap-image/1.1">\n';

    // Páginas principais
    const staticPages = [
        { path: '', changefreq: 'daily', priority: '1.0', img: `${baseUrl}/assets/og-camrb.jpg`, title: 'Câmeras Rio Branco Ao Vivo 24h', caption: 'Monitoramento de trânsito e segurança em tempo real em Rio Branco, Acre' },
        { path: 'rio', changefreq: 'hourly', priority: '0.9', img: imagemDoRio, title: 'Nível do Rio Acre em Tempo Real', caption: 'Telemetria oficial da ANA/CPRM e câmera ao vivo do Rio Acre' },
        { path: 'minha-casa', changefreq: 'weekly', priority: '0.9', img: `${baseUrl}/assets/og-minha-casa.jpg`, title: 'A enchente chega na minha casa? Mapa de alagamento de Rio Branco' },
        { path: 'timelapses', changefreq: 'daily', priority: '0.8', img: `${baseUrl}/assets/og-camrb.jpg`, title: 'Galeria de Timelapses 24h de Rio Branco' },
        { path: 'mapa', changefreq: 'weekly', priority: '0.8', img: `${baseUrl}/assets/og-camrb.jpg`, title: 'Mapa Interativo de Câmeras de Rio Branco' },
        { path: 'guias', changefreq: 'weekly', priority: '0.8' },
        ...GUIAS.map((g) => ({ path: `guias/${g.slug}`, changefreq: 'monthly', priority: '0.8', lastmod: g.atualizado })),
        { path: 'sobre', changefreq: 'monthly', priority: '0.7' },
        { path: 'novidades', changefreq: 'weekly', priority: '0.7' },
        { path: 'contato', changefreq: 'monthly', priority: '0.6' },
        { path: 'termos', changefreq: 'monthly', priority: '0.5' }
    ];

    staticPages.forEach(p => {
        const loc = p.path ? `${baseUrl}/${p.path}` : `${baseUrl}/`;
        xml += '  <url>\n';
        xml += `    <loc>${loc}</loc>\n`;
        xml += `    <lastmod>${p.lastmod || lastMod}</lastmod>\n`;
        xml += `    <changefreq>${p.changefreq}</changefreq>\n`;
        xml += `    <priority>${p.priority}</priority>\n`;
        if (p.img) {
            xml += '    <image:image>\n';
            xml += `      <image:loc>${p.img}</image:loc>\n`;
            xml += `      <image:title>${escapeXml(p.title)}</image:title>\n`;
            if (p.caption) {
                xml += `      <image:caption>${escapeXml(p.caption)}</image:caption>\n`;
            }
            xml += '    </image:image>\n';
        }
        xml += '  </url>\n';
    });

    // Câmeras públicas
    const cachedFromService = cameraCache.getPublic ? cameraCache.getPublic() : [];
    const cameras = cachedFromService.length > 0
        ? cachedFromService
        : cameraRepo.getCached().filter(c => c.level === 1 || !c.level);

    cameras.forEach(camera => {
        if (!camera.codigo || camera.level === 3) return;
        const isOnline = camera.status === 'online';
        const camName = escapeXml(camera.nome || `Câmera ${camera.codigo}`);
        const camUrl = `${baseUrl}/camera/${camera.codigo}`;
        const imgUrl = `${baseUrl}/proxy/camera/${camera.codigo}`;

        xml += '  <url>\n';
        xml += `    <loc>${camUrl}</loc>\n`;
        xml += `    <lastmod>${lastMod}</lastmod>\n`;
        xml += `    <changefreq>${isOnline ? 'always' : 'daily'}</changefreq>\n`;
        xml += `    <priority>${isOnline ? '0.9' : '0.6'}</priority>\n`;
        if (!bloqueadas && isOnline) { // câmera bloqueada ou offline devolve 451/404: não oferece essa imagem ao Google
            xml += '    <image:image>\n';
            xml += `      <image:loc>${imgUrl}</image:loc>\n`;
            xml += `      <image:title>Câmera Ao Vivo: ${camName}</image:title>\n`;
            xml += `      <image:caption>Transmissão ao vivo de trânsito e segurança em Rio Branco - AC: ${camName}</image:caption>\n`;
            xml += '    </image:image>\n';
        }
        xml += '  </url>\n';
    });

    xml += '</urlset>';
    res.send(xml);
});

// ─── Redirecionamentos Canônicos 301 (Elimina URLs duplicadas no Google) ─────
app.get('/index.html', (req, res) => res.redirect(301, '/'));
['rio', 'timelapses', 'contato', 'novidades', 'sobre', 'mapa', 'login', 'metrics', 'termos', 'perfil', 'patrocine'].forEach(p => {
    app.get(`/${p}.html`, (req, res) => res.redirect(301, `/${p}`));
});

// ─── Static Files (Públicos apenas) ──────────────────────────────────────────
// Fotos de câmera guardadas para os e-mails de alerta (rio-<evento>-<câmera>-...): bloqueadas também. O gráfico (rio-grafico-...) segue.
app.use('/uploads/alertas', (req, res, next) => {
    if (!camerasBloqueadas(cameraCtrl._siteConfig) || /^\/rio-grafico-[\w.-]+\.png$/i.test(req.path)) return next();
    sendCamerasBlocked(res);
});

// Os quadros dos timelapses são arquivos: sem esta trava, bastaria saber o endereço para baixá-los.
app.use('/timelapse', async (req, res, next) => {
    if (!camerasBloqueadas(cameraCtrl._siteConfig) || await requestIsAdmin(req)) return next();
    sendCamerasBlocked(res);
});
app.use(express.static(PUBLIC_FOLDER));

// ─── Clean URL Routes Públicas ────────────────────────────────────────────────
const page = (file) => (req, res) => {
    const filePath = path.join(PUBLIC_FOLDER, file);
    try {
        let html = fs.readFileSync(filePath, 'utf8');
        html = applySsrTheme(html, req);
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.send(html);
    } catch {
        res.sendFile(filePath);
    }
};
app.get('/rio', page('rio.html'));
app.get('/minha-casa', page('minha-casa.html'));

// Dados do mapa de alagamento: cópia local das camadas do RBGeo (a baixada fica no volume de uploads)
const alagamentoDados = new AlagamentoDataService({
    arquivoInicial: path.join(PUBLIC_FOLDER, 'dados', 'alagamento-rbgeo.json.gz'),
    arquivoAtualizado: path.join(PUBLIC_FOLDER, 'uploads', 'rbgeo', 'alagamento-rbgeo.json.gz')
});
app.get('/api/alagamento/dados', (req, res) => alagamentoDados.responder(req, res));
app.get('/timelapses', page('timelapses.html'));
app.get('/contato', page('contato.html'));
app.get('/novidades', page('novidades.html'));
app.get('/sobre', page('sobre.html'));
app.get('/mapa', page('mapa.html'));
app.get('/login', page('login.html'));
app.get('/metrics', page('metrics.html'));
app.get('/termos', page('termos.html'));
app.get('/perfil', page('perfil.html'));
app.get('/patrocine', page('patrocine.html'));

// Guias: texto próprio sobre o rio e o site (montados na partida a partir de src/content/guias.js)
const guideRenderer = new GuideRenderer({ guias: GUIAS, templatePath: GuideRenderer.defaultTemplate, baseUrl: CONFIG.SITE_BASE_URL });
const guidePages = new Map([['', guideRenderer.renderIndex()], ...GUIAS.map((g) => [g.slug, guideRenderer.renderGuide(g.slug)])]);
const sendGuide = (slug) => (req, res) => {
    const html = guidePages.get(slug);
    if (!html) return res.status(404).sendFile(path.join(PUBLIC_FOLDER, '404.html'));
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'public, max-age=300');
    res.send(applySsrTheme(html, req));
};
app.get('/guias', sendGuide(''));
app.get('/guias/:slug', (req, res) => sendGuide(req.params.slug)(req, res));
app.get('/embed/:id', (req, res) => {
    res.removeHeader('X-Frame-Options');
    res.setHeader('Content-Security-Policy', "frame-ancestors *");
    res.sendFile(path.join(PUBLIC_FOLDER, 'embed.html'));
});

// ─── Clean URL Routes Administrativas (Protegidas no Servidor) ────────────────
const adminPage = (file) => (req, res) => res.sendFile(path.join(ADMIN_VIEWS_FOLDER, file));
app.get('/admin', verifyAdminPageSession, adminPage('admin.html'));
app.get('/admin/origens', verifyAdminPageSession, adminPage('origens.html'));
app.get('/admin/monitor', verifyAdminPageSession, adminPage('monitor.html'));
app.get('/admin/resources', (req, res) => res.redirect(301, '/admin/monitor'));
app.get('/admin/logs', verifyAdminPageSession, adminPage('logs.html'));
app.get('/admin/alertas', verifyAdminPageSession, adminPage('alertas.html'));
app.get('/admin/visitantes', verifyAdminPageSession, adminPage('visitantes.html'));
app.get('/admin/suggestions', (req, res) => res.redirect(301, '/admin/origens'));
app.get('/admin/reports', verifyAdminPageSession, adminPage('reports.html'));
app.get('/admin/comments', verifyAdminPageSession, adminPage('comments.html'));
app.get('/admin/comments/:cameraId', verifyAdminPageSession, adminPage('comments.html'));
app.get('/admin/comments/:cameraId/:commentId', verifyAdminPageSession, adminPage('comments.html'));
app.get('/admin/analise-cameras', verifyAdminPageSession, adminPage('analise-cameras.html'));
app.get('/dashboard', verifyAdminPageSession, adminPage('dashboard.html'));

// ─── 404 ─────────────────────────────────────────────────────────────────────
app.use((req, res) => {
    const filePath = path.join(PUBLIC_FOLDER, '404.html');
    try {
        let html = fs.readFileSync(filePath, 'utf8');
        html = applySsrTheme(html, req);
        res.status(404).setHeader('Content-Type', 'text/html; charset=utf-8').send(html);
    } catch {
        res.status(404).sendFile(filePath);
    }
});

// ─── Bootstrap ───────────────────────────────────────────────────────────────
async function bootstrap() {
    // 1. Carrega dados do Firestore
    await cameraRepo.refresh();
    await sponsorRepo.refresh();
    await sponsorRepo.getPlans();

    // 2. Carrega config do site
    try {
        const configDoc = await db.collection('site_config').doc('global').get();
        if (configDoc.exists) {
            const cfg = configDoc.data();
            cameraCtrl.setSiteConfig(cfg);
            if (cfg.timelapseIntervalMinutes) {
                timelapseScheduler.setIntervalMinutes(cfg.timelapseIntervalMinutes);
            }
        } else {
            await db.collection('site_config').doc('global').set({ showAppBanner: true, timelapseIntervalMinutes: 30 });
        }
    } catch (e) { console.warn('Config não carregada:', e.message); }

    // 3. Carrega métricas persistidas
    setTimeout(async () => {
        try {
            const doc = await db.collection('metrics').doc('global_views').get();
            if (doc.exists) {
                const data = doc.data();
                const todayStr = getRioBrancoDateStr();
                metrics.hydrate({
                    total: data.total || 0,
                    today: data.date === todayStr ? (data.today || 0) : 0,
                    topCameras: data.date === todayStr ? (data.topCameras || {}) : {}
                });
            }
        } catch (e) { console.error('Erro ao carregar métricas:', e); }
    }, 5000);

    // 4. Salva métricas a cada 5 min
    setInterval(async () => {
        try {
            await db.collection('metrics').doc('global_views').set({
                total: metrics.totalViews,
                today: metrics.viewsToday,
                date: getRioBrancoDateStr(),
                topCameras: metrics.topCameras
            }, { merge: true });
        } catch (e) { console.error('Erro ao salvar métricas:', e); }
    }, 5 * 60 * 1000);

    // 5. Inicia servidor
    app.listen(CONFIG.PORT, '0.0.0.0', () => {
        console.log(`\n🚀 Servidor rodando!`);
        console.log(`Local:   http://localhost:${CONFIG.PORT}`);
        const nets = os.networkInterfaces();
        for (const name of Object.keys(nets)) {
            for (const net of nets[name]) {
                if (net.family === 'IPv4' && !net.internal) {
                    console.log(`Rede:    http://${net.address}:${CONFIG.PORT} (${name})`);
                }
            }
        }
        console.log('');
    });

    // 6. Inicia agendador de varreduras e timelapse
    scheduler.start();
    timelapseScheduler.start();
    // Disparador automático de alertas: desligue (ALERTAS_AUTOMATICOS=false) em cópias de teste que usam o mesmo
    // banco e a mesma chave de e-mail do site real, senão dois servidores poderiam avisar as mesmas pessoas duas vezes.
    if (process.env.ALERTAS_AUTOMATICOS === 'false') {
        console.log('[RIO_ALERT] Disparo automático de alertas DESLIGADO neste servidor (ALERTAS_AUTOMATICOS=false).');
    } else {
        rioAlertService.start();
    }
    visitors.start();
    rioAcreService.iniciarAtualizacao(); // nível, histórico e previsão sempre em memória: ninguém espera a ANA
    if (process.env.ALAGAMENTO_ATUALIZAR !== 'false') alagamentoDados.iniciar();

    const shutdown = async (signal) => {
        console.log(`\n[${signal}] Salvando métricas e desligando...`);
        try { await visitors.flushAll(); } catch (e) { console.error('[VISITANTES] Falha ao gravar sessões no desligamento:', e.message); }
        try {
            await db.collection('metrics').doc('global_views').set({
                total: metrics.totalViews,
                today: metrics.viewsToday,
                date: getRioBrancoDateStr(),
                topCameras: metrics.topCameras
            }, { merge: true });
            console.log('✔ Métricas salvas com sucesso.');
        } catch (e) {
            console.error('Erro ao salvar métricas no desligamento:', e.message);
        }
        process.exit(0);
    };

    process.on('SIGINT', () => shutdown('SIGINT'));
    process.on('SIGTERM', () => shutdown('SIGTERM'));
}

bootstrap().catch(err => {
    console.error('[FATAL] Falha no bootstrap:', err);
    process.exit(1);
});
