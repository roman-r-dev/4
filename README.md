# Веб-приложение автотехцентра с онлайн-записью и CRM

Лёгкий Fullstack-проект на **Node.js (Express) + SQLite + Vanilla JS** с адаптивным дизайном, онлайн-калькулятором, подбором ТО по пробегу и закрытой админ-панелью.

## Быстрый запуск через Docker (Рекомендуется)

1. Создайте файл `.env` в корне проекта:
   ```env
   PORT=3000
   ADMIN_PASS=1234
   ```
2. Запустите контейнер:
   ```bash
   docker-compose up -d --build
   ```
3. Сайт откроется по адресу `http://localhost:3000`, админ-панель — `http://localhost:3000/admin`.

## Локальный запуск без Docker

```bash
npm install
node index.js
```
