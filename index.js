const express = require('express');
const sqlite3 = require('sqlite3').verbose();
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;

const BOT_TOKEN = process.env.BOT_TOKEN || '9062520798:AAFMbD3LkKZTuXgC6JjJKTyRJ4wPR62n3ZY';
const ADMIN_ID = String(process.env.ADMIN_ID || '5295757228');
const WEB_APP_URL = process.env.WEB_APP_URL || 'https://my-ad-bot-nz8i.onrender.com';
const RECEIVER_WALLET = process.env.RECEIVER_WALLET || 'UQCdp7ZsYCao6qQwFxI7QG7J98cVDiF_KyEtiwq8RuF-XGsH';
const BOT_USERNAME = process.env.BOT_USERNAME || 'AdRewardUsdt_bot';

const USDT_JETTON_MASTER = 'EQCxE6mUtQJKFnGfaROTKOt1lZbDiiX1kCixRv7Nw2Id_sDs';

const AD_REWARD = 0.0003;
const PARTNER_REWARD = 0.005;
const MIN_WITHDRAW = 0.10;

const PACKAGES = {
  '50': { count: 50, priceUsdt: 1 },
  '100': { count: 100, priceUsdt: 2 },
  '200': { count: 200, priceUsdt: 3 }
};

app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(express.static(__dirname));

const dbPath = process.env.DB_PATH || path.join(__dirname, 'users.db');
const db = new sqlite3.Database(dbPath);

function runAsync(sql, params = []) {
  return new Promise((resolve, reject) => {
    db.run(sql, params, function onRun(err) {
      if (err) reject(err);
      else resolve(this);
    });
  });
}

function getAsync(sql, params = []) {
  return new Promise((resolve, reject) => {
    db.get(sql, params, (err, row) => {
      if (err) reject(err);
      else resolve(row);
    });
  });
}

function allAsync(sql, params = []) {
  return new Promise((resolve, reject) => {
    db.all(sql, params, (err, rows) => {
      if (err) reject(err);
      else resolve(rows);
    });
  });
}

async function initDatabase() {
  await runAsync(`
    CREATE TABLE IF NOT EXISTS users (
      user_id TEXT PRIMARY KEY,
      username TEXT DEFAULT '',
      first_name TEXT DEFAULT '',
      balance REAL NOT NULL DEFAULT 0,
      invited_by TEXT DEFAULT NULL,
      created_at INTEGER NOT NULL
    )
  `);

  await runAsync(`
    CREATE TABLE IF NOT EXISTS promotions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      promoter_id TEXT NOT NULL,
      promo_type TEXT NOT NULL,
      title TEXT NOT NULL,
      url TEXT NOT NULL,
      target_count INTEGER NOT NULL,
      claimed_count INTEGER NOT NULL DEFAULT 0,
      price_usdt REAL NOT NULL,
      created_at INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      tx_hash TEXT DEFAULT NULL
    )
  `);

  await runAsync(`
    CREATE TABLE IF NOT EXISTS partner_claims (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      promo_id INTEGER NOT NULL,
      user_id TEXT NOT NULL,
      claimed_at INTEGER NOT NULL,
      UNIQUE(promo_id, user_id)
    )
  `);

  await runAsync(`
    CREATE TABLE IF NOT EXISTS withdrawals (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id TEXT NOT NULL,
      amount REAL NOT NULL,
      wallet_address TEXT NOT NULL,
      network TEXT NOT NULL DEFAULT 'ton',
      status TEXT NOT NULL DEFAULT 'pending',
      created_at INTEGER NOT NULL
    )
  `);

  await runAsync(`
    CREATE TABLE IF NOT EXISTS used_transactions (
      tx_key TEXT PRIMARY KEY,
      promo_id INTEGER NOT NULL,
      used_at INTEGER NOT NULL
    )
  `);
}

function normalizeUserId(rawId) {
  const clean = String(rawId || '').trim();
  if (!clean) return 'guest_default_user';
  return clean.startsWith('tg_') ? clean : `tg_${clean}`;
}

async function ensureUser(rawId, extra = {}) {
  const userId = normalizeUserId(rawId);
  let user = await getAsync('SELECT * FROM users WHERE user_id = ?', [userId]);
  const nowSec = Math.floor(Date.now() / 1000);

  if (!user) {
    const refId = extra.invitedBy && normalizeUserId(extra.invitedBy) !== userId
      ? normalizeUserId(extra.invitedBy)
      : null;

    await runAsync(
      `INSERT INTO users (user_id, username, first_name, balance, invited_by, created_at)
       VALUES (?, ?, ?, 0, ?, ?)`,
      [userId, extra.username || '', extra.firstName || '', refId, nowSec]
    );
    user = await getAsync('SELECT * FROM users WHERE user_id = ?', [userId]);
  } else if (extra.username || extra.firstName) {
    await runAsync(
      `UPDATE users SET username = COALESCE(NULLIF(?, ''), username), first_name = COALESCE(NULLIF(?, ''), first_name) WHERE user_id = ?`,
      [extra.username || '', extra.firstName || '', userId]
    );
    user = await getAsync('SELECT * FROM users WHERE user_id = ?', [userId]);
  }

  return user;
}

function roundBalance(num) {
  return Math.round((Number(num) + Number.EPSILON) * 1000000) / 1000000;
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

async function sendTelegramMessage(chatId, text, replyMarkup = null) {
  if (!BOT_TOKEN) return;
  try {
    const payload = {
      chat_id: chatId,
      text,
      parse_mode: 'HTML',
      disable_web_page_preview: true
    };
    if (replyMarkup) {
      payload.reply_markup = replyMarkup;
    }
    await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
  } catch (err) {
    console.error('Telegram sendMessage error:', err.message);
  }
}

async function checkUsdtPaymentForPromo(promo) {
  const minAcceptedTime = Number(promo.created_at) - 20;
  const expectedAmount = Number(promo.price_usdt);
  const endpoints = [
    `https://tonapi.io/v2/accounts/${encodeURIComponent(RECEIVER_WALLET)}/jettons/${encodeURIComponent(USDT_JETTON_MASTER)}/history?limit=25`,
    `https://tonapi.io/v2/blockchain/accounts/${encodeURIComponent(RECEIVER_WALLET)}/transactions?limit=25`
  ];

  for (const url of endpoints) {
    try {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 9000);
      const res = await fetch(url, { signal: controller.signal });
      clearTimeout(timeoutId);
      if (!res.ok) continue;

      const data = await res.json();
      const events = Array.isArray(data.events)
        ? data.events
        : Array.isArray(data.transactions)
          ? data.transactions
          : [];

      for (const item of events) {
        const txTime = Number(
          item.timestamp ||
          item.utime ||
          (item.in_msg && item.in_msg.created_at) ||
          0
        );
        if (!txTime || txTime < minAcceptedTime) continue;

        let amountUsdt = 0;
        const txId = String(item.event_id || item.hash || item.lt || `${txTime}_${Math.random()}`);

        if (Array.isArray(item.actions)) {
          for (const act of item.actions) {
            if (act.type === 'JettonTransfer' && act.JettonTransfer) {
              const jt = act.JettonTransfer;
              const masterAddr = (jt.jetton && jt.jetton.address) || '';
              if (!masterAddr || masterAddr.toLowerCase() === USDT_JETTON_MASTER.toLowerCase() || url.includes('/jettons/')) {
                const decimals = Number((jt.jetton && jt.jetton.decimals) || 6);
                amountUsdt = Number(jt.amount || 0) / Math.pow(10, decimals);
                break;
              }
            }
          }
        } else if (item.in_msg && item.in_msg.decoded_body && item.in_msg.decoded_body.amount) {
          amountUsdt = Number(item.in_msg.decoded_body.amount) / 1e6;
        }

        if (amountUsdt + 0.0001 >= expectedAmount) {
          const alreadyUsed = await getAsync('SELECT tx_key FROM used_transactions WHERE tx_key = ?', [txId]);
          if (!alreadyUsed) {
            return { matched: true, txId, amountUsdt, txTime };
          }
        }
      }
    } catch (err) {
      console.error('TON USDT check error:', err.message);
    }
  }

  return { matched: false };
}

async function runAutoVerificationCycle() {
  try {
    const pendingPromos = await allAsync(
      `SELECT * FROM promotions WHERE status = 'pending' ORDER BY id ASC`
    );

    for (const promo of pendingPromos) {
      const check = await checkUsdtPaymentForPromo(promo);
      if (check.matched) {
        await runAsync(
          `INSERT OR IGNORE INTO used_transactions (tx_key, promo_id, used_at) VALUES (?, ?, ?)`,
          [check.txId, promo.id, Math.floor(Date.now() / 1000)]
        );
        await runAsync(
          `UPDATE promotions SET status = 'active', tx_hash = ? WHERE id = ? AND status = 'pending'`,
          [check.txId, promo.id]
        );

        await sendTelegramMessage(
          ADMIN_ID,
          `✅ <b>تفعيل ترويج تلقائي (USDT - TON)</b>\n` +
          `• النوع: ${promo.promo_type === 'bot' ? 'بوت' : 'قناة'}\n` +
          `• الاسم: ${escapeHtml(promo.title)}\n` +
          `• الرابط: ${escapeHtml(promo.url)}\n` +
          `• الباقة: ${promo.target_count} (${promo.price_usdt} USDT)\n` +
          `• المروّج: <code>${escapeHtml(promo.promoter_id)}</code>\n` +
          `• المعاملة: <code>${escapeHtml(check.txId)}</code>`
        );
      }
    }
  } catch (err) {
    console.error('Verification cycle error:', err.message);
  }
}

async function handleTelegramUpdate(update) {
  const msg = update && update.message;
  if (!msg || !msg.chat) return;

  const chatId = msg.chat.id;
  const from = msg.from || {};
  const text = String(msg.text || '').trim();

  let startParam = '';
  if (text.startsWith('/start')) {
    const parts = text.split(/\s+/);
    startParam = parts[1] || '';
  }

  const invitedBy = startParam.startsWith('ref_') ? startParam.replace(/^ref_/, '') : null;
  await ensureUser(from.id, {
    username: from.username || '',
    firstName: from.first_name || '',
    invitedBy
  });

  if (text.startsWith('/start')) {
    await sendTelegramMessage(
      chatId,
      `أهلاً بك في <b>AdReward USDT</b> 👋\n\n` +
      `شاهد الإعلانات، نفّذ مهام الشركاء، ادعُ أصدقاءك، أو ابدأ الترويج لقناتك أو بوتك بسهولة.`,
      {
        inline_keyboard: [
          [
            {
              text: '🚀 فتح التطبيق المصغّر',
              web_app: { url: WEB_APP_URL }
            }
          ]
        ]
      }
    );
  }
}

app.post('/webhook', async (req, res) => {
  res.status(200).send('OK');
  try {
    await handleTelegramUpdate(req.body || {});
  } catch (err) {
    console.error('Webhook handling error:', err.message);
  }
});

app.post(`/bot${BOT_TOKEN}`, async (req, res) => {
  res.status(200).send('OK');
  try {
    await handleTelegramUpdate(req.body || {});
  } catch (err) {
    console.error('Bot webhook handling error:', err.message);
  }
});

app.get('/api/state', async (req, res) => {
  try {
    const user = await ensureUser(req.query.userId, {
      username: req.query.username || '',
      firstName: req.query.firstName || '',
      invitedBy: req.query.ref || ''
    });

    const rawIdForInvite = user.user_id.replace(/^tg_/, '');
    const inviteLink = `https://t.me/${BOT_USERNAME}?start=ref_${rawIdForInvite}`;

    res.json({
      ok: true,
      user: {
        userId: user.user_id,
        balance: roundBalance(user.balance),
        inviteLink
      },
      config: {
        adReward: AD_REWARD,
        partnerReward: PARTNER_REWARD,
        minWithdraw: MIN_WITHDRAW,
        receiverWallet: RECEIVER_WALLET,
        packages: PACKAGES
      }
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: 'تعذر تحميل بيانات اللاعب' });
  }
});

app.post('/api/ad-reward', async (req, res) => {
  try {
    const { userId, provider } = req.body || {};
    const validProviders = ['adsgram', 'monetag'];
    if (!validProviders.includes(String(provider || '').toLowerCase())) {
      return res.status(400).json({ ok: false, error: 'مزود إعلان غير صالح' });
    }

    const user = await ensureUser(userId);
    const nextBalance = roundBalance(Number(user.balance) + AD_REWARD);

    await runAsync('UPDATE users SET balance = ? WHERE user_id = ?', [nextBalance, user.user_id]);

    res.json({
      ok: true,
      reward: AD_REWARD,
      balance: nextBalance
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: 'تعذر إضافة مكافأة الإعلان' });
  }
});

app.get('/api/partners', async (req, res) => {
  try {
    const user = await ensureUser(req.query.userId);
    const items = await allAsync(
      `SELECT p.*
       FROM promotions p
       WHERE p.status = 'active'
         AND p.claimed_count < p.target_count
         AND NOT EXISTS (
           SELECT 1 FROM partner_claims pc
           WHERE pc.promo_id = p.id AND pc.user_id = ?
         )
       ORDER BY p.id DESC`,
      [user.user_id]
    );

    res.json({
      ok: true,
      reward: PARTNER_REWARD,
      partners: items
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: 'تعذر تحميل قائمة الشركاء' });
  }
});

app.post('/api/partners/claim', async (req, res) => {
  try {
    const { userId, promoId } = req.body || {};
    const numericId = Number(promoId);
    if (!numericId) {
      return res.status(400).json({ ok: false, error: 'معرّف الإعلان غير صحيح' });
    }

    const user = await ensureUser(userId);
    const promo = await getAsync(
      `SELECT * FROM promotions WHERE id = ? AND status = 'active' AND claimed_count < target_count`,
      [numericId]
    );

    if (!promo) {
      return res.status(404).json({ ok: false, error: 'هذا الإعلان لم يعد متاحاً' });
    }

    const existingClaim = await getAsync(
      `SELECT id FROM partner_claims WHERE promo_id = ? AND user_id = ?`,
      [numericId, user.user_id]
    );

    if (existingClaim) {
      return res.status(400).json({ ok: false, error: 'تم استلام مكافأة هذا العنصر مسبقاً' });
    }

    await runAsync(
      `INSERT INTO partner_claims (promo_id, user_id, claimed_at) VALUES (?, ?, ?)`,
      [numericId, user.user_id, Math.floor(Date.now() / 1000)]
    );

    const updatedCount = Number(promo.claimed_count) + 1;
    const nextPromoStatus = updatedCount >= Number(promo.target_count) ? 'completed' : 'active';

    await runAsync(
      `UPDATE promotions SET claimed_count = ?, status = ? WHERE id = ?`,
      [updatedCount, nextPromoStatus, numericId]
    );

    const nextBalance = roundBalance(Number(user.balance) + PARTNER_REWARD);
    await runAsync('UPDATE users SET balance = ? WHERE user_id = ?', [nextBalance, user.user_id]);

    res.json({
      ok: true,
      reward: PARTNER_REWARD,
      balance: nextBalance,
      url: promo.url
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: 'تعذر تأكيد مكافأة الشريك' });
  }
});

app.post('/api/withdraw', async (req, res) => {
  try {
    const { userId, amount, walletAddress } = req.body || {};
    const numericAmount = Number(amount);
    const cleanWallet = String(walletAddress || '').trim();

    if (!Number.isFinite(numericAmount) || numericAmount < MIN_WITHDRAW) {
      return res.status(400).json({
        ok: false,
        error: `الحد الأدنى للسحب هو ${MIN_WITHDRAW.toFixed(2)} USDT`
      });
    }

    if (!cleanWallet || cleanWallet.length < 20) {
      return res.status(400).json({
        ok: false,
        error: 'يرجى إدخال عنوان محفظة TON صحيح'
      });
    }

    const user = await ensureUser(userId);
    const currentBalance = roundBalance(user.balance);

    if (numericAmount > currentBalance) {
      return res.status(400).json({
        ok: false,
        error: 'الرصيد غير كافٍ لإتمام طلب السحب'
      });
    }

    const nextBalance = roundBalance(currentBalance - numericAmount);
    await runAsync('UPDATE users SET balance = ? WHERE user_id = ?', [nextBalance, user.user_id]);

    const nowSec = Math.floor(Date.now() / 1000);
    const insertRes = await runAsync(
      `INSERT INTO withdrawals (user_id, amount, wallet_address, network, status, created_at)
       VALUES (?, ?, ?, 'ton', 'pending', ?)`,
      [user.user_id, numericAmount, cleanWallet, nowSec]
    );

    await sendTelegramMessage(
      ADMIN_ID,
      `💸 <b>طلب سحب جديد (TON)</b>\n` +
      `• رقم الطلب: <code>#${insertRes.lastID}</code>\n` +
      `• اللاعب: <code>${escapeHtml(user.user_id)}</code>\n` +
      `• المبلغ: <b>${numericAmount} USDT</b>\n` +
      `• الشبكة: <b>TON</b>\n` +
      `• المحفظة: <code>${escapeHtml(cleanWallet)}</code>`
    );

    res.json({
      ok: true,
      requestId: insertRes.lastID,
      balance: nextBalance
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: 'تعذر تسجيل طلب السحب' });
  }
});

app.post('/api/promotions', async (req, res) => {
  try {
    const { userId, promoType, title, url, packageKey } = req.body || {};
    const cleanType = promoType === 'bot' ? 'bot' : 'channel';
    const cleanTitle = String(title || '').trim();
    const cleanUrl = String(url || '').trim();
    const pkg = PACKAGES[String(packageKey || '')];

    if (!cleanTitle) {
      return res.status(400).json({ ok: false, error: 'يرجى إدخال اسم القناة أو البوت' });
    }

    if (!cleanUrl || (!cleanUrl.startsWith('https://') && !cleanUrl.startsWith('http://') && !cleanUrl.startsWith('@'))) {
      return res.status(400).json({ ok: false, error: 'يرجى إدخال رابط صحيح للقناة أو البوت' });
    }

    if (!pkg) {
      return res.status(400).json({ ok: false, error: 'يرجى اختيار باقة صحيحة (50 أو 100 أو 200)' });
    }

    const formattedUrl = cleanUrl.startsWith('@')
      ? `https://t.me/${cleanUrl.slice(1)}`
      : cleanUrl;

    const user = await ensureUser(userId);
    const createdAt = Math.floor(Date.now() / 1000);

    const insertRes = await runAsync(
      `INSERT INTO promotions (promoter_id, promo_type, title, url, target_count, claimed_count, price_usdt, created_at, status)
       VALUES (?, ?, ?, ?, ?, 0, ?, ?, 'pending')`,
      [user.user_id, cleanType, cleanTitle, formattedUrl, pkg.count, pkg.priceUsdt, createdAt]
    );

    const promoId = insertRes.lastID;
    const promoRecord = await getAsync('SELECT * FROM promotions WHERE id = ?', [promoId]);
    const immediateCheck = await checkUsdtPaymentForPromo(promoRecord);

    if (immediateCheck.matched) {
      await runAsync(
        `INSERT OR IGNORE INTO used_transactions (tx_key, promo_id, used_at) VALUES (?, ?, ?)`,
        [immediateCheck.txId, promoId, Math.floor(Date.now() / 1000)]
      );
      await runAsync(
        `UPDATE promotions SET status = 'active', tx_hash = ? WHERE id = ?`,
        [immediateCheck.txId, promoId]
      );

      await sendTelegramMessage(
        ADMIN_ID,
        `✅ <b>تفعيل ترويج تلقائي فوري (USDT - TON)</b>\n` +
        `• النوع: ${cleanType === 'bot' ? 'بوت' : 'قناة'}\n` +
        `• الاسم: ${escapeHtml(cleanTitle)}\n` +
        `• الرابط: ${escapeHtml(formattedUrl)}\n` +
        `• الباقة: ${pkg.count} (${pkg.priceUsdt} USDT)\n` +
        `• المعاملة: <code>${escapeHtml(immediateCheck.txId)}</code>`
      );

      return res.json({
        ok: true,
        promoId,
        status: 'active',
        message: 'تم التحقق من وصول USDT تلقائياً وتم نشر الترويج في قسم الشركاء.'
      });
    }

    await sendTelegramMessage(
      ADMIN_ID,
      `📢 <b>طلب ترويج بانتظار التحقق التلقائي</b>\n` +
      `• رقم الطلب: <code>#${promoId}</code>\n` +
      `• النوع: ${cleanType === 'bot' ? 'بوت' : 'قناة'}\n` +
      `• الاسم: ${escapeHtml(cleanTitle)}\n` +
      `• الرابط: ${escapeHtml(formattedUrl)}\n` +
      `• الباقة: ${pkg.count} (المطلوب: ${pkg.priceUsdt} USDT)\n` +
      `• المحفظة: <code>${RECEIVER_WALLET}</code>`
    );

    res.json({
      ok: true,
      promoId,
      status: 'pending',
      message: `تم تسجيل الطلب. أرسل ${pkg.priceUsdt} USDT (شبكة TON) إلى المحفظة وسيتم التفعيل تلقائياً عند وصول المعاملة.`
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: 'تعذر إرسال طلب الترويج' });
  }
});

app.get('/api/promotions/status', async (req, res) => {
  try {
    const promoId = Number(req.query.promoId);
    if (!promoId) {
      return res.status(400).json({ ok: false, error: 'معرّف الطلب مطلوب' });
    }

    let promo = await getAsync('SELECT * FROM promotions WHERE id = ?', [promoId]);
    if (!promo) {
      return res.status(404).json({ ok: false, error: 'الطلب غير موجود' });
    }

    if (promo.status === 'pending') {
      const check = await checkUsdtPaymentForPromo(promo);
      if (check.matched) {
        await runAsync(
          `INSERT OR IGNORE INTO used_transactions (tx_key, promo_id, used_at) VALUES (?, ?, ?)`,
          [check.txId, promo.id, Math.floor(Date.now() / 1000)]
        );
        await runAsync(
          `UPDATE promotions SET status = 'active', tx_hash = ? WHERE id = ? AND status = 'pending'`,
          [check.txId, promo.id]
        );
        promo = await getAsync('SELECT * FROM promotions WHERE id = ?', [promoId]);

        await sendTelegramMessage(
          ADMIN_ID,
          `✅ <b>تفعيل ترويج تلقائي (USDT - TON)</b>\n` +
          `• رقم الطلب: <code>#${promo.id}</code>\n` +
          `• الاسم: ${escapeHtml(promo.title)}\n` +
          `• الباقة: ${promo.target_count} (${promo.price_usdt} USDT)\n` +
          `• المعاملة: <code>${escapeHtml(check.txId)}</code>`
        );
      }
    }

    res.json({
      ok: true,
      status: promo.status,
      promo
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: 'تعذر فحص حالة الترويج' });
  }
});

app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});

initDatabase()
  .then(() => {
    setInterval(runAutoVerificationCycle, 12000);
    app.listen(PORT, () => {
      console.log(`Server running on port ${PORT}`);
    });
  })
  .catch((err) => {
    console.error('Failed to initialize database:', err.message);
  });
