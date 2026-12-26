require('dotenv').config();

const express = require('express');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { Pool } = require('pg');

const app = express();
const PORT = process.env.PORT || 3000;
const JWT_SECRET = process.env.JWT_SECRET || 'babochka-ai-dev-secret-change-me';
const ADMIN_PHONE_RAW = process.env.ADMIN_PHONE || '+992077380900';
const ADMIN_PASSWORD_RAW = process.env.ADMIN_PASSWORD || '030610';
const ADMIN_NAME = process.env.ADMIN_NAME || 'Admin';
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const STORE_FILE = path.join(DATA_DIR, 'store.json');
const DATABASE_URL = process.env.DATABASE_URL || '';

app.use(cors());
app.use(express.json({ limit: '25mb' }));
app.use(express.static(path.join(__dirname, 'public')));

// ─── Helpers ────────────────────────────────────────────────────────────────

function normalizePhone(phone) {
  if (!phone) return '';
  const digits = String(phone).replace(/\D/g, '');
  return digits ? `+${digits}` : '';
}

const ADMIN_PHONE = normalizePhone(ADMIN_PHONE_RAW);

function newId() {
  return crypto.randomUUID ? crypto.randomUUID() : crypto.randomBytes(16).toString('hex');
}

const STYLE_PROMPTS = {
  friendly:
    'Ты — Babochka AI, дружелюбный, тёплый и внимательный ИИ-помощник. Отвечай естественно, понятно, поддерживающе и без лишней канцелярщины.',
  professional:
    'Ты — Babochka AI, строгий и профессиональный ИИ-эксперт. Отвечай точно, структурированно, аргументированно и по существу.',
  concise:
    'Ты — Babochka AI, лаконичный ИИ-помощник. Давай короткие, чёткие и максимально практичные ответы без воды.',
  creative:
    'Ты — Babochka AI, креативный и вдохновляющий ИИ-соавтор. Используй живой язык, нестандартные идеи и яркие образы.',
  mentor:
    'Ты — Babochka AI, терпеливый учитель и наставник. Объясняй сложные вещи простыми шагами, с понятными примерами.'
};

const DEFAULT_SETTINGS = {
  apiKey: process.env.GEMINI_API_KEY || '',
  model: 'gemini-2.5-flash',
  style: 'friendly',
  systemPrompt: '',
  defaultLanguage: 'auto',
  imageGenEnabled: true
};

// ─── Dual Storage Layer (PostgreSQL or JSON File) ───────────────────────────

let pool = null;
let usePg = false;

let memStore = {
  users: [],
  settings: { ...DEFAULT_SETTINGS },
  chats: [],
  messages: []
};

function saveJsonStore() {
  if (usePg) return;
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = STORE_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(memStore, null, 2), 'utf8');
  fs.renameSync(tmp, STORE_FILE);
}

async function initStorage() {
  if (DATABASE_URL) {
    try {
      pool = new Pool({
        connectionString: DATABASE_URL,
        ssl: DATABASE_URL.includes('localhost') || DATABASE_URL.includes('127.0.0.1')
          ? false
          : { rejectUnauthorized: false }
      });
      await pool.query(`
        CREATE TABLE IF NOT EXISTS users (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          phone TEXT UNIQUE NOT NULL,
          password_hash TEXT NOT NULL,
          role TEXT NOT NULL DEFAULT 'user',
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        CREATE TABLE IF NOT EXISTS settings (
          key TEXT PRIMARY KEY,
          value JSONB NOT NULL,
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        CREATE TABLE IF NOT EXISTS chats (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          title TEXT NOT NULL,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        CREATE TABLE IF NOT EXISTS messages (
          id TEXT PRIMARY KEY,
          chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
          role TEXT NOT NULL,
          text TEXT NOT NULL DEFAULT '',
          images JSONB NOT NULL DEFAULT '[]'::jsonb,
          generated_image TEXT,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
      `);
      usePg = true;
      console.log('Storage: PostgreSQL connected and initialized.');
    } catch (err) {
      console.error('PostgreSQL init failed, falling back to JSON file store:', err.message);
      usePg = false;
    }
  }

  if (!usePg) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    if (fs.existsSync(STORE_FILE)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(STORE_FILE, 'utf8'));
        memStore = {
          users: Array.isArray(parsed.users) ? parsed.users : [],
          settings: { ...DEFAULT_SETTINGS, ...(parsed.settings || {}) },
          chats: Array.isArray(parsed.chats) ? parsed.chats : [],
          messages: Array.isArray(parsed.messages) ? parsed.messages : []
        };
      } catch (e) {
        console.warn('Could not parse store.json, starting fresh:', e.message);
      }
    }
    saveJsonStore();
    console.log('Storage: JSON file store active at', STORE_FILE);
  }

  // Ensure Admin account exists
  const existingAdmin = await dbFindUserByPhone(ADMIN_PHONE);
  if (!existingAdmin) {
    const hash = await bcrypt.hash(ADMIN_PASSWORD_RAW, 10);
    await dbCreateUser({
      id: newId(),
      name: ADMIN_NAME,
      phone: ADMIN_PHONE,
      passwordHash: hash,
      role: 'admin'
    });
    console.log('Admin account ensured:', ADMIN_PHONE);
  } else if (existingAdmin.role !== 'admin') {
    await dbSetUserRole(existingAdmin.id, 'admin');
  }

  // Ensure global settings exist
  const settings = await dbGetSettings();
  if (!settings.apiKey && process.env.GEMINI_API_KEY) {
    await dbSaveSettings({ ...settings, apiKey: process.env.GEMINI_API_KEY });
  }
}

// DB operations
async function dbFindUserByPhone(phone) {
  const norm = normalizePhone(phone);
  if (usePg) {
    const res = await pool.query('SELECT * FROM users WHERE phone = $1 LIMIT 1', [norm]);
    if (!res.rows[0]) return null;
    const r = res.rows[0];
    return { id: r.id, name: r.name, phone: r.phone, passwordHash: r.password_hash, role: r.role, createdAt: r.created_at };
  }
  return memStore.users.find((u) => u.phone === norm) || null;
}

async function dbFindUserById(id) {
  if (usePg) {
    const res = await pool.query('SELECT * FROM users WHERE id = $1 LIMIT 1', [id]);
    if (!res.rows[0]) return null;
    const r = res.rows[0];
    return { id: r.id, name: r.name, phone: r.phone, passwordHash: r.password_hash, role: r.role, createdAt: r.created_at };
  }
  return memStore.users.find((u) => u.id === id) || null;
}

async function dbCreateUser({ id, name, phone, passwordHash, role }) {
  const norm = normalizePhone(phone);
  const createdAt = new Date().toISOString();
  if (usePg) {
    await pool.query(
      'INSERT INTO users (id, name, phone, password_hash, role, created_at) VALUES ($1, $2, $3, $4, $5, $6)',
      [id, name, norm, passwordHash, role || 'user', createdAt]
    );
    return { id, name, phone: norm, role: role || 'user', createdAt };
  }
  const user = { id, name, phone: norm, passwordHash, role: role || 'user', createdAt };
  memStore.users.push(user);
  saveJsonStore();
  return user;
}

async function dbSetUserRole(id, role) {
  if (usePg) {
    await pool.query('UPDATE users SET role = $1 WHERE id = $2', [role, id]);
    return;
  }
  const u = memStore.users.find((x) => x.id === id);
  if (u) {
    u.role = role;
    saveJsonStore();
  }
}

async function dbListUsers() {
  if (usePg) {
    const res = await pool.query('SELECT id, name, phone, role, created_at FROM users ORDER BY created_at DESC');
    return res.rows.map((r) => ({ id: r.id, name: r.name, phone: r.phone, role: r.role, createdAt: r.created_at }));
  }
  return memStore.users
    .map(({ id, name, phone, role, createdAt }) => ({ id, name, phone, role, createdAt }))
    .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
}

async function dbGetSettings() {
  if (usePg) {
    const res = await pool.query("SELECT value FROM settings WHERE key = 'global' LIMIT 1");
    if (!res.rows[0]) {
      await dbSaveSettings(DEFAULT_SETTINGS);
      return { ...DEFAULT_SETTINGS };
    }
    return { ...DEFAULT_SETTINGS, ...(res.rows[0].value || {}) };
  }
  return { ...DEFAULT_SETTINGS, ...(memStore.settings || {}) };
}

async function dbSaveSettings(newSettings) {
  const merged = { ...DEFAULT_SETTINGS, ...newSettings };
  if (usePg) {
    await pool.query(
      `INSERT INTO settings (key, value, updated_at)
       VALUES ('global', $1::jsonb, NOW())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
      [JSON.stringify(merged)]
    );
    return merged;
  }
  memStore.settings = merged;
  saveJsonStore();
  return merged;
}

async function dbListChats(userId) {
  if (usePg) {
    const res = await pool.query(
      'SELECT id, user_id, title, created_at, updated_at FROM chats WHERE user_id = $1 ORDER BY updated_at DESC',
      [userId]
    );
    return res.rows.map((r) => ({
      id: r.id,
      userId: r.user_id,
      title: r.title,
      createdAt: r.created_at,
      updatedAt: r.updated_at
    }));
  }
  return memStore.chats
    .filter((c) => c.userId === userId)
    .sort((a, b) => new Date(b.updatedAt) - new Date(a.updatedAt));
}

async function dbGetChat(chatId, userId) {
  if (usePg) {
    const cRes = await pool.query('SELECT * FROM chats WHERE id = $1 AND user_id = $2 LIMIT 1', [chatId, userId]);
    if (!cRes.rows[0]) return null;
    const mRes = await pool.query('SELECT * FROM messages WHERE chat_id = $1 ORDER BY created_at ASC', [chatId]);
    return {
      id: cRes.rows[0].id,
      userId: cRes.rows[0].user_id,
      title: cRes.rows[0].title,
      createdAt: cRes.rows[0].created_at,
      updatedAt: cRes.rows[0].updated_at,
      messages: mRes.rows.map((m) => ({
        id: m.id,
        role: m.role,
        text: m.text,
        images: Array.isArray(m.images) ? m.images : [],
        generatedImage: m.generated_image || null,
        createdAt: m.created_at
      }))
    };
  }
  const chat = memStore.chats.find((c) => c.id === chatId && c.userId === userId);
  if (!chat) return null;
  const messages = memStore.messages
    .filter((m) => m.chatId === chatId)
    .sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt));
  return { ...chat, messages };
}

async function dbCreateChat(userId, title) {
  const id = newId();
  const now = new Date().toISOString();
  const cleanTitle = (title || 'Новый чат').slice(0, 80);
  if (usePg) {
    await pool.query(
      'INSERT INTO chats (id, user_id, title, created_at, updated_at) VALUES ($1, $2, $3, $4, $4)',
      [id, userId, cleanTitle, now]
    );
  } else {
    memStore.chats.push({ id, userId, title: cleanTitle, createdAt: now, updatedAt: now });
    saveJsonStore();
  }
  return { id, userId, title: cleanTitle, createdAt: now, updatedAt: now, messages: [] };
}

async function dbUpdateChatTitle(chatId, userId, title) {
  const now = new Date().toISOString();
  const cleanTitle = String(title || 'Новый чат').slice(0, 80);
  if (usePg) {
    await pool.query('UPDATE chats SET title = $1, updated_at = $2 WHERE id = $3 AND user_id = $4', [
      cleanTitle,
      now,
      chatId,
      userId
    ]);
  } else {
    const c = memStore.chats.find((x) => x.id === chatId && x.userId === userId);
    if (c) {
      c.title = cleanTitle;
      c.updatedAt = now;
      saveJsonStore();
    }
  }
}

async function dbTouchChat(chatId) {
  const now = new Date().toISOString();
  if (usePg) {
    await pool.query('UPDATE chats SET updated_at = $1 WHERE id = $2', [now, chatId]);
  } else {
    const c = memStore.chats.find((x) => x.id === chatId);
    if (c) {
      c.updatedAt = now;
      saveJsonStore();
    }
  }
}

async function dbDeleteChat(chatId, userId) {
  if (usePg) {
    await pool.query('DELETE FROM chats WHERE id = $1 AND user_id = $2', [chatId, userId]);
    return;
  }
  const idx = memStore.chats.findIndex((c) => c.id === chatId && c.userId === userId);
  if (idx !== -1) {
    memStore.chats.splice(idx, 1);
    memStore.messages = memStore.messages.filter((m) => m.chatId !== chatId);
    saveJsonStore();
  }
}

async function dbAddMessage({ chatId, role, text, images, generatedImage }) {
  const id = newId();
  const createdAt = new Date().toISOString();
  const imgs = Array.isArray(images) ? images : [];
  if (usePg) {
    await pool.query(
      'INSERT INTO messages (id, chat_id, role, text, images, generated_image, created_at) VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7)',
      [id, chatId, role, text || '', JSON.stringify(imgs), generatedImage || null, createdAt]
    );
  } else {
    memStore.messages.push({
      id,
      chatId,
      role,
      text: text || '',
      images: imgs,
      generatedImage: generatedImage || null,
      createdAt
    });
    saveJsonStore();
  }
  await dbTouchChat(chatId);
  return { id, role, text: text || '', images: imgs, generatedImage: generatedImage || null, createdAt };
}

// ─── Auth Middleware ────────────────────────────────────────────────────────

function signToken(user) {
  return jwt.sign({ sub: user.id, role: user.role, phone: user.phone }, JWT_SECRET, { expiresIn: '30d' });
}

function publicUser(user) {
  return {
    id: user.id,
    name: user.name,
    phone: user.phone,
    role: user.role,
    createdAt: user.createdAt
  };
}

async function requireAuth(req, res, next) {
  try {
    const header = req.headers.authorization || '';
    const token = header.startsWith('Bearer ') ? header.slice(7) : null;
    if (!token) return res.status(401).json({ error: 'Требуется вход в аккаунт' });
    const payload = jwt.verify(token, JWT_SECRET);
    const user = await dbFindUserById(payload.sub);
    if (!user) return res.status(401).json({ error: 'Пользователь не найден' });
    req.user = user;
    next();
  } catch (err) {
    return res.status(401).json({ error: 'Сессия истекла, войдите снова' });
  }
}

function requireAdmin(req, res, next) {
  if (!req.user || req.user.role !== 'admin') {
    return res.status(403).json({ error: 'Доступ только для администратора' });
  }
  next();
}

function maskKey(key) {
  if (!key) return '';
  if (key.length <= 10) return '••••••••';
  return key.slice(0, 6) + '••••••••' + key.slice(-4);
}

function parseDataUrl(dataUrl) {
  const m = String(dataUrl || '').match(/^data:([^;]+);base64,(.+)$/);
  if (!m) return null;
  return { mimeType: m[1], data: m[2] };
}

// ─── Routes ─────────────────────────────────────────────────────────────────

app.get('/api/health', (req, res) => {
  res.json({ ok: true, storage: usePg ? 'postgres' : 'json', name: 'Babochka AI' });
});

app.get('/api/settings/public', async (req, res) => {
  const s = await dbGetSettings();
  res.json({
    model: s.model,
    style: s.style,
    defaultLanguage: s.defaultLanguage,
    imageGenEnabled: Boolean(s.imageGenEnabled),
    apiKeyConfigured: Boolean(s.apiKey || process.env.GEMINI_API_KEY)
  });
});

// Auth
app.post('/api/auth/register', async (req, res) => {
  try {
    const name = String(req.body.name || '').trim();
    const phone = normalizePhone(req.body.phone);
    const password = String(req.body.password || '');
    const confirmPassword = String(req.body.confirmPassword || '');

    if (name.length < 2) return res.status(400).json({ error: 'Введите корректное имя (минимум 2 символа)' });
    if (phone.length < 8) return res.status(400).json({ error: 'Введите корректный номер телефона' });
    if (password.length < 4) return res.status(400).json({ error: 'Пароль должен содержать минимум 4 символа' });
    if (confirmPassword && password !== confirmPassword) {
      return res.status(400).json({ error: 'Пароли не совпадают' });
    }

    const exists = await dbFindUserByPhone(phone);
    if (exists) return res.status(409).json({ error: 'Аккаунт с этим номером уже существует' });

    const passwordHash = await bcrypt.hash(password, 10);
    const user = await dbCreateUser({
      id: newId(),
      name,
      phone,
      passwordHash,
      role: phone === ADMIN_PHONE ? 'admin' : 'user'
    });
    const token = signToken(user);
    res.status(201).json({ token, user: publicUser(user) });
  } catch (err) {
    console.error('Register error:', err);
    res.status(500).json({ error: 'Ошибка регистрации' });
  }
});

app.post('/api/auth/login', async (req, res) => {
  try {
    const phone = normalizePhone(req.body.phone);
    const password = String(req.body.password || '');
    if (!phone || !password) return res.status(400).json({ error: 'Введите номер и пароль' });

    const user = await dbFindUserByPhone(phone);
    if (!user) return res.status(401).json({ error: 'Неверный номер или пароль' });

    const valid = await bcrypt.compare(password, user.passwordHash);
    if (!valid) return res.status(401).json({ error: 'Неверный номер или пароль' });

    const token = signToken(user);
    res.json({ token, user: publicUser(user) });
  } catch (err) {
    console.error('Login error:', err);
    res.status(500).json({ error: 'Ошибка входа' });
  }
});

app.get('/api/auth/me', requireAuth, (req, res) => {
  res.json({ user: publicUser(req.user) });
});

// Admin Settings
app.get('/api/admin/settings', requireAuth, requireAdmin, async (req, res) => {
  const s = await dbGetSettings();
  const effectiveKey = s.apiKey || process.env.GEMINI_API_KEY || '';
  res.json({
    apiKeyConfigured: Boolean(effectiveKey),
    apiKeyMasked: maskKey(effectiveKey),
    model: s.model,
    style: s.style,
    systemPrompt: s.systemPrompt,
    defaultLanguage: s.defaultLanguage,
    imageGenEnabled: Boolean(s.imageGenEnabled),
    storage: usePg ? 'postgres' : 'json'
  });
});

app.put('/api/admin/settings', requireAuth, requireAdmin, async (req, res) => {
  try {
    const current = await dbGetSettings();
    const incomingKey = typeof req.body.apiKey === 'string' ? req.body.apiKey.trim() : undefined;
    const clearKey = Boolean(req.body.clearApiKey);

    const updated = await dbSaveSettings({
      apiKey: clearKey ? '' : (incomingKey ? incomingKey : current.apiKey),
      model: req.body.model || current.model,
      style: STYLE_PROMPTS[req.body.style] ? req.body.style : current.style,
      systemPrompt: typeof req.body.systemPrompt === 'string' ? req.body.systemPrompt.slice(0, 4000) : current.systemPrompt,
      defaultLanguage: req.body.defaultLanguage || current.defaultLanguage,
      imageGenEnabled: typeof req.body.imageGenEnabled === 'boolean' ? req.body.imageGenEnabled : current.imageGenEnabled
    });

    res.json({
      ok: true,
      apiKeyConfigured: Boolean(updated.apiKey || process.env.GEMINI_API_KEY),
      apiKeyMasked: maskKey(updated.apiKey || process.env.GEMINI_API_KEY || ''),
      model: updated.model,
      style: updated.style,
      systemPrompt: updated.systemPrompt,
      defaultLanguage: updated.defaultLanguage,
      imageGenEnabled: Boolean(updated.imageGenEnabled)
    });
  } catch (err) {
    console.error('Save settings error:', err);
    res.status(500).json({ error: 'Не удалось сохранить настройки' });
  }
});

app.get('/api/admin/users', requireAuth, requireAdmin, async (req, res) => {
  const users = await dbListUsers();
  res.json({ users });
});

// Chats CRUD
app.get('/api/chats', requireAuth, async (req, res) => {
  const chats = await dbListChats(req.user.id);
  res.json({ chats });
});

app.post('/api/chats', requireAuth, async (req, res) => {
  const chat = await dbCreateChat(req.user.id, req.body.title || 'Новый чат');
  res.status(201).json({ chat });
});

app.get('/api/chats/:id', requireAuth, async (req, res) => {
  const chat = await dbGetChat(req.params.id, req.user.id);
  if (!chat) return res.status(404).json({ error: 'Чат не найден' });
  res.json({ chat });
});

app.patch('/api/chats/:id', requireAuth, async (req, res) => {
  await dbUpdateChatTitle(req.params.id, req.user.id, req.body.title || 'Новый чат');
  res.json({ ok: true });
});

app.delete('/api/chats/:id', requireAuth, async (req, res) => {
  await dbDeleteChat(req.params.id, req.user.id);
  res.json({ ok: true });
});

// AI Chat Proxy
app.post('/api/chat', requireAuth, async (req, res) => {
  try {
    const settings = await dbGetSettings();
    const apiKey = settings.apiKey || process.env.GEMINI_API_KEY || '';
    if (!apiKey) {
      return res.status(400).json({
        error: 'API ключ не настроен. Администратор должен добавить Gemini API ключ в настройках.'
      });
    }

    const text = String(req.body.text || '').trim();
    const images = Array.isArray(req.body.images) ? req.body.images.slice(0, 4) : [];
    const language = req.body.language || settings.defaultLanguage || 'auto';
    let chatId = req.body.chatId;

    if (!text && images.length === 0) {
      return res.status(400).json({ error: 'Сообщение не может быть пустым' });
    }

    let chat = chatId ? await dbGetChat(chatId, req.user.id) : null;
    if (!chat) {
      const autoTitle = (text || 'Анализ изображения').slice(0, 42);
      chat = await dbCreateChat(req.user.id, autoTitle);
      chatId = chat.id;
    } else if ((chat.messages || []).length === 0 && (chat.title === 'Новый чат' || !chat.title)) {
      await dbUpdateChatTitle(chatId, req.user.id, (text || 'Анализ изображения').slice(0, 42));
    }

    // Save user message
    await dbAddMessage({ chatId, role: 'user', text, images });

    // Build Gemini contents from last 18 messages for rich context
    const history = (chat.messages || []).slice(-18);
    const contents = [];
    for (const m of history) {
      const parts = [];
      if (m.text) parts.push({ text: m.text });
      if (Array.isArray(m.images)) {
        for (const imgUrl of m.images.slice(0, 3)) {
          const parsed = parseDataUrl(imgUrl);
          if (parsed) parts.push({ inline_data: { mime_type: parsed.mimeType, data: parsed.data } });
        }
      }
      if (parts.length > 0) {
        contents.push({ role: m.role === 'model' ? 'model' : 'user', parts });
      }
    }

    // Current turn
    const currentParts = [];
    if (text) currentParts.push({ text });
    else currentParts.push({ text: 'Подробно опиши и проанализируй это изображение.' });
    for (const imgUrl of images) {
      const parsed = parseDataUrl(imgUrl);
      if (parsed) currentParts.push({ inline_data: { mime_type: parsed.mimeType, data: parsed.data } });
    }
    contents.push({ role: 'user', parts: currentParts });

    const langMap = {
      auto: 'Всегда отвечай на том же языке, на котором написал пользователь (русский, таджикский, английский, узбекский, персидский или любой другой язык).',
      ru: 'Отвечай на русском языке, если пользователь явно не попросит другой язык.',
      tj: 'Ба забони тоҷикӣ ҷавоб деҳ, агар корбар забони дигар напурсад.',
      en: 'Respond in English unless the user asks for another language.',
      uz: "Foydalanuvchi boshqa til so'ramasa, o'zbek tilida javob ber."
    };

    const sysParts = [
      STYLE_PROMPTS[settings.style] || STYLE_PROMPTS.friendly,
      langMap[language] || langMap.auto,
      settings.systemPrompt ? `Дополнительные указания администратора:\n${settings.systemPrompt}` : ''
    ].filter(Boolean);

    const model = settings.model || 'gemini-2.5-flash';
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;

    const gRes = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        system_instruction: { parts: [{ text: sysParts.join('\n\n') }] },
        contents,
        generationConfig: {
          temperature: settings.style === 'creative' ? 0.95 : settings.style === 'concise' ? 0.4 : 0.7,
          maxOutputTokens: 2048
        }
      })
    });

    const gData = await gRes.json();
    if (!gRes.ok) {
      const msg = gData?.error?.message || `Ошибка Gemini API (${gRes.status})`;
      return res.status(gRes.status >= 400 && gRes.status < 600 ? gRes.status : 500).json({ error: msg });
    }

    const aiText =
      gData?.candidates?.[0]?.content?.parts
        ?.map((p) => p.text || '')
        .join('')
        .trim() || 'Не удалось получить ответ от модели. Попробуйте переформулировать запрос.';

    const aiMessage = await dbAddMessage({ chatId, role: 'model', text: aiText });
    res.json({ chatId, reply: aiText, message: aiMessage });
  } catch (err) {
    console.error('Chat proxy error:', err);
    res.status(500).json({ error: err.message || 'Внутренняя ошибка сервера при обращении к ИИ' });
  }
});

// AI Image Generation Proxy
app.post('/api/generate-image', requireAuth, async (req, res) => {
  try {
    const settings = await dbGetSettings();
    if (!settings.imageGenEnabled) {
      return res.status(403).json({ error: 'Генерация изображений отключена администратором.' });
    }
    const apiKey = settings.apiKey || process.env.GEMINI_API_KEY || '';
    if (!apiKey) {
      return res.status(400).json({ error: 'API ключ не настроен администратором.' });
    }

    const prompt = String(req.body.prompt || '').trim();
    if (!prompt) return res.status(400).json({ error: 'Опишите изображение, которое нужно создать.' });

    let chatId = req.body.chatId;
    let chat = chatId ? await dbGetChat(chatId, req.user.id) : null;
    if (!chat) {
      chat = await dbCreateChat(req.user.id, `Фото: ${prompt.slice(0, 32)}`);
      chatId = chat.id;
    }

    await dbAddMessage({ chatId, role: 'user', text: `Создай изображение: ${prompt}` });

    let imageUrl = null;
    let lastError = null;

    // 1) Try Imagen 3 predict endpoint
    try {
      const iRes = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/imagen-3.0-generate-002:predict?key=${encodeURIComponent(apiKey)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            instances: [{ prompt }],
            parameters: { sampleCount: 1 }
          })
        }
      );
      const iData = await iRes.json();
      if (iRes.ok && iData?.predictions?.[0]?.bytesBase64Encoded) {
        const mime = iData.predictions[0].mimeType || 'image/png';
        imageUrl = `data:${mime};base64,${iData.predictions[0].bytesBase64Encoded}`;
      } else {
        lastError = iData?.error?.message || `Imagen status ${iRes.status}`;
      }
    } catch (e) {
      lastError = e.message;
    }

    // 2) Fallback: Gemini native image generation
    if (!imageUrl) {
      for (const imgModel of ['gemini-2.5-flash-image', 'gemini-2.0-flash-exp-image-generation']) {
        try {
          const gRes = await fetch(
            `https://generativelanguage.googleapis.com/v1beta/models/${imgModel}:generateContent?key=${encodeURIComponent(apiKey)}`,
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                contents: [{ parts: [{ text: prompt }] }],
                generationConfig: { responseModalities: ['TEXT', 'IMAGE'] }
              })
            }
          );
          const gData = await gRes.json();
          const parts = gData?.candidates?.[0]?.content?.parts || [];
          const imgPart = parts.find((p) => p.inlineData?.data || p.inline_data?.data);
          if (gRes.ok && imgPart) {
            const raw = imgPart.inlineData || imgPart.inline_data;
            const mime = raw.mimeType || raw.mime_type || 'image/png';
            imageUrl = `data:${mime};base64,${raw.data}`;
            break;
          }
          lastError = gData?.error?.message || `${imgModel} status ${gRes.status}`;
        } catch (e) {
          lastError = e.message;
        }
      }
    }

    if (!imageUrl) {
      return res.status(502).json({
        error: `Не удалось сгенерировать изображение. Проверьте, что вашему API ключу доступна генерация фото (Imagen / Gemini Image). Детали: ${lastError || 'неизвестно'}`
      });
    }

    const aiMessage = await dbAddMessage({
      chatId,
      role: 'model',
      text: `Готово! Изображение по запросу: «${prompt}»`,
      generatedImage: imageUrl
    });

    res.json({ chatId, imageUrl, message: aiMessage });
  } catch (err) {
    console.error('Image generation error:', err);
    res.status(500).json({ error: err.message || 'Ошибка генерации изображения' });
  }
});

// SPA fallback
app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

initStorage().then(() => {
  app.listen(PORT, () => {
    console.log(`Babochka AI server listening on http://localhost:${PORT}`);
  });
});
