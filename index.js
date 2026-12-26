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

const strictLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 25,
  message: { success: false, error: 'Слишком много запросов. Попробуйте через 15 минут.' }
});

function esc(str) {
  return String(str || '').replace(/[&<>"']/g, m => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[m]));
}

const dataDir = process.env.AMVERA ? '/data' : './data';
if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });
const db = new sqlite3.Database(path.join(dataDir, 'database.sqlite'));

db.serialize(() => {
  db.run('PRAGMA journal_mode = WAL;');
  db.run('PRAGMA synchronous = NORMAL;');

  db.run(`CREATE TABLE IF NOT EXISTS auto_orders (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    client_name TEXT, car_info TEXT, visit_date TEXT, visit_time TEXT,
    works TEXT, total_cost INTEGER, consent TEXT DEFAULT 'Да', stage TEXT DEFAULT 'Записан',
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  )`);

  db.run(`CREATE TABLE IF NOT EXISTS callbacks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT, phone TEXT, consent TEXT DEFAULT 'Да', created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  )`);

  db.run(`CREATE TABLE IF NOT EXISTS reviews (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    author TEXT, car TEXT, rating INTEGER, comment TEXT,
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

app.post('/api/appointments', strictLimiter, (req, res) => {
  const { client_name, car_info, visit_date, visit_time, works, total_cost, consent } = req.body;
  db.run(
    'INSERT INTO auto_orders (client_name, car_info, visit_date, visit_time, works, total_cost, consent) VALUES (?, ?, ?, ?, ?, ?, ?)',
    [client_name, car_info, visit_date, visit_time, works, total_cost, consent ? 'Да' : 'Нет'],
    function (err) {
      if (err) return res.status(500).json({ success: false });
      res.json({ success: true, orderId: this.lastID });
    }
  );
});

app.post('/api/callback', strictLimiter, (req, res) => {
  const { name, phone, consent } = req.body;
  db.run('INSERT INTO callbacks (name, phone, consent) VALUES (?, ?, ?)', [name, phone, consent ? 'Да' : 'Нет'], () => res.json({ success: true }));
});

app.get('/api/status/:id', (req, res) => {
  db.get('SELECT id, car_info, visit_date, visit_time, works, stage FROM auto_orders WHERE id = ?', [req.params.id], (err, row) => {
    if (err || !row) return res.status(404).json({ found: false });
    res.json({ found: true, order: row });
  });
});

app.get('/api/reviews', (req, res) => {
  db.all('SELECT * FROM reviews ORDER BY id DESC LIMIT 50', [], (err, rows) => res.json(rows || []));
});

app.post('/api/reviews', strictLimiter, (req, res) => {
  const { author, car, rating, comment } = req.body;
  db.run('INSERT INTO reviews (author, car, rating, comment) VALUES (?, ?, ?, ?)', [author, car, rating, comment], () => res.json({ success: true }));
});

app.post('/api/appointments/:id/stage', checkAdmin, (req, res) => {
  db.run('UPDATE auto_orders SET stage = ? WHERE id = ?', [req.body.stage, req.params.id], () => res.json({ success: true }));
});

app.delete('/api/appointments/:id', checkAdmin, (req, res) => {
  db.run('DELETE FROM auto_orders WHERE id = ?', [req.params.id], () => res.json({ success: true }));
});
app.post('/admin/login', strictLimiter, (req, res) => {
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
        ${req.query.err ? '<p style="color:#ef4444;font-size:0.85rem;margin-top:10px;">Неверный пароль</p>' : ''}
      </div></body></html>`);
  }

  db.get('SELECT * FROM site_settings WHERE id = 1', [], (e0, cfg) => {
    db.all('SELECT * FROM auto_orders ORDER BY id DESC', [], (e1, orders) => {
      db.all('SELECT * FROM callbacks ORDER BY id DESC', [], (e2, cbs) => {
        const orderRows = orders.map(r => `<tr>
          <td><b>#${r.id}</b></td>
          <td>${esc(r.client_name)} <small style="color:#16a34a;">[✓ 152-ФЗ: ${esc(r.consent || 'Да')}]</small><br><small>${esc(r.car_info)}</small></td>
          <td>${esc(r.visit_date)} в <b>${esc(r.visit_time)}</b></td><td>${esc(r.works)}</td><td><b>${r.total_cost} ₽</b></td>
          <td><select onchange="changeStage(${r.id}, this.value)">
            <option ${r.stage === 'Записан' ? 'selected' : ''}>Записан</option>
            <option ${r.stage === 'На подъёмнике' ? 'selected' : ''}>На подъёмнике</option>
            <option ${r.stage === 'Ожидает запчасти' ? 'selected' : ''}>Ожидает запчасти</option>
            <option ${r.stage === 'Готово к выдаче' ? 'selected' : ''}>Готово к выдаче</option>
          </select></td>
          <td><button class="del" onclick="delOrder(${r.id})">✕</button></td>
        </tr>`).join('');

        const cbRows = cbs.map(c => `<tr><td>#${c.id}</td><td>${esc(c.name)} <small style="color:#16a34a;">[✓ 152-ФЗ: ${esc(c.consent || 'Да')}]</small></td><td><b>${esc(c.phone)}</b></td><td>${esc(c.created_at)}</td></tr>`).join('');
        res.send(`<!DOCTYPE html><html lang="ru"><head><meta charset="UTF-8"><title>CRM Автотехцентра</title>
          <style>
            body { font-family: -apple-system, sans-serif; padding: 24px; background: #f1f5f9; max-width: 1100px; margin: 0 auto; }
            .top { display: flex; justify-content: space-between; align-items: center; margin-bottom: 20px; }
            .card { background: #fff; padding: 20px; border-radius: 12px; margin-bottom: 24px; box-shadow: 0 2px 8px rgba(0,0,0,0.04); }
            .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 12px; }
            label { display: block; font-size: 0.8rem; font-weight: 700; color: #475569; margin-bottom: 4px; }
            input { width: 100%; padding: 9px; border: 1px solid #cbd5e1; border-radius: 6px; box-sizing: border-box; }
            table { width: 100%; border-collapse: collapse; background: #fff; border-radius: 8px; overflow: hidden; }
            th, td { padding: 12px; border-bottom: 1px solid #e2e8f0; text-align: left; font-size: 0.92rem; }
            th { background: #0f172a; color: #fff; }
            button.save { background: #16a34a; color: #fff; border: none; padding: 10px 20px; border-radius: 8px; font-weight: 700; cursor: pointer; margin-top: 14px; }
            button.del { background: #ef4444; color: #fff; border: none; padding: 5px 9px; border-radius: 4px; cursor: pointer; }
            a.logout { background: #64748b; color: #fff; padding: 8px 14px; border-radius: 6px; text-decoration: none; font-size: 0.9rem; }
          </style></head><body>
          <div class="top"><h1>Управление сайтом и заявками</h1><a href="/admin/logout" class="logout">Выйти</a></div>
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
          <table><tr><th>№</th><th>Клиент / Авто</th><th>Время</th><th>Работы</th><th>Сумма</th><th>Этап</th><th></th></tr>${orderRows || '<tr><td colspan="7">Пусто</td></tr>'}</table>
          <h2>Обратные звонки (${cbs.length})</h2>
          <table><tr><th>№</th><th>Имя</th><th>Телефон</th><th>Дата</th></tr>${cbRows || '<tr><td colspan="4">Пусто</td></tr>'}</table>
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
            async function delOrder(id) { await fetch('/api/appointments/' + id, { method: 'DELETE' }); location.reload(); }
          </script></body></html>`);
      });
    });
  });
});

app.listen(PORT, () => console.log(`Сервер запущен: http://localhost:${PORT}`));
