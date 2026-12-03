import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import makeWASocket, {
  Browsers,
  DisconnectReason,
  fetchLatestBaileysVersion,
  useMultiFileAuthState,
} from '@whiskeysockets/baileys';
import pino from 'pino';
import QRCode from 'qrcode';

const PORT = Number(process.env.PORT) || 3000;
const SESSIONS_ROOT = process.env.WA_SESSIONS_DIR
  ? path.resolve(process.env.WA_SESSIONS_DIR)
  : path.resolve(process.cwd(), '.wa_sessions');

const ALLOWED_ORIGINS = String(process.env.ALLOWED_ORIGINS || '')
  .split(',')
  .map((s) => s.trim().replace(/\/+$/, ''))
  .filter(Boolean);

const MAX_DOCUMENT_BYTES = 25 * 1024 * 1024; // 25 MB limit
const ALLOWED_DOCUMENT_MIMES = new Set([
  'application/pdf',
  'image/png',
  'image/jpeg',
  'image/webp',
]);

const silentLogger = pino({ level: 'silent' });
const sessions = new Map();
const sessionMutexes = new Map();

let cachedWaVersion = null;
let cachedWaVersionAt = 0;

function sanitizeCompanyId(companyId) {
  const raw = String(companyId || 'default').trim();
  if (raw === 'comp-akbar-01' || raw === 'akbar_electronics') {
    return 'akbar_electronics';
  }
  if (
    raw === 'nexora_erp_master' ||
    raw === 'nexora_master' ||
    raw === 'saas_master' ||
    raw === 'developer_master'
  ) {
    return 'nexora_erp_master';
  }
  const cleaned = raw
    .replace(/[^a-zA-Z0-9_-]/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 64);
  return cleaned || 'default';
}

function getSessionAuthDir(companyId) {
  const safeId = sanitizeCompanyId(companyId);
  const resolved = path.resolve(SESSIONS_ROOT, safeId);
  if (!resolved.startsWith(SESSIONS_ROOT + path.sep)) {
    throw new Error('Invalid company session path');
  }
  return resolved;
}

function runWithSessionMutex(companyId, task) {
  const key = sanitizeCompanyId(companyId);
  const prev = sessionMutexes.get(key) || Promise.resolve();
  const next = prev.catch(() => undefined).then(task);
  const tracked = next.finally(() => {
    if (sessionMutexes.get(key) === tracked) {
      sessionMutexes.delete(key);
    }
  });
  sessionMutexes.set(key, tracked);
  return next;
}

function formatWhatsAppPhoneDigits(raw) {
  const digits = String(raw || '').replace(/[^0-9]/g, '');
  if (!digits) return '';
  if (digits.startsWith('00')) return digits.slice(2);
  if (digits.startsWith('0')) return `92${digits.slice(1)}`;
  if (digits.startsWith('3') && digits.length === 10) return `92${digits}`;
  return digits;
}

function isValidWhatsAppDigits(digits) {
  return /^[1-9][0-9]{6,14}$/.test(digits);
}

function sanitizeFileName(rawName) {
  const base = path
    .basename(String(rawName || 'document.pdf'))
    .replace(/[\r\n\0/\\:*?"<>|]/g, '_')
    .trim();
  return (base || 'document.pdf').slice(0, 120);
}

function extractPhoneFromJid(jid) {
  if (!jid) return null;
  const userPart = jid.split('@')[0]?.split(':')[0] || '';
  return userPart.replace(/[^0-9]/g, '') || null;
}

function getOrCreateSession(companyId) {
  const key = sanitizeCompanyId(companyId);
  let existing = sessions.get(key);
  if (!existing) {
    existing = {
      companyId: key,
      sock: null,
      reconnectTimer: null,
      isStarting: false,
      explicitLogout: false,
      state: {
        companyId: key,
        status: 'disconnected',
        qr: null,
        qrDataUrl: null,
        qrGeneratedAt: null,
        pairingCode: null,
        connectedPhone: null,
        connectedName: null,
        lastError: null,
        updatedAt: Date.now(),
      },
    };
    sessions.set(key, existing);
  }
  return existing;
}

function clearReconnectTimer(session) {
  if (session.reconnectTimer) {
    clearTimeout(session.reconnectTimer);
    session.reconnectTimer = null;
  }
}

async function destroySocket(session, clearFiles) {
  clearReconnectTimer(session);
  const oldSock = session.sock;
  session.sock = null;
  if (oldSock) {
    try {
      oldSock.ev.removeAllListeners('connection.update');
      oldSock.ev.removeAllListeners('creds.update');
      oldSock.ws?.close();
    } catch {
      // ignore close cleanup errors
    }
  }
  if (clearFiles) {
    const dir = getSessionAuthDir(session.companyId);
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore fs cleanup error
    }
  }
}

async function fetchWaVersionCached() {
  if (cachedWaVersion && Date.now() - cachedWaVersionAt < 6 * 60 * 60 * 1000) {
    return cachedWaVersion;
  }
  try {
    const result = await Promise.race([
      fetchLatestBaileysVersion(),
      new Promise((resolve) => setTimeout(() => resolve(null), 3000)),
    ]);
    if (result && result.version) {
      cachedWaVersion = result.version;
      cachedWaVersionAt = Date.now();
      return cachedWaVersion;
    }
  } catch {
    // fallback to Baileys bundled default
  }
  return undefined;
}

async function resolveVerifiedRecipientJid(sock, rawPhone) {
  const digits = formatWhatsAppPhoneDigits(rawPhone);
  if (!isValidWhatsAppDigits(digits)) return '';
  const fallbackJid = `${digits}@s.whatsapp.net`;
  try {
    const results = await sock.onWhatsApp(digits);
    const match = Array.isArray(results) ? results.find((r) => r?.exists && r?.jid) : undefined;
    if (match?.jid) return match.jid;
  } catch {
    // fallback to canonical JID
  }
  return fallbackJid;
}

async function startWhatsAppSession(companyId, options = {}) {
  return runWithSessionMutex(companyId, () => startWhatsAppSessionInternal(companyId, options));
}

async function startWhatsAppSessionInternal(companyId, options = {}) {
  const session = getOrCreateSession(companyId);
  session.explicitLogout = false;

  if (options.forceNewQr) {
    await destroySocket(session, true);
    session.state = {
      ...session.state,
      status: 'connecting',
      qr: null,
      qrDataUrl: null,
      qrGeneratedAt: null,
      pairingCode: null,
      connectedPhone: null,
      connectedName: null,
      lastError: null,
      updatedAt: Date.now(),
    };
  }

  if (session.state.status === 'connected' && session.sock && !options.forceNewQr) {
    return session.state;
  }

  if (
    session.sock &&
    !options.forceNewQr &&
    session.state.status === 'qr' &&
    session.state.qrDataUrl &&
    !options.pairingPhone
  ) {
    return session.state;
  }

  const requestedDigits = options.pairingPhone
    ? formatWhatsAppPhoneDigits(options.pairingPhone)
    : '';
  if (options.pairingPhone && !isValidWhatsAppDigits(requestedDigits)) {
    session.state = {
      ...session.state,
      lastError: 'براہ کرم درست واٹس ایپ موبائل نمبر درج کریں (مثلاً 03001234567)۔',
      updatedAt: Date.now(),
    };
    return session.state;
  }

  if (session.sock && options.pairingPhone && !session.sock.authState?.creds?.registered) {
    try {
      const code = await session.sock.requestPairingCode(requestedDigits);
      if (code) {
        session.state = {
          ...session.state,
          pairingCode: String(code).trim(),
          lastError: null,
          updatedAt: Date.now(),
        };
        return session.state;
      }
    } catch {
      await destroySocket(session, true);
    }
  }

  session.isStarting = true;
  clearReconnectTimer(session);
  await destroySocket(session, Boolean(options.forceNewQr));

  const authDir = getSessionAuthDir(session.companyId);
  fs.mkdirSync(authDir, { recursive: true });

  session.state = {
    ...session.state,
    status: 'connecting',
    lastError: null,
    updatedAt: Date.now(),
  };

  try {
    const { state, saveCreds } = await useMultiFileAuthState(authDir);
    const waVersion = await fetchWaVersionCached();

    const sock = makeWASocket({
      version: waVersion,
      auth: state,
      logger: silentLogger,
      printQRInTerminal: false,
      browser: Browsers.ubuntu('Chrome'),
      syncFullHistory: false,
      shouldSyncHistoryMessage: () => false,
      markOnlineOnConnect: false,
      generateHighQualityLinkPreview: false,
      connectTimeoutMs: 45_000,
      defaultQueryTimeoutMs: 30_000,
      keepAliveIntervalMs: 25_000,
    });

    session.sock = sock;

    sock.ev.on('creds.update', async () => {
      if (session.sock !== sock) return;
      try {
        await saveCreds();
      } catch {
        // ignore creds write hiccup
      }
    });

    sock.ev.on('connection.update', async (update) => {
      if (session.sock !== sock) return;
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        try {
          const qrDataUrl = await QRCode.toDataURL(qr, {
            width: 360,
            margin: 4,
            errorCorrectionLevel: 'M',
            color: { dark: '#000000', light: '#ffffff' },
          });
          if (session.sock !== sock) return;
          session.state = {
            ...session.state,
            status: 'qr',
            qr,
            qrDataUrl,
            qrGeneratedAt: Date.now(),
            lastError: options.pairingPhone ? session.state.lastError : null,
            updatedAt: Date.now(),
          };
        } catch {
          if (session.sock !== sock) return;
          session.state = {
            ...session.state,
            status: 'qr',
            qr,
            qrDataUrl: null,
            qrGeneratedAt: Date.now(),
            updatedAt: Date.now(),
          };
        }
      }

      if (connection === 'open') {
        session.isStarting = false;
        session.state = {
          ...session.state,
          status: 'connected',
          qr: null,
          qrDataUrl: null,
          qrGeneratedAt: null,
          pairingCode: null,
          connectedPhone: extractPhoneFromJid(sock.user?.id),
          connectedName: sock.user?.name || null,
          lastError: null,
          updatedAt: Date.now(),
        };
      } else if (connection === 'close') {
        session.isStarting = false;
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        const isLoggedOut =
          session.explicitLogout ||
          statusCode === DisconnectReason.loggedOut ||
          statusCode === 401;
        const isBadSession = statusCode === DisconnectReason.badSession;
        const isRestartRequired =
          statusCode === DisconnectReason.restartRequired || statusCode === 515;

        if (isLoggedOut || isBadSession) {
          await destroySocket(session, true);
          session.state = {
            ...session.state,
            status: 'disconnected',
            qr: null,
            qrDataUrl: null,
            qrGeneratedAt: null,
            pairingCode: null,
            connectedPhone: null,
            connectedName: null,
            lastError: session.explicitLogout
              ? null
              : 'WhatsApp سیشن فون سے لاگ آؤٹ یا ایکسپائر ہو گیا — نیا QR کوڈ اسکین کریں۔',
            updatedAt: Date.now(),
          };
        } else if (isRestartRequired) {
          session.state = {
            ...session.state,
            status: 'connecting',
            qr: null,
            qrDataUrl: null,
            lastError: null,
            updatedAt: Date.now(),
          };
          clearReconnectTimer(session);
          session.reconnectTimer = setTimeout(() => {
            startWhatsAppSession(session.companyId).catch(() => {});
          }, 450);
        } else {
          const reasonMsg = lastDisconnect?.error?.message || '';
          session.state = {
            ...session.state,
            status: 'connecting',
            lastError: reasonMsg ? `واٹس ایپ سرور سے دوبارہ رابطہ ہو رہا ہے (${reasonMsg})` : null,
            updatedAt: Date.now(),
          };
          clearReconnectTimer(session);
          session.reconnectTimer = setTimeout(() => {
            startWhatsAppSession(session.companyId).catch(() => {});
          }, 1500);
        }
      }
    });

    if (options.pairingPhone && !state.creds.registered) {
      const waitStart = Date.now();
      while (
        session.sock === sock &&
        Date.now() - waitStart < 14_000 &&
        !session.state.qr &&
        session.state.status === 'connecting'
      ) {
        await new Promise((r) => setTimeout(r, 150));
      }

      if (session.sock === sock && session.state.status !== 'connected') {
        let code = null;
        let lastErr = null;
        for (let attempt = 0; attempt < 3 && !code; attempt++) {
          try {
            if (attempt > 0) await new Promise((r) => setTimeout(r, 1000));
            if (session.sock !== sock || sock.authState?.creds?.registered) break;
            const rawCode = await sock.requestPairingCode(requestedDigits);
            if (rawCode && String(rawCode).trim()) {
              code = String(rawCode).trim();
            }
          } catch (err) {
            lastErr = err;
          }
        }
        if (code && session.sock === sock) {
          session.state = {
            ...session.state,
            status: session.state.qr ? 'qr' : 'connecting',
            pairingCode: code,
            lastError: null,
            updatedAt: Date.now(),
          };
        } else if (session.sock === sock) {
          session.state = {
            ...session.state,
            pairingCode: null,
            lastError:
              lastErr?.message ||
              '8 ہندسوں کا OTP/لنک کوڈ جنریٹ نہیں ہو سکا، براہ کرم نمبر چیک کر کے دوبارہ کوشش کریں۔',
            updatedAt: Date.now(),
          };
        }
      }
    } else {
      const waitStart = Date.now();
      while (
        session.sock === sock &&
        Date.now() - waitStart < 9_000 &&
        session.state.status === 'connecting' &&
        !session.state.qrDataUrl
      ) {
        await new Promise((r) => setTimeout(r, 150));
      }
    }
  } catch (err) {
    session.state = {
      ...session.state,
      status: 'disconnected',
      lastError: err?.message || 'Unable to start WhatsApp socket',
      updatedAt: Date.now(),
    };
  } finally {
    session.isStarting = false;
  }

  return session.state;
}

async function logoutWhatsAppSession(companyId) {
  const session = getOrCreateSession(companyId);
  session.explicitLogout = true;
  if (session.sock) {
    try {
      await session.sock.logout();
    } catch {
      // ignore logout error if socket already closed
    }
  }
  await destroySocket(session, true);
  session.state = {
    companyId: session.companyId,
    status: 'disconnected',
    qr: null,
    qrDataUrl: null,
    qrGeneratedAt: null,
    pairingCode: null,
    connectedPhone: null,
    connectedName: null,
    lastError: null,
    updatedAt: Date.now(),
  };
  return session.state;
}

async function sendWhatsAppText(companyId, toPhone, text) {
  const session = getOrCreateSession(companyId);
  if (session.state.status !== 'connected' || !session.sock) {
    return {
      ok: false,
      statusCode: 409,
      error: 'کمپنی کا واٹس ایپ لنک نہیں ہے — پہلے QR کوڈ اسکین کر کے واٹس ایپ کنیکٹ کریں۔',
    };
  }

  const digits = formatWhatsAppPhoneDigits(toPhone);
  if (!isValidWhatsAppDigits(digits)) {
    return { ok: false, statusCode: 400, error: 'درست فون نمبر درج کریں۔' };
  }

  const fullText = String(text || '').trim();
  if (!fullText) {
    return { ok: false, statusCode: 400, error: 'پیغام خالی نہیں ہو سکتا۔' };
  }
  if (fullText.length > 16_000) {
    return { ok: false, statusCode: 400, error: 'پیغام بہت طویل ہے (زیادہ سے زیادہ 16,000 حروف)۔' };
  }

  try {
    const jid = await resolveVerifiedRecipientJid(session.sock, digits);
    const sent = await session.sock.sendMessage(jid, { text: fullText });
    return {
      ok: true,
      statusCode: 200,
      messageId: sent?.key?.id || undefined,
      fromPhone: session.state.connectedPhone,
      to: jid,
    };
  } catch (err) {
    return {
      ok: false,
      statusCode: 500,
      error: err?.message || 'WhatsApp message delivery failed',
    };
  }
}

async function sendWhatsAppDocument(companyId, { toPhone, caption, fileName, mimeType, base64Data }) {
  const session = getOrCreateSession(companyId);
  if (session.state.status !== 'connected' || !session.sock) {
    return {
      ok: false,
      statusCode: 409,
      error: 'کمپنی کا واٹس ایپ کنیکٹ نہیں ہے — پہلے QR کوڈ اسکین کر کے کنیکٹ کریں۔',
    };
  }

  const digits = formatWhatsAppPhoneDigits(toPhone);
  if (!isValidWhatsAppDigits(digits)) {
    return { ok: false, statusCode: 400, error: 'وصول کنندہ کا درست فون نمبر درج کریں۔' };
  }

  const mime = String(mimeType || 'application/pdf').trim().toLowerCase();
  if (!ALLOWED_DOCUMENT_MIMES.has(mime)) {
    return { ok: false, statusCode: 400, error: 'صرف PDF یا تصویری فائل ارسال کی جا سکتی ہے۔' };
  }

  const cleanBase64 = String(base64Data || '').replace(/^data:[^;]+;base64,/, '').trim();
  if (!cleanBase64) {
    return { ok: false, statusCode: 400, error: 'Document payload missing.' };
  }

  const buffer = Buffer.from(cleanBase64, 'base64');
  if (buffer.length === 0 || buffer.length > MAX_DOCUMENT_BYTES) {
    return { ok: false, statusCode: 413, error: 'فائل کا سائز 25MB سے کم ہونا چاہیے۔' };
  }

  const safeName = sanitizeFileName(fileName);
  const safeCaption = caption ? String(caption).slice(0, 4096) : undefined;

  try {
    const jid = await resolveVerifiedRecipientJid(session.sock, digits);
    const sent = await session.sock.sendMessage(jid, {
      document: buffer,
      mimetype: mime,
      fileName: safeName,
      caption: safeCaption,
    });
    return {
      ok: true,
      statusCode: 200,
      messageId: sent?.key?.id || undefined,
      fromPhone: session.state.connectedPhone,
      to: jid,
    };
  } catch (err) {
    return {
      ok: false,
      statusCode: 500,
      error: err?.message || 'Failed to send PDF/document on WhatsApp',
    };
  }
}

function restoreSavedWhatsAppSessions() {
  if (!fs.existsSync(SESSIONS_ROOT)) return;
  try {
    for (const entry of fs.readdirSync(SESSIONS_ROOT, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const credsPath = path.join(SESSIONS_ROOT, entry.name, 'creds.json');
      if (fs.existsSync(credsPath)) {
        startWhatsAppSession(sanitizeCompanyId(entry.name)).catch(() => {});
      }
    }
  } catch {
    // ignore restore failure
  }
}

function isOriginPermitted(originHeader) {
  if (!originHeader) return false;
  try {
    const parsed = new URL(originHeader);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    if (ALLOWED_ORIGINS.length === 0) return true;
    return ALLOWED_ORIGINS.includes(parsed.origin.replace(/\/+$/, ''));
  } catch {
    return false;
  }
}

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);
app.use(express.json({ limit: '35mb' }));

// CORS configured for Nexora ERP frontend origins (no blind wildcard)
app.use('/api/whatsapp', (req, res, next) => {
  const origin = String(req.headers.origin || '').trim();
  if (isOriginPermitted(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader(
      'Access-Control-Allow-Headers',
      'Content-Type, Authorization, X-Nexora-Sync-Token, X-Requested-With, Cache-Control, Pragma'
    );
    if (String(req.headers['access-control-request-private-network'] || '').toLowerCase() === 'true') {
      res.setHeader('Access-Control-Allow-Private-Network', 'true');
    }
    res.setHeader('Access-Control-Max-Age', '86400');
  }
  if (req.method === 'OPTIONS') {
    res.status(204).end();
    return;
  }
  next();
});

app.get('/', (_req, res) => {
  res.json({ ok: true, service: 'nexora-whatsapp-relay', engine: 'baileys', timestamp: Date.now() });
});

app.get('/api/whatsapp/health', (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json({ ok: true, engine: 'baileys', whatsappServerUrl: null, timestamp: Date.now() });
});

app.get('/api/whatsapp/config', (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json({ ok: true, engine: 'baileys', whatsappServerUrl: null });
});

app.get('/api/whatsapp/status', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const companyId = String(req.query.companyId || 'default').slice(0, 80);
  res.json(getOrCreateSession(companyId).state);
});

app.post('/api/whatsapp/connect', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    const { companyId, forceNewQr } = req.body && typeof req.body === 'object' ? req.body : {};
    const state = await startWhatsAppSession(String(companyId || 'default').slice(0, 80), {
      forceNewQr: Boolean(forceNewQr),
    });
    res.json(state);
  } catch (err) {
    res.status(500).json({ error: err?.message || 'Failed to initialize WhatsApp QR session' });
  }
});

app.post('/api/whatsapp/pairing-code', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    const { companyId, phone } = req.body && typeof req.body === 'object' ? req.body : {};
    const cleanPhone = String(phone || '').trim();
    if (!cleanPhone || cleanPhone.length > 32) {
      res.status(400).json({ error: 'فون نمبر درکار ہے۔' });
      return;
    }
    const state = await startWhatsAppSession(String(companyId || 'default').slice(0, 80), {
      forceNewQr: true,
      pairingPhone: cleanPhone,
    });
    res.json(state);
  } catch (err) {
    res.status(500).json({ error: err?.message || 'Failed to request WhatsApp pairing code' });
  }
});

app.post('/api/whatsapp/logout', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    const { companyId } = req.body && typeof req.body === 'object' ? req.body : {};
    const state = await logoutWhatsAppSession(String(companyId || 'default').slice(0, 80));
    res.json(state);
  } catch (err) {
    res.status(500).json({ error: err?.message || 'Failed to unlink WhatsApp session' });
  }
});

app.post('/api/whatsapp/send', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    const { companyId, to, text } = req.body && typeof req.body === 'object' ? req.body : {};
    if (!to || !text) {
      res.status(400).json({ ok: false, error: 'وصول کنندہ کا نمبر اور پیغام درکار ہے۔' });
      return;
    }
    const result = await sendWhatsAppText(
      String(companyId || 'default').slice(0, 80),
      String(to).slice(0, 32),
      String(text)
    );
    res.status(result.statusCode).json(result);
  } catch (err) {
    res.status(500).json({ ok: false, error: err?.message || 'Direct WhatsApp send failed' });
  }
});

app.post('/api/whatsapp/send-document', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    const { companyId, to, caption, fileName, mimeType, base64Data } =
      req.body && typeof req.body === 'object' ? req.body : {};
    if (!to || !base64Data) {
      res.status(400).json({ ok: false, error: 'وصول کنندہ کا نمبر اور دستاویز فائل درکار ہے۔' });
      return;
    }
    const result = await sendWhatsAppDocument(String(companyId || 'default').slice(0, 80), {
      toPhone: String(to).slice(0, 32),
      caption: caption ? String(caption) : undefined,
      fileName: String(fileName || 'document.pdf'),
      mimeType: mimeType ? String(mimeType) : 'application/pdf',
      base64Data: String(base64Data),
    });
    res.status(result.statusCode).json(result);
  } catch (err) {
    res.status(500).json({ ok: false, error: err?.message || 'Direct WhatsApp document send failed' });
  }
});

app.post('/api/whatsapp/broadcast', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    const { companyId, messages } = req.body && typeof req.body === 'object' ? req.body : {};
    const list = Array.isArray(messages) ? messages.slice(0, 200) : [];
    if (list.length === 0) {
      res.status(400).json({ ok: false, error: 'براڈکاسٹ لسٹ خالی ہے۔' });
      return;
    }

    const targetCompanyId = String(companyId || 'default').slice(0, 80);
    const current = getOrCreateSession(targetCompanyId).state;
    if (current.status !== 'connected') {
      res.status(409).json({
        ok: false,
        error: 'کمپنی کا واٹس ایپ کنیکٹ نہیں ہے — براہ کرم پہلے QR کوڈ اسکین کر کے واٹس ایپ لنک کریں۔',
      });
      return;
    }

    let sentCount = 0;
    let failedCount = 0;
    const results = [];

    for (const item of list) {
      const resItem = await sendWhatsAppText(
        targetCompanyId,
        String(item?.to || '').slice(0, 32),
        String(item?.text || '')
      );
      if (resItem.ok) sentCount += 1;
      else failedCount += 1;
      results.push({
        to: String(item?.to || ''),
        ok: resItem.ok,
        messageId: resItem.messageId,
        error: resItem.error,
      });
      await new Promise((r) => setTimeout(r, 650));
    }

    res.json({ ok: true, fromPhone: current.connectedPhone, sentCount, failedCount, results });
  } catch (err) {
    res.status(500).json({ ok: false, error: err?.message || 'WhatsApp broadcast failed' });
  }
});

// Keep server alive cleanly across transient Baileys WebSocket errors
process.on('unhandledRejection', (err) => {
  console.error('[WA Relay UnhandledRejection]', err?.message || err);
});
process.on('uncaughtException', (err) => {
  console.error('[WA Relay UncaughtException]', err?.message || err);
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`NEXORA WhatsApp Relay running on port ${PORT}`);
  restoreSavedWhatsAppSessions();
});
