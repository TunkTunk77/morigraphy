// Kho dữ liệu + mọi thao tác về hàng và tiền (SQLite có sẵn trong Node, không cần cài gì thêm)
"use strict";
const { DatabaseSync } = require("node:sqlite");
const crypto = require("node:crypto");

const EXPIRE_MIN = 30;
const MAX_MONEY = 1_000_000_000;

module.exports = function openShop(file) {
  const db = new DatabaseSync(file);
  db.exec(`
    PRAGMA foreign_keys=ON;
    CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS products(id INTEGER PRIMARY KEY AUTOINCREMENT, category TEXT NOT NULL DEFAULT '', name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '', price INTEGER NOT NULL, delivery TEXT NOT NULL DEFAULT 'auto', ask TEXT NOT NULL DEFAULT '',
      active INTEGER NOT NULL DEFAULT 1, sort INTEGER NOT NULL DEFAULT 0, deleted INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS users(id INTEGER PRIMARY KEY, name TEXT NOT NULL DEFAULT '', username TEXT NOT NULL DEFAULT '',
      balance INTEGER NOT NULL DEFAULT 0 CHECK(balance>=0), blocked INTEGER NOT NULL DEFAULT 0, state TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS orders(id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL REFERENCES users(id), product_id INTEGER NOT NULL REFERENCES products(id),
      product_name TEXT NOT NULL, qty INTEGER NOT NULL, total INTEGER NOT NULL, status TEXT NOT NULL, content TEXT NOT NULL DEFAULT '', note TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS stock(id INTEGER PRIMARY KEY AUTOINCREMENT, product_id INTEGER NOT NULL REFERENCES products(id), content TEXT NOT NULL,
      order_id INTEGER REFERENCES orders(id), added_at TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS stock_free ON stock(product_id, order_id);
    CREATE TABLE IF NOT EXISTS payments(code TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), amount INTEGER NOT NULL, product_id INTEGER, qty INTEGER,
      unit INTEGER, status TEXT NOT NULL DEFAULT 'pending', via TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS ledger(id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, delta INTEGER NOT NULL, balance INTEGER NOT NULL, reason TEXT NOT NULL, created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS bank_tx(id TEXT PRIMARY KEY, amount INTEGER NOT NULL, content TEXT NOT NULL, code TEXT NOT NULL DEFAULT '', status TEXT NOT NULL, at TEXT NOT NULL);
  `);
  if (!db.prepare("PRAGMA table_info(products)").all().some(c => c.name === "image")) db.exec("ALTER TABLE products ADD COLUMN image TEXT NOT NULL DEFAULT ''");
  if (!db.prepare("PRAGMA table_info(products)").all().some(c => c.name === "icon")) db.exec("ALTER TABLE products ADD COLUMN icon TEXT NOT NULL DEFAULT ''");
  if (!db.prepare("PRAGMA table_info(products)").all().some(c => c.name === "guide")) db.exec("ALTER TABLE products ADD COLUMN guide TEXT NOT NULL DEFAULT ''");
  if (!db.prepare("PRAGMA table_info(orders)").all().some(c => c.name === "delivered_at")) {
    db.exec("ALTER TABLE orders ADD COLUMN delivered_at TEXT NOT NULL DEFAULT ''");
    db.exec("UPDATE orders SET delivered_at=created_at WHERE status='done' AND product_id IN (SELECT id FROM products WHERE delivery='auto')"); // hàng tự động giao ngay lúc mua
  }
  // contact: suất hàng không có acc sẵn, khách mua xong thì liên hệ chủ shop để nhận
  for (const t of ["stock", "orders"]) if (!db.prepare(`PRAGMA table_info(${t})`).all().some(c => c.name === "contact")) db.exec(`ALTER TABLE ${t} ADD COLUMN contact INTEGER NOT NULL DEFAULT 0`);
  // icon = logo nhỏ trên nút; Telegram cần nó ở dạng custom emoji nên phải nhớ mã emoji của từng ảnh
  db.exec(`CREATE TABLE IF NOT EXISTS icons(hash TEXT PRIMARY KEY, emoji_id TEXT NOT NULL DEFAULT '');
    CREATE TABLE IF NOT EXISTS categories(name TEXT PRIMARY KEY, icon TEXT NOT NULL DEFAULT '', sort INTEGER NOT NULL DEFAULT 0);`);
  const cache = new Map();
  const q = sql => { let s = cache.get(sql); if (!s) cache.set(sql, s = db.prepare(sql)); return s; };
  const get = (sql, ...a) => q(sql).get(...a), all = (sql, ...a) => q(sql).all(...a), run = (sql, ...a) => q(sql).run(...a);
  const now = () => new Date().toISOString();
  const tx = fn => { db.exec("BEGIN IMMEDIATE"); try { const r = fn(); db.exec("COMMIT"); return r; } catch (e) { db.exec("ROLLBACK"); throw e; } };
  const fail = m => { const e = new Error(m); e.user = true; throw e; };

  const setting = (key, def = "") => get("SELECT value FROM settings WHERE key=?", key)?.value ?? def;
  const setSetting = (key, v) => run("INSERT INTO settings VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", key, String(v));

  const PRODUCT = `SELECT p.*, COALESCE((SELECT emoji_id FROM icons i WHERE i.hash=p.icon),'') AS emoji, (SELECT COUNT(*) FROM stock s WHERE s.product_id=p.id AND s.order_id IS NULL) AS stock,
    (SELECT COALESCE(SUM(qty),0) FROM orders o WHERE o.product_id=p.id AND o.status<>'refunded') AS sold FROM products p`;
  const products = () => all(`${PRODUCT} WHERE p.deleted=0 ORDER BY p.category, p.sort, p.id`);
  const product = id => get(`${PRODUCT} WHERE p.id=? AND p.deleted=0`, id);
  const categories = () => all(`SELECT p.category AS name, COUNT(*) AS n, SUM(p.active) AS active, COALESCE(c.icon,'') AS icon, COALESCE(c.sort,0) AS sort, COALESCE(i.emoji_id,'') AS emoji
    FROM products p LEFT JOIN categories c ON c.name=p.category LEFT JOIN icons i ON i.hash=c.icon WHERE p.deleted=0 AND p.category<>'' GROUP BY p.category ORDER BY COALESCE(c.sort,0), p.category`);
  const user = id => get("SELECT * FROM users WHERE id=?", id);

  function touchUser(u) {
    const name = [u.first_name, u.last_name].filter(Boolean).join(" ").slice(0, 100);
    run("INSERT INTO users(id,name,username,created_at) VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name, username=excluded.username", u.id, name, u.username || "", now());
    return user(u.id);
  }
  // Mọi thay đổi số dư đều đi qua đây để có sổ đối chiếu
  function credit(userId, delta, reason) {
    const u = user(userId); if (!u) fail("Không có khách này");
    if (u.balance + delta < 0) fail("Số dư không đủ");
    run("UPDATE users SET balance=balance+? WHERE id=?", delta, userId);
    run("INSERT INTO ledger(user_id,delta,balance,reason,created_at) VALUES(?,?,?,?,?)", userId, delta, u.balance + delta, reason, now());
  }
  function buyInner(userId, productId, qty, unit) {
    const p = product(productId);
    if (!p || !p.active) fail("Sản phẩm này đang ngừng bán");
    if (!Number.isInteger(qty) || qty < 1 || qty > 100) fail("Số lượng không hợp lệ");
    if (p.delivery === "auto" && p.stock < qty) fail(p.stock ? `Kho chỉ còn ${p.stock}` : "Sản phẩm vừa hết hàng");
    const total = (unit ?? p.price) * qty;
    const auto = p.delivery === "auto";
    const id = Number(run("INSERT INTO orders(user_id,product_id,product_name,qty,total,status,created_at) VALUES(?,?,?,?,?,?,?)",
      userId, p.id, p.name, qty, total, auto ? "done" : "processing", now()).lastInsertRowid);
    credit(userId, -total, `Mua đơn #${id}`);
    if (auto) {
      const items = all("SELECT id, content, contact FROM stock WHERE product_id=? AND order_id IS NULL ORDER BY contact, id LIMIT ?", p.id, qty);
      for (const s of items) run("UPDATE stock SET order_id=? WHERE id=?", id, s.id);
      run("UPDATE orders SET content=?, delivered_at=created_at WHERE id=?", items.filter(s => !s.contact).map(s => s.content).join("\n"), id);
      const contact = items.filter(s => s.contact).length;
      if (contact) run("UPDATE orders SET contact=?, status='processing', delivered_at='' WHERE id=?", contact, id);
    }
    return { order: get("SELECT * FROM orders WHERE id=?", id), product: product(p.id) };
  }
  const buy = (userId, productId, qty) => tx(() => buyInner(userId, productId, qty));

  const ALPHA = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  function createPayment(userId, { amount, productId = null, qty = null, unit = null }) {
    if (!Number.isSafeInteger(amount) || amount < 1000 || amount > MAX_MONEY) fail("Số tiền không hợp lệ");
    const code = "SB" + Array.from({ length: 8 }, () => ALPHA[crypto.randomInt(ALPHA.length)]).join("");
    tx(() => {
      run("UPDATE payments SET status='expired' WHERE user_id=? AND status='pending'", userId);
      run("INSERT INTO payments(code,user_id,amount,product_id,qty,unit,created_at) VALUES(?,?,?,?,?,?,?)", code, userId, amount, productId, qty, unit, now());
    });
    return code;
  }
  // Tiền luôn vào ví trước, rồi mới trừ ví để mua: hết hàng hay chuyển thiếu thì khách không mất tiền
  function settle(pay, amount, via) {
    credit(pay.user_id, amount, `Nạp ${pay.code}`);
    const wantsBuy = pay.product_id && pay.status === "pending";
    run("UPDATE payments SET status='paid', via=? WHERE code=?", via, pay.code);
    const out = { userId: pay.user_id, code: pay.code, amount };
    if (wantsBuy) {
      db.exec("SAVEPOINT buy");
      try { Object.assign(out, buyInner(pay.user_id, pay.product_id, pay.qty, pay.unit)); db.exec("RELEASE buy"); }
      catch (e) { db.exec("ROLLBACK TO buy"); db.exec("RELEASE buy"); if (!e.user) throw e; out.error = e.message; }
    } else if (pay.product_id) out.error = "Mã thanh toán đã hết hạn";
    out.balance = user(pay.user_id).balance;
    return out;
  }
  // Trả về kết quả nếu giao dịch khớp một mã; null nếu đã xử lý rồi hoặc không khớp
  function bankIn({ id, amount, content }) {
    return tx(() => {
      if (get("SELECT 1 FROM bank_tx WHERE id=?", id)) return null;
      const flat = String(content).toUpperCase().replace(/[^A-Z0-9]/g, "");
      let pay = null;
      for (const m of flat.matchAll(/(?=(SB[A-Z2-9]{8}))/g)) if ((pay = get("SELECT * FROM payments WHERE code=?", m[1]))) break;
      const linked = pay && pay.via === "manual" && pay.status === "paid"; // chủ shop đã duyệt tay khoản này trước đó
      run("INSERT INTO bank_tx VALUES(?,?,?,?,?,?)", id, amount, String(content).slice(0, 500), pay?.code || "", pay ? (linked ? "linked" : "credited") : "unmatched", now());
      if (!pay) return null;
      if (linked) { run("UPDATE payments SET via='manual+bank' WHERE code=?", pay.code); return null; }
      return settle(pay, amount, "bank");
    });
  }
  const approve = code => tx(() => {
    const pay = get("SELECT * FROM payments WHERE code=?", code);
    if (!pay) fail("Không có mã này");
    if (pay.status === "paid") fail("Khoản này đã được cộng rồi");
    return settle(pay.status === "expired" ? { ...pay, status: "pending" } : pay, pay.amount, "manual");
  });
  const expireOld = () => run("UPDATE payments SET status='expired' WHERE status='pending' AND created_at<?", new Date(Date.now() - EXPIRE_MIN * 60000).toISOString());

  function addStock(productId, text) {
    const p = product(productId); if (!p) fail("Không có sản phẩm này");
    const norm = String(text).replace(/\r/g, "");
    const items = (/^---$/m.test(norm) ? norm.split(/^---$/m) : norm.split("\n")).map(s => s.trim()).filter(Boolean);
    if (items.some(s => s.length > 3000)) fail("Có món dài quá 3000 ký tự");
    return tx(() => {
      let added = 0;
      for (const c of items) if (!get("SELECT 1 FROM stock WHERE product_id=? AND content=?", productId, c)) { run("INSERT INTO stock(product_id,content,added_at) VALUES(?,?,?)", productId, c, now()); added++; }
      return { added, skipped: items.length - added };
    });
  }
  // Đặt số suất liên hệ còn bán; gộp luôn các dòng "Liên hệ…" từng nhập tay làm hàng
  const setContact = (productId, n) => tx(() => {
    if (!product(productId)) fail("Không có sản phẩm này");
    if (!Number.isInteger(n) || n < 0 || n > 1000) fail("Số suất liên hệ từ 0 tới 1000");
    const old = all("SELECT id, content, contact FROM stock WHERE product_id=? AND order_id IS NULL", productId).filter(s => s.contact || isContactText(s.content));
    for (const s of old) run("DELETE FROM stock WHERE id=?", s.id);
    for (let i = 0; i < n; i++) run("INSERT INTO stock(product_id,content,added_at,contact) VALUES(?,?,?,1)", productId, "Liên hệ chủ shop để nhận acc", now());
    return { contact: n, added: Math.max(0, n - old.length) };
  });
  const isContactText = s => /^liên hệ/i.test(s.normalize("NFC").trim());
  function saveProduct(b) {
    const price = Number(b.price), name = String(b.name || "").trim().slice(0, 100);
    if (!name) fail("Chưa nhập tên sản phẩm");
    if (!Number.isSafeInteger(price) || price < 1000 || price > MAX_MONEY / 100) fail("Giá phải từ 1.000đ tới 10.000.000đ");
    if (b.hasImage && String(b.description || "").trim().length > 700) fail("Sản phẩm có ảnh thì mô tả tối đa 700 ký tự (giới hạn của Telegram)");
    const v = [String(b.category || "").trim().slice(0, 50), name, String(b.description || "").trim().slice(0, 2000), price,
      b.delivery === "manual" ? "manual" : "auto", String(b.ask || "").trim().slice(0, 300), b.active ? 1 : 0, Math.trunc(Number(b.sort)) || 0, String(b.guide || "").trim().slice(0, 3000)];
    if (b.id) { if (!product(b.id)) fail("Không có sản phẩm này"); run("UPDATE products SET category=?,name=?,description=?,price=?,delivery=?,ask=?,active=?,sort=?,guide=? WHERE id=?", ...v, b.id); return b.id; }
    return Number(run("INSERT INTO products(category,name,description,price,delivery,ask,active,sort,guide) VALUES(?,?,?,?,?,?,?,?,?)", ...v).lastInsertRowid);
  }
  const deliver = (id, content) => tx(() => {
    const o = get("SELECT * FROM orders WHERE id=?", id);
    if (!o || o.status !== "processing") fail("Đơn này không còn chờ giao");
    if (!content.trim()) fail("Chưa nhập nội dung giao");
    run("UPDATE orders SET status='done', content=?, delivered_at=? WHERE id=?", [o.content, content.trim().slice(0, 3000)].filter(Boolean).join("\n"), now(), id);
    return get("SELECT * FROM orders WHERE id=?", id);
  });
  const refund = id => tx(() => {
    const o = get("SELECT * FROM orders WHERE id=?", id);
    if (!o || o.status === "refunded") fail("Đơn này đã hoàn tiền rồi");
    run("UPDATE orders SET status='refunded' WHERE id=?", id);
    credit(o.user_id, o.total, `Hoàn đơn #${id}`);
    return { ...o, balance: user(o.user_id).balance };
  });
  const adjust = (userId, delta, reason) => tx(() => {
    if (!Number.isSafeInteger(delta) || !delta || Math.abs(delta) > MAX_MONEY) fail("Số tiền không hợp lệ");
    credit(userId, delta, reason || "Chủ shop chỉnh số dư"); return user(userId);
  });

  return { get, all, run, setting, setSetting, categories, products, product, user, touchUser, buy, createPayment, bankIn, approve, expireOld, addStock, setContact, isContactText, saveProduct, deliver, refund, adjust, EXPIRE_MIN, close: () => db.close() };
};
