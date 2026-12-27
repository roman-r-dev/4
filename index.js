process.env.TZ = 'Europe/Moscow';
require('dotenv').config();
const express = require('express');
const sqlite3 = require('sqlite3').verbose();
const path = require('path');
const fs = require('fs');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const cookieParser = require('cookie-parser');

const app = express();
const PORT = process.env.PORT || 3000;
const ADMIN_PASS = process.env.ADMIN_PASS || '1234';

app.set('trust proxy', 1);
app.use(helmet({ contentSecurityPolicy: false }));
app.use(cookieParser());
app.use(express.urlencoded({ extended: true }));
app.use(express.json({ limit: '20kb' }));
app.use(express.static(path.join(__dirname, 'public')));

const apiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 25,
  message: { success: false, error: 'Слишком много запросов. Попробуйте через 15 минут.' }
});

const loginLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 5,
  handler: (req, res) => res.redirect('/admin?err=limit')
});

function esc(str) {
  return String(str || '').replace(/[&<>"']/g, m => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[m]));
}

// Эталонный прайс на сервере (защита от подмены цены в браузере)
const WORKS_CATALOG = {
  'Замена масла и фильтров': 1800,
  'Компьютерная диагностика': 1500,
  'Замена тормозных колодок': 2200,
  '3D Развал-схождение': 2500,
  'Замена масла в АКПП': 4500
};
const ENGINE_MULTS = { '1': 1, '1.15': 1.15, '1.3': 1.3 };

const dataDir = process.env.AMVERA ? '/data' : './data';
if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });
const dbPath = path.join(dataDir, 'database.sqlite');
const db = new sqlite3.Database(dbPath);

db.serialize(() => {
  db.run('PRAGMA journal_mode = WAL;');
  db.run('PRAGMA synchronous = NORMAL;');

  db.run(`CREATE TABLE IF NOT EXISTS auto_orders (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    pin_code TEXT,
    client_name TEXT, client_phone TEXT, car_info TEXT,
    visit_date TEXT, visit_time TEXT, works TEXT, total_cost INTEGER,
    consent TEXT DEFAULT 'Да', stage TEXT DEFAULT 'Записан',
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  )`);
  db.run('CREATE INDEX IF NOT EXISTS idx_orders_date ON auto_orders(visit_date);');

  db.run(`CREATE TABLE IF NOT EXISTS callbacks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT, phone TEXT, consent TEXT DEFAULT 'Да', created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  )`);

  db.run(`CREATE TABLE IF NOT EXISTS reviews (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    author TEXT, car TEXT, rating INTEGER, comment TEXT,
    approved INTEGER DEFAULT 0,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  )`);

  db.run(`CREATE TABLE IF NOT EXISTS site_settings (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    promo_banner TEXT, promo_code TEXT, discount_pct INTEGER, address TEXT, phone TEXT
  )`);

  db.run(`INSERT OR IGNORE INTO site_settings (id, promo_banner, promo_code, discount_pct, address, phone)
    VALUES (1, 'Скидка 15% на первый визит по промокоду AVTO15', 'AVTO15', 15, 'г. Москва, ул. Автомоторная, д. 14, стр. 2', '+7 (495) 000-00-00')`);
});
function checkAdmin(req, res, next) {
  if (req.cookies.admin_auth === ADMIN_PASS) return next();
  res.status(401).json({ success: false, error: 'Требуется авторизация' });
}

app.get('/api/settings', (req, res) => {
  db.get('SELECT * FROM site_settings WHERE id = 1', [], (err, row) => res.json(row || {}));
});

app.post('/api/settings', checkAdmin, (req, res) => {
  const { promo_banner, promo_code, discount_pct, address, phone } = req.body;
  db.run(
    'UPDATE site_settings SET promo_banner = ?, promo_code = ?, discount_pct = ?, address = ?, phone = ? WHERE id = 1',
    [promo_banner, String(promo_code || '').toUpperCase().trim(), parseInt(discount_pct) || 0, address, phone],
    () => res.json({ success: true })
  );
});

app.get('/api/busy-slots', (req, res) => {
  const date = String(req.query.date || '').trim();
  if (!date) return res.json([]);
  db.all('SELECT visit_time FROM auto_orders WHERE visit_date = ?', [date], (err, rows) => {
    res.json((rows || []).map(r => r.visit_time));
  });
});

app.post('/api/appointments', apiLimiter, (req, res) => {
  const { client_name, client_phone, car_info, visit_date, visit_time, selected_works, engine_mult, promo_code, consent } = req.body;

  if (!client_name || !client_phone || !car_info || !visit_date || !visit_time) {
    return res.status(400).json({ success: false, error: 'Пожалуйста, заполните все обязательные поля.' });
  }
  if (!consent) {
    return res.status(400).json({ success: false, error: 'Необходимо согласие на обработку персональных данных.' });
  }

  db.get('SELECT id FROM auto_orders WHERE visit_date = ? AND visit_time = ?', [visit_date, visit_time], (err, existing) => {
    if (existing) {
      return res.status(409).json({ success: false, error: 'Это время только что забронировали. Выберите другой слот.' });
    }

    db.get('SELECT promo_code, discount_pct FROM site_settings WHERE id = 1', [], (e2, cfg) => {
      const worksArr = Array.isArray(selected_works) ? selected_works.filter(w => WORKS_CATALOG[w]) : [];
      const baseSum = worksArr.reduce((acc, w) => acc + WORKS_CATALOG[w], 0);
      const mult = ENGINE_MULTS[String(engine_mult)] || 1;
      const validPromo = cfg && String(promo_code || '').trim().toUpperCase() === cfg.promo_code;
      const discount = validPromo ? (cfg.discount_pct / 100) : 0;
      const finalCost = Math.round(baseSum * mult * (1 - discount));
      const worksStr = worksArr.length ? worksArr.join(', ') : 'Первичный осмотр';
      const pin = String(Math.floor(1000 + Math.random() * 9000));

      db.run(
        'INSERT INTO auto_orders (pin_code, client_name, client_phone, car_info, visit_date, visit_time, works, total_cost, consent) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [pin, client_name.trim(), client_phone.trim(), car_info.trim(), visit_date, visit_time, worksStr, finalCost, 'Да'],
        function (err3) {
          if (err3) return res.status(500).json({ success: false, error: 'Ошибка сохранения в базу данных.' });
          res.json({ success: true, orderId: this.lastID, pin, finalCost });
        }
      );
    });
  });
});

app.post('/api/callback', apiLimiter, (req, res) => {
  const { name, phone, consent } = req.body;
  if (!name || !phone || !consent) {
    return res.status(400).json({ success: false, error: 'Заполните имя, телефон и подтвердите согласие.' });
  }
  db.run('INSERT INTO callbacks (name, phone, consent) VALUES (?, ?, ?)', [name.trim(), phone.trim(), 'Да'], (err) => {
    if (err) return res.status(500).json({ success: false, error: 'Ошибка сервера.' });
    res.json({ success: true });
  });
});

app.get('/api/status/:id', (req, res) => {
  const pin = String(req.query.pin || '').trim();
  if (!pin) return res.status(400).json({ found: false, error: 'Введите PIN-код заказа' });
  db.get('SELECT id, car_info, visit_date, visit_time, works, stage FROM auto_orders WHERE id = ? AND pin_code = ?', [req.params.id, pin], (err, row) => {
    if (err || !row) return res.status(404).json({ found: false, error: 'Заказ не найден или неверный PIN-код' });
    res.json({ found: true, order: row });
  });
});

app.get('/api/reviews', (req, res) => {
  db.all('SELECT id, author, car, rating, comment FROM reviews WHERE approved = 1 ORDER BY id DESC LIMIT 50', [], (err, rows) => res.json(rows || []));
});

app.post('/api/reviews', apiLimiter, (req, res) => {
  const { author, car, rating, comment } = req.body;
  if (!author || !car || !comment) return res.status(400).json({ success: false, error: 'Заполните все поля отзыва.' });
  const safeRating = Math.min(5, Math.max(1, parseInt(rating) || 5));
  db.run('INSERT INTO reviews (author, car, rating, comment, approved) VALUES (?, ?, ?, ?, 0)', [author.trim(), car.trim(), safeRating, comment.trim()], (err) => {
    if (err) return res.status(500).json({ success: false, error: 'Ошибка сохранения отзыва.' });
    res.json({ success: true });
  });
});
app.post('/api/appointments/:id/stage', checkAdmin, (req, res) => {
  db.run('UPDATE auto_orders SET stage = ? WHERE id = ?', [req.body.stage, req.params.id], () => res.json({ success: true }));
});

app.delete('/api/appointments/:id', checkAdmin, (req, res) => {
  db.run('DELETE FROM auto_orders WHERE id = ?', [req.params.id], () => res.json({ success: true }));
});

app.post('/api/reviews/:id/approve', checkAdmin, (req, res) => {
  db.run('UPDATE reviews SET approved = 1 WHERE id = ?', [req.params.id], () => res.json({ success: true }));
});

app.delete('/api/reviews/:id', checkAdmin, (req, res) => {
  db.run('DELETE FROM reviews WHERE id = ?', [req.params.id], () => res.json({ success: true }));
});

app.get('/admin/backup', checkAdmin, (req, res) => {
  res.download(dbPath, `backup_${new Date().toISOString().slice(0, 10)}.sqlite`);
});

app.post('/admin/login', loginLimiter, (req, res) => {
  if (req.body.pass === ADMIN_PASS) {
    res.cookie('admin_auth', ADMIN_PASS, { httpOnly: true, sameSite: 'strict', maxAge: 12 * 3600 * 1000 });
    return res.redirect('/admin');
  }
  res.redirect('/admin?err=1');
});

app.get('/admin/logout', (req, res) => {
  res.clearCookie('admin_auth');
  res.redirect('/admin');
});

app.get('/admin', (req, res) => {
  if (req.cookies.admin_auth !== ADMIN_PASS) {
    const errText = req.query.err === 'limit' ? 'Слишком много попыток. Попробуйте через час.' : (req.query.err ? 'Неверный пароль' : '');
    return res.send(`<!DOCTYPE html><html lang="ru"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0">
      <title>Вход в панель управления</title>
      <style>
        body { font-family: -apple-system, sans-serif; background: #f1f5f9; display: flex; align-items: center; justify-content: center; height: 100vh; margin: 0; }
        .login-box { background: #fff; padding: 36px; border-radius: 16px; box-shadow: 0 10px 25px rgba(0,0,0,0.06); width: 100%; max-width: 360px; text-align: center; }
        input { width: 100%; padding: 12px; border: 1px solid #cbd5e1; border-radius: 8px; font-size: 1rem; margin: 14px 0; box-sizing: border-box; text-align: center; }
        button { width: 100%; padding: 12px; background: #ea580c; color: #fff; border: none; border-radius: 8px; font-size: 1rem; font-weight: 700; cursor: pointer; }
      </style></head><body>
      <div class="login-box">
        <h2>Панель управления</h2>
        <p style="color:#64748b;font-size:0.9rem;">Введите пароль администратора</p>
        <form method="POST" action="/admin/login">
          <input type="password" name="pass" placeholder="Пароль" required autofocus>
          <button type="submit">Войти</button>
        </form>
        ${errText ? `<p style="color:#ef4444;font-size:0.85rem;margin-top:10px;">${errText}</p>` : ''}
      </div></body></html>`);
  }

  db.get('SELECT * FROM site_settings WHERE id = 1', [], (e0, cfg) => {
    db.all('SELECT * FROM auto_orders ORDER BY id DESC', [], (e1, orders) => {
      db.all('SELECT * FROM callbacks ORDER BY id DESC', [], (e2, cbs) => {
        db.all('SELECT * FROM reviews ORDER BY approved ASC, id DESC', [], (e3, revs) => {
          const orderRows = orders.map(r => `<tr>
            <td><b>#${r.id}</b><br><small style="color:#64748b;">PIN: ${esc(r.pin_code)}</small></td>
            <td>${esc(r.client_name)} <small style="color:#16a34a;">[✓ 152-ФЗ]</small><br><a href="tel:${esc(r.client_phone)}"><b>${esc(r.client_phone)}</b></a><br><small>${esc(r.car_info)}</small></td>
            <td>${esc(r.visit_date)} в <b>${esc(r.visit_time)}</b></td><td>${esc(r.works)}</td><td><b>${r.total_cost} ₽</b></td>
            <td><select onchange="changeStage(${r.id}, this.value)">
              <option ${r.stage === 'Записан' ? 'selected' : ''}>Записан</option>
              <option ${r.stage === 'На подъёмнике' ? 'selected' : ''}>На подъёмнике</option>
              <option ${r.stage === 'Ожидает запчасти' ? 'selected' : ''}>Ожидает запчасти</option>
              <option ${r.stage === 'Готово к выдаче' ? 'selected' : ''}>Готово к выдаче</option>
            </select></td>
            <td><button class="del" onclick="delOrder(${r.id})">✕</button></td>
          </tr>`).join('');

          const cbRows = cbs.map(c => `<tr><td>#${c.id}</td><td>${esc(c.name)} <small style="color:#16a34a;">[✓ 152-ФЗ]</small></td><td><a href="tel:${esc(c.phone)}"><b>${esc(c.phone)}</b></a></td><td>${esc(c.created_at)}</td></tr>`).join('');

          const revRows = revs.map(rv => `<tr>
            <td>${esc(rv.author)} (${esc(rv.car)}) — ${'★'.repeat(rv.rating)}</td>
            <td>${esc(rv.comment)}</td>
            <td>${rv.approved ? '<span style="color:#16a34a;font-weight:700;">Опубликован</span>' : `<button class="save" style="margin:0;padding:6px 12px;" onclick="approveRev(${rv.id})">Одобрить</button>`}</td>
            <td><button class="del" onclick="delRev(${rv.id})">✕</button></td>
          </tr>`).join('');
          res.send(`<!DOCTYPE html><html lang="ru"><head><meta charset="UTF-8"><title>CRM Автотехцентра</title>
            <style>
              body { font-family: -apple-system, sans-serif; padding: 24px; background: #f1f5f9; max-width: 1140px; margin: 0 auto; }
              .top { display: flex; justify-content: space-between; align-items: center; margin-bottom: 20px; flex-wrap: wrap; gap: 10px; }
              .card { background: #fff; padding: 20px; border-radius: 12px; margin-bottom: 24px; box-shadow: 0 2px 8px rgba(0,0,0,0.04); }
              .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); gap: 12px; }
              label { display: block; font-size: 0.8rem; font-weight: 700; color: #475569; margin-bottom: 4px; }
              input { width: 100%; padding: 9px; border: 1px solid #cbd5e1; border-radius: 6px; box-sizing: border-box; }
              table { width: 100%; border-collapse: collapse; background: #fff; border-radius: 8px; overflow: hidden; margin-bottom: 24px; }
              th, td { padding: 12px; border-bottom: 1px solid #e2e8f0; text-align: left; font-size: 0.9rem; }
              th { background: #0f172a; color: #fff; }
              button.save { background: #16a34a; color: #fff; border: none; padding: 10px 20px; border-radius: 8px; font-weight: 700; cursor: pointer; margin-top: 14px; }
              button.del { background: #ef4444; color: #fff; border: none; padding: 5px 9px; border-radius: 4px; cursor: pointer; }
              a.btn-top { background: #0f172a; color: #fff; padding: 8px 14px; border-radius: 6px; text-decoration: none; font-size: 0.9rem; font-weight: 600; }
              a.logout { background: #64748b; }
            </style></head><body>
            <div class="top">
              <h1>Управление сайтом и заявками</h1>
              <div style="display:flex;gap:8px;"><a href="/admin/backup" class="btn-top">⬇ Скачать бэкап БД</a><a href="/admin/logout" class="btn-top logout">Выйти</a></div>
            </div>
            <div class="card">
              <h2 style="margin-top:0;">⚙️ Настройки контента сайта</h2>
              <div class="grid">
                <div><label>Текст акции в шапке</label><input id="sBanner" value="${esc(cfg.promo_banner)}"></div>
                <div><label>Промокод</label><input id="sCode" value="${esc(cfg.promo_code)}"></div>
                <div><label>Скидка (%)</label><input type="number" id="sDisc" value="${esc(cfg.discount_pct)}"></div>
                <div><label>Телефон</label><input id="sPhone" value="${esc(cfg.phone)}"></div>
                <div><label>Адрес техцентра</label><input id="sAddr" value="${esc(cfg.address)}"></div>
              </div>
              <button class="save" onclick="saveSettings()">Сохранить изменения на сайте</button>
              <span id="saveMsg" style="color:#16a34a;font-weight:700;margin-left:12px;"></span>
            </div>
            <h2>Заявки на ремонт (${orders.length})</h2>
            <table><tr><th>№ / PIN</th><th>Клиент / Телефон / Авто</th><th>Время</th><th>Работы</th><th>Сумма</th><th>Этап</th><th></th></tr>${orderRows || '<tr><td colspan="7">Пусто</td></tr>'}</table>
            <h2>Обратные звонки (${cbs.length})</h2>
            <table><tr><th>№</th><th>Имя</th><th>Телефон</th><th>Дата</th></tr>${cbRows || '<tr><td colspan="4">Пусто</td></tr>'}</table>
            <h2>Модерация отзывов (${revs.length})</h2>
            <table><tr><th>Автор / Авто</th><th>Текст</th><th>Статус</th><th></th></tr>${revRows || '<tr><td colspan="4">Отзывов пока нет</td></tr>'}</table>
            <script>
              async function saveSettings() {
                const res = await fetch('/api/settings', { method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({
                  promo_banner: document.getElementById('sBanner').value,
                  promo_code: document.getElementById('sCode').value,
                  discount_pct: document.getElementById('sDisc').value,
                  phone: document.getElementById('sPhone').value,
                  address: document.getElementById('sAddr').value
                })});
                if (res.ok) document.getElementById('saveMsg').textContent = '✓ Сохранено! Обновите главную страницу.';
              }
              async function changeStage(id, stage) { await fetch('/api/appointments/' + id + '/stage', { method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({stage}) }); }
              async function delOrder(id) { if(confirm('Удалить запись?')) { await fetch('/api/appointments/' + id, { method: 'DELETE' }); location.reload(); } }
              async function approveRev(id) { await fetch('/api/reviews/' + id + '/approve', { method: 'POST' }); location.reload(); }
              async function delRev(id) { await fetch('/api/reviews/' + id, { method: 'DELETE' }); location.reload(); }
            </script></body></html>`);
        });
      });
    });
  });
});

const server = app.listen(PORT, () => console.log(`Сервер запущен: http://localhost:${PORT}`));

process.on('SIGTERM', () => {
  server.close(() => db.close(() => process.exit(0)));
});
