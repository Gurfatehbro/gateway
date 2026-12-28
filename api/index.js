require('dotenv').config();
const express = require('express');
const cors = require('cors');
const crypto = require('crypto');
const mongoose = require('mongoose');
const { ImapFlow } = require('imapflow');
const { simpleParser } = require('mailparser');

const { MerchantModel, OrderModel } = require('../services/mongo');
const qrHelper = require('../services/qrHelper');
const { parsePaymentEmail } = require('../services/paymentParser');

const app = express();
app.use(cors());
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// ------------------------------------------------------------------
// Serverless MongoDB Connection Cache
// ------------------------------------------------------------------
let mongoPromise = null;
async function ensureMongo() {
  if (!process.env.MONGODB_URI) {
    throw new Error('MONGODB_URI environment variable is not set on Vercel.');
  }
  if (mongoose.connection.readyState === 1) return true;
  if (!mongoPromise) {
    mongoPromise = mongoose.connect(process.env.MONGODB_URI, {
      serverSelectionTimeoutMS: 8000,
      autoIndex: true
    }).catch((err) => {
      mongoPromise = null;
      throw err;
    });
  }
  await mongoPromise;
  return true;
}

// ------------------------------------------------------------------
// Default Merchant Helper (from Env Vars)
// ------------------------------------------------------------------
async function getOrCreateDefaultMerchant() {
  await ensureMongo();
  let merchant = await MerchantModel.findOne({ id: 'merch_default' });

  const envUpdates = {
    name: process.env.PAYEE_NAME || 'Merchant',
    businessName: process.env.BUSINESS_NAME || process.env.PAYEE_NAME || 'AuraPay Store',
    upiId: process.env.UPI_ID || 'yourhandle@upi',
    gmailUser: (process.env.GMAIL_USER || '').trim(),
    gmailAppPass: (process.env.GMAIL_APP_PASS || '').replace(/\s+/g, '')
  };

  if (!merchant) {
    merchant = await MerchantModel.create({
      id: 'merch_default',
      name: envUpdates.name,
      email: envUpdates.gmailUser || 'merchant@example.com',
      password: process.env.ADMIN_PASSWORD || crypto.randomBytes(12).toString('hex'),
      businessName: envUpdates.businessName,
      upiId: envUpdates.upiId,
      qrImagePath: '/uploads/default-qr.jpeg',
      gmailUser: envUpdates.gmailUser,
      gmailAppPass: envUpdates.gmailAppPass,
      apiKey: process.env.DEFAULT_API_KEY || `aura_live_${crypto.randomBytes(16).toString('hex')}`,
      isOnboarded: Boolean(envUpdates.upiId && envUpdates.gmailUser && envUpdates.gmailAppPass)
    });
  } else {
    // Keep env overrides synced if explicitly provided in Vercel dashboard
    let dirty = false;
    if (process.env.PAYEE_NAME && merchant.name !== process.env.PAYEE_NAME) {
      merchant.name = process.env.PAYEE_NAME;
      dirty = true;
    }
    if (process.env.BUSINESS_NAME && merchant.businessName !== process.env.BUSINESS_NAME) {
      merchant.businessName = process.env.BUSINESS_NAME;
      dirty = true;
    }
    if (process.env.UPI_ID && merchant.upiId !== process.env.UPI_ID) {
      merchant.upiId = process.env.UPI_ID;
      dirty = true;
    }
    if (process.env.GMAIL_USER && merchant.gmailUser !== envUpdates.gmailUser) {
      merchant.gmailUser = envUpdates.gmailUser;
      dirty = true;
    }
    if (process.env.GMAIL_APP_PASS && merchant.gmailAppPass !== envUpdates.gmailAppPass) {
      merchant.gmailAppPass = envUpdates.gmailAppPass;
      dirty = true;
    }
    if (dirty) await merchant.save();
  }

  return merchant;
}

// ------------------------------------------------------------------
// On-Demand Throttled Gmail IMAP Verification (Serverless-Friendly)
// ------------------------------------------------------------------
const lastCheckByMerchant = new Map(); // merchantId -> timestamp ms
const MIN_CHECK_INTERVAL_MS = 3000;

async function fetchRecentEmailPayments(gmailUser, gmailAppPass, limit = 15) {
  const user = (gmailUser || '').trim();
  const pass = (gmailAppPass || '').replace(/\s+/g, '');
  if (!user || !pass) return [];

  const client = new ImapFlow({
    host: 'imap.gmail.com',
    port: 993,
    secure: true,
    auth: { user, pass },
    logger: false,
    emitLogs: false
  });

  const payments = [];
  try {
    await client.connect();
    const lock = await client.getMailboxLock('INBOX');
    try {
      await client.noop();
      const total = client.mailbox.exists;
      if (total > 0) {
        const start = Math.max(1, total - limit + 1);
        for await (const msg of client.fetch(`${start}:${total}`, { source: true, uid: true })) {
          try {
            const parsed = await simpleParser(msg.source);
            const payment = parsePaymentEmail(parsed.subject, parsed.text, parsed.html, parsed.date, msg.uid);
            if (payment) payments.push(payment);
          } catch (_) {
            // Skip malformed single email
          }
        }
      }
    } finally {
      lock.release();
    }
  } finally {
    try { await client.logout(); } catch (_) {}
  }

  // Newest first
  payments.sort((a, b) => new Date(b.date) - new Date(a.date));
  return payments;
}

async function isPaymentAlreadyClaimed(merchantId, payment) {
  const orConditions = [];
  if (payment.utr) orConditions.push({ 'paymentDetails.utr': payment.utr });
  if (payment.txnId) orConditions.push({ 'paymentDetails.txnId': payment.txnId });
  if (orConditions.length === 0) return false;

  const existing = await OrderModel.findOne({
    merchantId,
    status: 'PAID',
    $or: orConditions
  }).select('orderId').lean();

  return Boolean(existing);
}

async function syncPendingOrdersForMerchant(merchant, { force = false, limit = 15, targetUtr = null, targetOrderId = null } = {}) {
  const now = Date.now();
  const lastCheck = lastCheckByMerchant.get(merchant.id) || 0;
  if (!force && now - lastCheck < MIN_CHECK_INTERVAL_MS) {
    return { checked: false, matched: null };
  }
  lastCheckByMerchant.set(merchant.id, now);

  if (!merchant.gmailUser || !merchant.gmailAppPass) {
    return { checked: false, matched: null };
  }

  const pendingQuery = targetOrderId
    ? { merchantId: merchant.id, orderId: targetOrderId, status: 'PENDING' }
    : { merchantId: merchant.id, status: 'PENDING' };
  const pendingOrders = await OrderModel.find(pendingQuery).sort({ createdAt: -1 });
  if (pendingOrders.length === 0) {
    return { checked: false, matched: null };
  }

  const payments = await fetchRecentEmailPayments(merchant.gmailUser, merchant.gmailAppPass, limit);
  let matchedOrder = null;

  for (const order of pendingOrders) {
    const minTimestamp = new Date(order.createdAt).getTime() - 90 * 1000;
    for (const p of payments) {
      if (Math.abs(p.amount - order.amount) >= 0.01) continue;

      if (targetUtr) {
        const cleanUtr = targetUtr.trim().toLowerCase();
        const hay = `${p.utr || ''} ${p.txnId || ''} ${p.snippet || ''}`.toLowerCase();
        if (!hay.includes(cleanUtr)) continue;
      } else {
        if (new Date(p.date).getTime() < minTimestamp) continue;
      }

      if (await isPaymentAlreadyClaimed(merchant.id, p)) continue;

      order.status = 'PAID';
      order.verifiedAt = new Date();
      order.paymentDetails = {
        amount: p.amount,
        sender: p.senderName || 'UPI Customer',
        utr: p.utr || '',
        txnId: p.txnId || '',
        rawText: p.snippet || p.rawSubject || '',
        timestamp: p.date ? new Date(p.date) : new Date()
      };
      await order.save();
      matchedOrder = order;
      break;
    }
  }

  return { checked: true, matched: matchedOrder };
}

async function allocateAmountAndCreateOrder({ merchant, amount, customerName, customerEmail, note }) {
  const numAmount = parseFloat(amount || 199.00);
  if (isNaN(numAmount) || numAmount <= 0) {
    const err = new Error('Valid payment amount required');
    err.statusCode = 400;
    throw err;
  }

  // Only consider recent pending orders (last 15 minutes) for micro-paise slots
  const cutoff = new Date(Date.now() - 15 * 60 * 1000);
  const pending = await OrderModel.find({
    merchantId: merchant.id,
    status: 'PENDING',
    createdAt: { $gte: cutoff }
  }).select('amount').lean();

  const used = new Set(pending.map((o) => Number(o.amount || 0).toFixed(2)));
  let finalAmount = numAmount;
  let offset = 0;
  while (used.has(finalAmount.toFixed(2)) && offset < 50) {
    offset++;
    finalAmount = parseFloat((numAmount + offset * 0.01).toFixed(2));
  }

  const orderId = `PAY-${Date.now().toString().slice(-6)}-${Math.floor(100 + Math.random() * 900)}`;
  const { upiUri, qrDataUrl } = await qrHelper.generateDynamicQrDataUrl({
    upiId: merchant.upiId,
    payeeName: merchant.businessName,
    amount: finalAmount,
    note: note || orderId.replace(/[^a-zA-Z0-9]/g, ''),
    orderId
  });

  const order = await OrderModel.create({
    orderId,
    merchantId: merchant.id,
    amount: finalAmount,
    customerName: customerName || 'Customer',
    customerEmail: customerEmail || '',
    note: note || `Order #${orderId}`,
    status: 'PENDING',
    dynamicUpiUrl: upiUri,
    dynamicQrDataUrl: qrDataUrl
  });

  return order;
}

// ------------------------------------------------------------------
// Health Check
// ------------------------------------------------------------------
app.get('/api/health', async (req, res) => {
  const hasMongo = Boolean(process.env.MONGODB_URI);
  const hasGmail = Boolean(process.env.GMAIL_USER && process.env.GMAIL_APP_PASS);
  let mongoOk = false;
  if (hasMongo) {
    try {
      await ensureMongo();
      mongoOk = true;
    } catch (_) {}
  }
  res.json({
    ok: true,
    mode: 'vercel-serverless',
    mongoConfigured: hasMongo,
    mongoConnected: mongoOk,
    gmailConfigured: hasGmail
  });
});

// ------------------------------------------------------------------
// 1. Auth Endpoints
// ------------------------------------------------------------------
app.post('/api/auth/register', async (req, res) => {
  try {
    await ensureMongo();
    const { name, email, password, businessName } = req.body;
    if (!email || !password) {
      return res.status(400).json({ error: 'Email and password are required' });
    }
    const existing = await MerchantModel.findOne({ email: email.toLowerCase().trim() });
    if (existing) {
      return res.status(400).json({ error: 'An account with this email already exists' });
    }
    const merchant = await MerchantModel.create({
      id: `merch_${crypto.randomBytes(6).toString('hex')}`,
      name: name || 'Merchant',
      email: email.toLowerCase().trim(),
      password,
      businessName: businessName || name || 'Store',
      apiKey: `aura_live_${crypto.randomBytes(16).toString('hex')}`
    });
    res.json({ success: true, merchant });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/auth/login', async (req, res) => {
  try {
    await ensureMongo();
    const { email, password } = req.body;
    if (!email || !password) {
      return res.status(400).json({ error: 'Email and password required' });
    }
    const merchant = await MerchantModel.findOne({ email: email.toLowerCase().trim() });
    if (!merchant || merchant.password !== password) {
      return res.status(401).json({ error: 'Invalid email or password' });
    }
    res.json({ success: true, merchant });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/auth/me', async (req, res) => {
  try {
    const merchantId = req.headers['x-merchant-id'] || 'merch_default';
    const merchant = merchantId === 'merch_default'
      ? await getOrCreateDefaultMerchant()
      : await MerchantModel.findOne({ id: merchantId });
    if (!merchant) return res.status(404).json({ error: 'Merchant not found' });
    res.json({ success: true, merchant });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ------------------------------------------------------------------
// Stateless Admin Password Auth (HMAC Signed HttpOnly Cookie)
// ------------------------------------------------------------------
const ADMIN_COOKIE_NAME = 'aurapay_admin';
const ADMIN_SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

function parseCookies(cookieHeader) {
  const cookies = {};
  if (!cookieHeader) return cookies;
  cookieHeader.split(';').forEach((part) => {
    const idx = part.indexOf('=');
    if (idx === -1) return;
    const key = part.slice(0, idx).trim();
    const val = decodeURIComponent(part.slice(idx + 1).trim());
    cookies[key] = val;
  });
  return cookies;
}

function getExpectedAdminPassword() {
  let raw = process.env.ADMIN_PASSWORD || '';
  raw = raw.trim();
  if (raw.length >= 2 && ((raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'")))) {
    raw = raw.slice(1, -1);
  }
  return raw;
}

function getSigningSecret() {
  return process.env.ADMIN_SESSION_SECRET || getExpectedAdminPassword();
}

function safeEqual(a, b) {
  const ab = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  if (ab.length !== bb.length) return false;
  return crypto.timingSafeEqual(ab, bb);
}

function createAdminToken() {
  const secret = getSigningSecret();
  const payload = String(Date.now() + ADMIN_SESSION_TTL_MS);
  const sig = crypto.createHmac('sha256', secret).update(payload).digest('hex');
  return `${payload}.${sig}`;
}

function isAdminAuthenticated(req) {
  if (!getExpectedAdminPassword()) return true;
  const cookies = parseCookies(req.headers.cookie);
  const token = cookies[ADMIN_COOKIE_NAME];
  if (!token || !token.includes('.')) return false;
  const [expStr, sig] = token.split('.');
  const exp = Number(expStr);
  if (!exp || Date.now() > exp) return false;
  const expected = crypto.createHmac('sha256', getSigningSecret()).update(expStr).digest('hex');
  return safeEqual(sig, expected);
}

function requireAdmin(req, res, next) {
  if (isAdminAuthenticated(req)) return next();
  return res.status(401).json({ error: 'Admin authentication required. Please sign in.' });
}

app.get('/api/admin/session', (req, res) => {
  const required = Boolean(getExpectedAdminPassword());
  const authenticated = isAdminAuthenticated(req);
  res.json({ required, authenticated });
});

app.post('/api/admin/login', (req, res) => {
  const adminPassword = getExpectedAdminPassword();
  if (!adminPassword) {
    return res.json({ success: true, required: false });
  }
  const provided = typeof req.body?.password === 'string' ? req.body.password.trim() : '';
  if (!provided || !safeEqual(provided, adminPassword)) {
    return res.status(401).json({ success: false, error: 'Incorrect password. Please try again.' });
  }
  const token = createAdminToken();
  const isHttps = req.headers['x-forwarded-proto'] === 'https' || req.secure;
  const parts = [
    `${ADMIN_COOKIE_NAME}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${Math.floor(ADMIN_SESSION_TTL_MS / 1000)}`
  ];
  if (isHttps) parts.push('Secure');
  res.setHeader('Set-Cookie', parts.join('; '));
  return res.json({ success: true, authenticated: true });
});

app.post('/api/admin/logout', (req, res) => {
  const isHttps = req.headers['x-forwarded-proto'] === 'https' || req.secure;
  const parts = [
    `${ADMIN_COOKIE_NAME}=`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    'Max-Age=0'
  ];
  if (isHttps) parts.push('Secure');
  res.setHeader('Set-Cookie', parts.join('; '));
  return res.json({ success: true });
});

// Admin-only IMAP check (checks INBOX & Spam for payment alerts)
app.get('/api/admin/imap-check', requireAdmin, async (req, res) => {
  try {
    const merchant = await getOrCreateDefaultMerchant();
    if (!merchant.gmailUser || !merchant.gmailAppPass) {
      return res.json({ ok: false, error: 'Gmail credentials missing' });
    }
    const client = new ImapFlow({
      host: 'imap.gmail.com',
      port: 993,
      secure: true,
      auth: {
        user: merchant.gmailUser.trim(),
        pass: merchant.gmailAppPass.replace(/\s+/g, '')
      },
      logger: false,
      emitLogs: false
    });

    async function readFolder(folderName, count = 8) {
      const items = [];
      let total = 0;
      const lock = await client.getMailboxLock(folderName);
      try {
        await client.noop();
        total = client.mailbox.exists;
        if (total > 0) {
          const start = Math.max(1, total - count + 1);
          for await (const msg of client.fetch(`${start}:${total}`, { source: true, uid: true })) {
            const parsed = await simpleParser(msg.source);
            const payment = parsePaymentEmail(parsed.subject, parsed.text, parsed.html, parsed.date, msg.uid);
            items.push({
              date: parsed.date,
              from: parsed.from?.text || '',
              subject: parsed.subject || '',
              snippet: (parsed.text || '').substring(0, 180).replace(/\s+/g, ' ').trim(),
              parsedPayment: payment ? { amount: payment.amount, utr: payment.utr, txnId: payment.txnId, sender: payment.senderName } : null
            });
          }
        }
      } finally {
        lock.release();
      }
      items.reverse();
      return { total, items };
    }

    let inbox = { total: 0, items: [] };
    let spam = { total: 0, items: [] };
    try {
      await client.connect();
      inbox = await readFolder('INBOX', 8);
      try {
        spam = await readFolder('[Gmail]/Spam', 5);
      } catch (_) {}
    } finally {
      try { await client.logout(); } catch (_) {}
    }

    return res.json({
      ok: true,
      gmailUser: merchant.gmailUser,
      inbox,
      spam
    });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

// ------------------------------------------------------------------
// 2. Onboarding & Dashboard Endpoints (Admin-Protected)
// ------------------------------------------------------------------
app.post('/api/merchant/test-email', requireAdmin, async (req, res) => {
  const { gmailUser, gmailAppPass } = req.body;
  if (!gmailUser || !gmailAppPass) {
    return res.status(400).json({ error: 'Gmail address and App Password required' });
  }
  const client = new ImapFlow({
    host: 'imap.gmail.com',
    port: 993,
    secure: true,
    auth: { user: gmailUser.trim(), pass: gmailAppPass.replace(/\s+/g, '') },
    logger: false
  });
  try {
    await client.connect();
    const lock = await client.getMailboxLock('INBOX');
    const total = client.mailbox.exists;
    lock.release();
    await client.logout();
    res.json({ success: true, message: 'Connected successfully to Gmail IMAP!', inboxCount: total });
  } catch (_) {
    res.status(400).json({
      success: false,
      error: 'Gmail authentication failed. Verify 2-Step Verification is ON and use a 16-character App Password.'
    });
  }
});

app.post('/api/merchant/complete-onboarding', requireAdmin, async (req, res) => {
  try {
    await ensureMongo();
    const { merchantId, businessName, upiId, qrImagePath, gmailUser, gmailAppPass } = req.body;
    const merchant = await MerchantModel.findOne({ id: merchantId || 'merch_default' });
    if (!merchant) return res.status(404).json({ error: 'Merchant not found' });

    if (businessName) merchant.businessName = businessName;
    if (upiId) merchant.upiId = upiId;
    if (qrImagePath) merchant.qrImagePath = qrImagePath;
    if (gmailUser) merchant.gmailUser = gmailUser.trim();
    if (gmailAppPass) merchant.gmailAppPass = gmailAppPass.replace(/\s+/g, '');
    merchant.isOnboarded = true;
    await merchant.save();

    res.json({ success: true, merchant });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/merchant/dashboard', requireAdmin, async (req, res) => {
  try {
    const merchantId = req.headers['x-merchant-id'] || 'merch_default';
    const merchant = merchantId === 'merch_default'
      ? await getOrCreateDefaultMerchant()
      : await MerchantModel.findOne({ id: merchantId });
    if (!merchant) return res.status(404).json({ error: 'Merchant not found' });

    // Auto-verify any pending orders when the merchant opens/refreshes dashboard
    try {
      await syncPendingOrdersForMerchant(merchant, { limit: 15 });
    } catch (_) {}

    const orders = await OrderModel.find({ merchantId: merchant.id }).sort({ createdAt: -1 }).limit(50).lean();
    const paidOrders = orders.filter((o) => o.status === 'PAID');
    const pendingOrders = orders.filter((o) => o.status === 'PENDING');
    const totalVolume = paidOrders.reduce((sum, o) => sum + (o.amount || 0), 0);

    res.json({
      success: true,
      merchant: {
        id: merchant.id,
        name: merchant.name,
        businessName: merchant.businessName,
        email: merchant.email,
        upiId: merchant.upiId,
        apiKey: merchant.apiKey,
        qrImagePath: merchant.qrImagePath,
        isOnboarded: merchant.isOnboarded
      },
      metrics: {
        totalVolume,
        paidCount: paidOrders.length,
        pendingCount: pendingOrders.length,
        totalOrders: orders.length,
        avgSpeed: 'On-Demand (3s)'
      },
      watcherStatus: {
        connected: Boolean(merchant.gmailUser && merchant.gmailAppPass),
        mode: 'serverless-on-demand',
        email: merchant.gmailUser || ''
      },
      recentOrders: orders.slice(0, 10)
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/merchant/create-paywall-link', requireAdmin, async (req, res) => {
  try {
    const merchantId = req.headers['x-merchant-id'] || 'merch_default';
    const merchant = merchantId === 'merch_default'
      ? await getOrCreateDefaultMerchant()
      : await MerchantModel.findOne({ id: merchantId });
    if (!merchant) return res.status(404).json({ error: 'Merchant not found' });

    const order = await allocateAmountAndCreateOrder({
      merchant,
      amount: req.body.amount,
      customerName: req.body.customerName,
      customerEmail: req.body.customerEmail,
      note: req.body.note
    });

    res.json({ success: true, order, paywallUrl: `/pay/${order.orderId}` });
  } catch (err) {
    res.status(err.statusCode || 500).json({ error: err.message });
  }
});

app.post('/api/merchant/regenerate-api-key', requireAdmin, async (req, res) => {
  try {
    await ensureMongo();
    const merchantId = req.headers['x-merchant-id'] || 'merch_default';
    const newKey = `aura_live_${crypto.randomBytes(16).toString('hex')}`;
    const merchant = await MerchantModel.findOneAndUpdate(
      { id: merchantId },
      { apiKey: newKey },
      { new: true }
    );
    if (!merchant) return res.status(404).json({ error: 'Merchant not found' });
    res.json({ success: true, apiKey: merchant.apiKey });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ------------------------------------------------------------------
// 3. Public Checkout & On-Demand Verification API
// ------------------------------------------------------------------
app.post('/api/v1/checkout/create', async (req, res) => {
  try {
    await ensureMongo();
    const apiKey = req.headers['x-api-key'] || (req.headers.authorization && req.headers.authorization.replace('Bearer ', ''));
    let merchant;
    if (apiKey) {
      merchant = await MerchantModel.findOne({ apiKey });
      if (!merchant) return res.status(403).json({ error: 'Invalid API Key' });
    } else {
      merchant = await getOrCreateDefaultMerchant();
    }

    const order = await allocateAmountAndCreateOrder({
      merchant,
      amount: req.body.amount,
      customerName: req.body.customerName,
      customerEmail: req.body.customerEmail,
      note: req.body.note
    });

    const host = req.headers['x-forwarded-host'] || req.get('host');
    const proto = req.headers['x-forwarded-proto'] || req.protocol || 'https';

    res.status(201).json({
      success: true,
      orderId: order.orderId,
      amount: order.amount,
      currency: 'INR',
      status: order.status,
      paywallUrl: `/pay/${order.orderId}`,
      checkoutUrl: `${proto}://${host}/pay/${order.orderId}`,
      dynamicUpiUrl: order.dynamicUpiUrl,
      dynamicQrDataUrl: order.dynamicQrDataUrl
    });
  } catch (err) {
    res.status(err.statusCode || 500).json({ error: err.message });
  }
});

app.get('/api/v1/checkout/:orderId', async (req, res) => {
  try {
    await ensureMongo();
    const { orderId } = req.params;
    const order = await OrderModel.findOne({ orderId });
    if (!order) return res.status(404).json({ error: 'Order not found' });

    const merchant = await MerchantModel.findOne({ id: order.merchantId });

    if (!order.dynamicQrDataUrl && merchant) {
      const { upiUri, qrDataUrl } = await qrHelper.generateDynamicQrDataUrl({
        upiId: merchant.upiId,
        payeeName: merchant.businessName,
        amount: order.amount,
        note: order.note,
        orderId: order.orderId
      });
      order.dynamicUpiUrl = upiUri;
      order.dynamicQrDataUrl = qrDataUrl;
      await order.save();
    }

    res.json({
      success: true,
      order: {
        orderId: order.orderId,
        amount: order.amount,
        customerName: order.customerName,
        note: order.note,
        status: order.status,
        dynamicUpiUrl: order.dynamicUpiUrl,
        dynamicQrDataUrl: order.dynamicQrDataUrl,
        verifiedAt: order.verifiedAt,
        paymentDetails: order.paymentDetails
      },
      merchant: {
        businessName: merchant ? merchant.businessName : 'Merchant Payee',
        upiId: merchant ? merchant.upiId : '',
        qrImagePath: merchant ? merchant.qrImagePath : '/uploads/default-qr.jpeg'
      }
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/v1/checkout/status/:orderId', async (req, res) => {
  try {
    await ensureMongo();
    const { orderId } = req.params;
    let order = await OrderModel.findOne({ orderId });
    if (!order) return res.status(404).json({ error: 'Order not found' });

    if (order.status === 'PAID') {
      return res.json({ success: true, verified: true, order });
    }

    const merchant = await MerchantModel.findOne({ id: order.merchantId });
    let lastError = null;
    if (merchant) {
      try {
        await syncPendingOrdersForMerchant(merchant, { limit: 15, targetOrderId: orderId });
      } catch (imapErr) {
        lastError = imapErr.message;
        console.error('[Vercel IMAP Check]', imapErr.message);
      }
    }

    order = await OrderModel.findOne({ orderId });
    return res.json({
      success: true,
      verified: order.status === 'PAID',
      order,
      ...(lastError ? { imapError: lastError } : {})
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/v1/checkout/verify-utr', async (req, res) => {
  try {
    await ensureMongo();
    const { orderId, utr } = req.body;
    if (!orderId || !utr) {
      return res.status(400).json({ error: 'Order ID and UTR required' });
    }

    let order = await OrderModel.findOne({ orderId });
    if (!order) return res.status(404).json({ error: 'Order not found' });

    if (order.status === 'PAID') {
      return res.json({ success: true, verified: true, order });
    }

    const merchant = await MerchantModel.findOne({ id: order.merchantId });
    if (!merchant) return res.status(404).json({ error: 'Merchant not found' });

    await syncPendingOrdersForMerchant(merchant, {
      force: true,
      limit: 25,
      targetUtr: utr,
      targetOrderId: orderId
    });

    order = await OrderModel.findOne({ orderId });
    if (order.status === 'PAID') {
      return res.json({ success: true, verified: true, order });
    }

    return res.json({
      success: false,
      verified: false,
      message: 'UTR not yet detected in inbox. Please allow a few seconds for the bank email alert.'
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/v1/checkout/delivery/:orderId', async (req, res) => {
  try {
    await ensureMongo();
    const { orderId } = req.params;
    const order = await OrderModel.findOne({ orderId });
    if (!order) return res.status(404).json({ error: 'Order not found' });
    if (order.status !== 'PAID') {
      return res.status(403).json({
        error: 'Access Denied',
        message: 'Payment has not been completed or verified yet.'
      });
    }

    const deliveryUrl = process.env.DELIVERY_URL || 'https://drive.google.com/file/d/17kwNVuo_KY9XiRi5ohNXdo93CeQr0d3I/view?usp=sharing';
    const downloadUrl = process.env.DELIVERY_DOWNLOAD_URL || 'https://drive.google.com/uc?export=download&id=17kwNVuo_KY9XiRi5ohNXdo93CeQr0d3I';

    if (req.xhr || req.headers.accept?.includes('application/json') || req.query.format === 'json') {
      return res.json({ success: true, verified: true, deliveryUrl, downloadUrl });
    }
    return res.redirect(req.query.download === '1' ? downloadUrl : deliveryUrl);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Graceful SSE fallback (Vercel serverless closes streams; client falls back to polling)
app.get(['/api/v1/checkout/events/:orderId', '/api/merchant/events'], (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.write('event: mode\ndata: {"mode":"polling"}\n\n');
  res.end();
});

app.post('/api/v1/simulate-payment', requireAdmin, async (req, res) => {
  try {
    await ensureMongo();
    const { merchantId = 'merch_default', amount = 1, payerName = 'Concurrent Tester', utr } = req.body;
    const targetAmt = parseFloat(amount);
    const order = await OrderModel.findOne({
      merchantId,
      status: 'PENDING',
      amount: { $gte: targetAmt - 0.005, $lte: targetAmt + 0.005 }
    }).sort({ createdAt: 1 });

    if (!order) {
      return res.status(404).json({ error: `No pending order found for ₹${targetAmt.toFixed(2)}` });
    }

    const simUtr = utr || Math.floor(100000000000 + Math.random() * 900000000000).toString();
    order.status = 'PAID';
    order.verifiedAt = new Date();
    order.paymentDetails = {
      amount: targetAmt,
      sender: payerName,
      utr: simUtr,
      txnId: `FMPIB${Math.floor(1000000000 + Math.random() * 9000000000)}`,
      rawText: `Simulated payment of ₹${targetAmt} from ${payerName}. UTR: ${simUtr}`,
      timestamp: new Date()
    };
    await order.save();

    res.json({ success: true, verified: true, order });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = app;
