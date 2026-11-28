const express = require('express');
const cors = require('cors');
const fs = require('fs');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;
const DB_FILE = path.join(__dirname, 'db.json');
const WEB_DIR = path.join(__dirname, 'web');

app.use(cors());
app.use(express.json());

const JUICES = ['orange', 'coktel', 'peach', 'grape'];

function defaultState() {
  return {
    seq: { orange: 0, coktel: 0, peach: 0, grape: 0 },
    palletsByJuice: { orange: 0, coktel: 0, peach: 0, grape: 0 },
    cartonsByJuice: { orange: 0, coktel: 0, peach: 0, grape: 0 },
    outPalletsByJuice: { orange: 0, coktel: 0, peach: 0, grape: 0 },
    outCartonsByJuice: { orange: 0, coktel: 0, peach: 0, grape: 0 },
    items: [],
    printedList: [],
    scannedCodes: [],
    workers: []
  };
}

function loadDb() {
  if (!fs.existsSync(DB_FILE)) {
    const init = defaultState();
    fs.writeFileSync(DB_FILE, JSON.stringify(init, null, 2), 'utf8');
    return init;
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
    return { ...defaultState(), ...parsed };
  } catch (_) {
    return defaultState();
  }
}

function saveDb(db) {
  fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2), 'utf8');
}

function inferJuice(code) {
  const lower = String(code || '').toLowerCase();
  for (const j of JUICES) {
    if (lower.startsWith(j)) return j;
  }
  return 'orange';
}

function applyScanToDb(db, { code, movement, unit, workerName }) {
  const cleanCode = String(code || '').trim();
  const lower = cleanCode.toLowerCase();
  if (!cleanCode) {
    return { errorStatus: 400, message: 'الباركود فارغ' };
  }

  const already =
    (db.scannedCodes || []).includes(lower) ||
    (db.items || []).some((it) => String(it.code || '').toLowerCase() === lower && it.scanned);

  if (already) {
    return { errorStatus: 409, message: 'هذا الباركود ممسوح مسبقاً ولا يمكن تكرار مسحه' };
  }

  const move = ['inbound', 'outbound', 'gift'].includes(movement) ? movement : 'inbound';
  const nowIso = new Date().toISOString();
  const idx = (db.items || []).findIndex((it) => String(it.code || '').toLowerCase() === lower);

  let juice = 'orange';
  let resolvedUnit = unit === 'PLT' ? 'PLT' : 'CTN';
  let cartons = 1;
  let palletsFromUnit = 0;

  if (idx !== -1) {
    const old = db.items[idx];
    juice = JUICES.includes(old.juice) ? old.juice : inferJuice(cleanCode);
    resolvedUnit = move === 'gift' && (unit === 'PLT' || unit === 'CTN') ? unit : (old.unit || 'CTN');
    cartons =
      move === 'gift' && (unit === 'PLT' || unit === 'CTN')
        ? (unit === 'PLT' ? 221 : 1)
        : Number(old.cartons || 1);
    palletsFromUnit = resolvedUnit === 'PLT' ? Math.max(1, Math.floor(cartons / 221)) : 0;

    db.items[idx] = {
      ...old,
      juice,
      unit: resolvedUnit,
      movement: move,
      cartons,
      bottles: cartons * 24,
      scanned: true,
      byName: workerName || 'عامل',
      timestamp: nowIso
    };
  } else {
    juice = inferJuice(cleanCode);
    resolvedUnit = move === 'gift' && (unit === 'PLT' || unit === 'CTN') ? unit : 'CTN';
    cartons = resolvedUnit === 'PLT' ? 221 : 1;
    palletsFromUnit = resolvedUnit === 'PLT' ? 1 : 0;

    db.items.unshift({
      code: cleanCode,
      juice,
      unit: resolvedUnit,
      movement: move,
      cartons,
      bottles: cartons * 24,
      scanned: true,
      printed: false,
      byName: workerName || 'عامل',
      timestamp: nowIso
    });
  }

  db.scannedCodes = db.scannedCodes || [];
  db.scannedCodes.push(lower);

  db.cartonsByJuice[juice] = Number(db.cartonsByJuice[juice] || 0);
  db.palletsByJuice[juice] = Number(db.palletsByJuice[juice] || 0);
  db.outCartonsByJuice[juice] = Number(db.outCartonsByJuice[juice] || 0);
  db.outPalletsByJuice[juice] = Number(db.outPalletsByJuice[juice] || 0);

  const isOut = move === 'outbound' || move === 'gift';
  if (isOut) {
    db.cartonsByJuice[juice] = Math.max(0, db.cartonsByJuice[juice] - cartons);
    if (palletsFromUnit > 0) {
      db.palletsByJuice[juice] = Math.max(0, db.palletsByJuice[juice] - palletsFromUnit);
      db.outPalletsByJuice[juice] += palletsFromUnit;
    }
    db.outCartonsByJuice[juice] += cartons;
  } else {
    db.cartonsByJuice[juice] += cartons;
    if (palletsFromUnit > 0) {
      db.palletsByJuice[juice] += palletsFromUnit;
    }
  }

  return { ok: true, item: idx !== -1 ? db.items[idx] : db.items[0] };
}

app.get('/health', (req, res) => {
  res.json({ status: 'ok' });
});

app.get('/api/state', (req, res) => {
  res.json(loadDb());
});

app.put('/api/state', (req, res) => {
  const current = loadDb();
  const next = { ...current, ...req.body };
  saveDb(next);
  res.json(next);
});

app.post('/api/worker/login', (req, res) => {
  const u = String(req.body?.username || '').trim().toLowerCase();
  const p = String(req.body?.password || '').trim();
  const db = loadDb();
  const worker = (db.workers || []).find(
    (w) => String(w.username || '').toLowerCase() === u && String(w.password || '') === p && w.active
  );
  if (!worker) {
    return res.status(401).json({ error: 'بيانات الدخول غير صحيحة أو الحساب ملغى' });
  }
  const token = Buffer.from(`${worker.id}:${worker.version}`).toString('base64');
  return res.json({
    id: worker.id,
    name: worker.name,
    username: worker.username,
    version: worker.version,
    token
  });
});

app.get('/api/worker/session', (req, res) => {
  const auth = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
  if (!auth) return res.status(401).json({ active: false });
  try {
    const decoded = Buffer.from(auth, 'base64').toString('utf8');
    const [id, verStr] = decoded.split(':');
    const ver = Number(verStr);
    const db = loadDb();
    const worker = (db.workers || []).find((w) => w.id === id);
    if (!worker || !worker.active || Number(worker.version) !== ver) {
      return res.status(401).json({ active: false });
    }
    return res.json({ active: true, name: worker.name, username: worker.username });
  } catch (_) {
    return res.status(401).json({ active: false });
  }
});

app.post('/api/worker/scan', (req, res) => {
  const auth = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
  if (!auth) return res.status(401).json({ error: 'غير مصرح' });

  let worker;
  try {
    const decoded = Buffer.from(auth, 'base64').toString('utf8');
    const [id, verStr] = decoded.split(':');
    const ver = Number(verStr);
    const dbCheck = loadDb();
    worker = (dbCheck.workers || []).find((w) => w.id === id);
    if (!worker || !worker.active || Number(worker.version) !== ver) {
      return res.status(401).json({ error: 'تم إلغاء الحساب أو تغيير كلمة المرور' });
    }
  } catch (_) {
    return res.status(401).json({ error: 'جلسة غير صالحة' });
  }

  const db = loadDb();
  const result = applyScanToDb(db, {
    code: req.body?.code,
    movement: req.body?.movement,
    unit: req.body?.unit,
    workerName: worker.name
  });

  if (result.errorStatus) {
    return res.status(result.errorStatus).json({ error: result.message });
  }

  saveDb(db);
  return res.json({ ok: true, item: result.item, state: db });
});

if (fs.existsSync(WEB_DIR)) {
  app.use(express.static(WEB_DIR));
  app.get('*', (req, res) => {
    res.sendFile(path.join(WEB_DIR, 'index.html'));
  });
}

app.listen(PORT, '0.0.0.0', () => {
  console.log(`Server running on port ${PORT}`);
});