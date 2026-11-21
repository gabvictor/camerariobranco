/**
 * Bloqueio de IPs de ataque.
 *
 * Duas fontes de bloqueio:
 *  1. Lista fixa: IPs/faixas conhecidos (abaixo + variável de ambiente BLOCKED_IPS, separados por vírgula ou espaço).
 *     Aceita IPv4 exato, IPv4 em CIDR (ex.: 85.204.70.0/24) e IPv6 exato.
 *  2. Banimento automático: quem pede caminhos que o site nunca teve (.env, .git, wp-login.php, phpmyadmin, *.php...)
 *     é um scanner. Passando de `strikes` pedidos desses na janela, o IP fica banido por `banMs` (padrão: 24 h).
 *     O banimento automático fica só na memória: some quando o servidor reinicia.
 *
 * IPs privados/locais (rede interna, Docker, túnel) nunca são banidos, para o próprio servidor não se trancar para fora.
 * O bloqueio responde 403 vazio, antes de qualquer outra coisa do servidor.
 */
const net = require('net');
const { isPrivateIp } = require('../utils/clientIp');

/** IPs de ataque já conhecidos. Acrescente aqui (ou em BLOCKED_IPS) novos endereços. */
const IPS_BLOQUEADOS_FIXOS = [
    '85.204.70.118'
];

const stripMapped = (ip) => String(ip || '').trim().replace(/^::ffff:/i, '');

function ipv4ToInt(ip) {
    return ip.split('.').reduce((acc, p) => ((acc << 8) >>> 0) + Number(p), 0) >>> 0;
}

/** "a, b  c" -> ['a','b','c'] */
function parseList(text) {
    return String(text || '').split(/[\s,;]+/).map((s) => s.trim()).filter(Boolean);
}

/** Caminhos que só scanners pedem (o site é Node: não existe PHP, ASP, .env, .git...). */
const SCANNER_PATH = new RegExp([
    '\\.(php\\d?|phtml|asp|aspx|jsp|jspx|cgi|cfm)(/|\\?|$)',
    '(^|/)\\.(env|git|svn|hg|aws|ssh|htaccess|htpasswd|ds_store|npmrc|docker)',
    '(^|/)(wp-admin|wp-login|wp-content|wp-includes|wordpress|xmlrpc|phpmyadmin|pma|myadmin|cgi-bin|boaform|hnap1|actuator|vendor/phpunit|server-status|solr|manager/html)(/|\\.|\\?|$)',
    '(^|/)(backup|dump|database|db|site|www)\\.(zip|tar|gz|tgz|rar|sql|bak)(\\?|$)',
    '\\.\\./',
    '%2e%2e',
    '%00'
].join('|'), 'i');

function isScannerPath(url) {
    let p = String(url || '');
    try { p = decodeURI(p); } catch { /* deixa como veio */ }
    return SCANNER_PATH.test(p) || SCANNER_PATH.test(String(url || ''));
}

class IpBlocklist {
    /**
     * @param {{ fixed?: string[], strikes?: number, windowMs?: number, banMs?: number, maxEntries?: number, now?: () => number }} [o]
     */
    constructor({ fixed = [], strikes = 3, windowMs = 10 * 60 * 1000, banMs = 24 * 60 * 60 * 1000, maxEntries = 5000, now = Date.now } = {}) {
        this.strikes = strikes;
        this.windowMs = windowMs;
        this.banMs = banMs;
        this.maxEntries = maxEntries;
        this.now = now;
        this._exact = new Set();
        this._cidrs = [];            // { base, mask }
        this._hits = new Map();      // ip -> { n, first }
        this._bans = new Map();      // ip -> expira em (ms)
        this.add(fixed);
    }

    /** Acrescenta IPs/faixas à lista fixa. Entradas inválidas são ignoradas e devolvidas. */
    add(list) {
        const invalid = [];
        for (const raw of list) {
            const item = stripMapped(raw);
            const [addr, bits] = item.split('/');
            if (bits !== undefined) {
                const n = Number(bits);
                if (net.isIPv4(addr) && Number.isInteger(n) && n >= 0 && n <= 32) {
                    const mask = n === 0 ? 0 : ((0xFFFFFFFF << (32 - n)) >>> 0);
                    this._cidrs.push({ base: (ipv4ToInt(addr) & mask) >>> 0, mask });
                } else invalid.push(raw);
            } else if (net.isIP(addr)) {
                this._exact.add(addr.toLowerCase());
            } else invalid.push(raw);
        }
        return invalid;
    }

    _fixedMatch(ip) {
        if (this._exact.has(ip.toLowerCase())) return true;
        if (net.isIPv4(ip)) {
            const v = ipv4ToInt(ip);
            return this._cidrs.some((c) => ((v & c.mask) >>> 0) === c.base);
        }
        return false;
    }

    isBlocked(rawIp) {
        const ip = stripMapped(rawIp);
        if (!ip || isPrivateIp(ip)) return false;
        if (this._fixedMatch(ip)) return true;
        const until = this._bans.get(ip);
        if (until === undefined) return false;
        if (until > this.now()) return true;
        this._bans.delete(ip);
        return false;
    }

    /** Pedido de caminho de scanner. @returns {boolean} true se este pedido acabou de causar o banimento */
    strike(rawIp) {
        const ip = stripMapped(rawIp);
        if (!ip || isPrivateIp(ip) || this._fixedMatch(ip) || this._bans.has(ip)) return false;
        const t = this.now();
        let h = this._hits.get(ip);
        if (!h || t - h.first > this.windowMs) h = { n: 0, first: t };
        h.n += 1;
        this._hits.set(ip, h);
        if (this._hits.size > this.maxEntries) this._prune(t);
        if (h.n < this.strikes) return false;
        this._hits.delete(ip);
        this._bans.set(ip, t + this.banMs);
        return true;
    }

    _prune(t) {
        for (const [ip, h] of this._hits) if (t - h.first > this.windowMs) this._hits.delete(ip);
        for (const [ip, until] of this._bans) if (until <= t) this._bans.delete(ip);
        // Ainda grande (ataque com muitos IPs): descarta os registros mais antigos.
        while (this._hits.size > this.maxEntries) this._hits.delete(this._hits.keys().next().value);
    }

    /** IPs banidos automaticamente agora (para exibir no painel). */
    activeBans() {
        const t = this.now();
        return [...this._bans].filter(([, until]) => until > t).map(([ip, until]) => ({ ip, until }));
    }

    /** Tira um IP do banimento automático antes da hora (painel administrativo). Não mexe na lista fixa. */
    unban(rawIp) {
        const ip = stripMapped(rawIp);
        const tinha = this._bans.delete(ip);
        this._hits.delete(ip);
        return tinha;
    }

    /** Está na lista fixa (e não só banido automaticamente)? Painel usa para avisar que o unban não adianta aqui. */
    isFixed(rawIp) {
        return this._fixedMatch(stripMapped(rawIp));
    }
}

/**
 * @param {IpBlocklist} lista
 * @param {(req: object) => string} getIp
 * @param {{ onBan?: (ip: string, url: string) => void, onBlock?: (ip: string) => void }} [ganchos]
 */
function ipBlockMiddleware(lista, getIp, { onBan, onBlock } = {}) {
    return (req, res, next) => {
        const ip = getIp(req);
        if (lista.isBlocked(ip)) {
            if (onBlock) onBlock(ip);
            res.set('Connection', 'close');
            return res.status(403).end();
        }
        if (isScannerPath(req.originalUrl || req.url) && lista.strike(ip)) {
            if (onBan) onBan(ip, req.originalUrl || req.url);
            res.set('Connection', 'close');
            return res.status(403).end();
        }
        next();
    };
}

/** Lista pronta do servidor: fixos do código + BLOCKED_IPS do ambiente. */
function criarListaPadrao(env = process.env) {
    const lista = new IpBlocklist({ fixed: IPS_BLOQUEADOS_FIXOS });
    const invalidos = lista.add(parseList(env.BLOCKED_IPS));
    return { lista, invalidos };
}

module.exports = { IpBlocklist, ipBlockMiddleware, isScannerPath, parseList, criarListaPadrao, IPS_BLOQUEADOS_FIXOS };
