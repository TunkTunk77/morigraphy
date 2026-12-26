// Chạy bot + trang quản lý. Mặc định chỉ mở được trên chính máy này (127.0.0.1)
"use strict";
const http = require("node:http"), fs = require("node:fs"), path = require("node:path"), crypto = require("node:crypto");
const HOST = process.env.HOST || "127.0.0.1", PORT = Number(process.env.PORT) || 5180;
const DATA = process.env.SHOP_DATA_DIR || path.join(__dirname, "data");
// Trình duyệt dùng chung cookie cho mọi cổng → mỗi bot một tên, để mở 2 trang quản lý cùng lúc
const SID = PORT === 5180 ? "shop_sid" : "shop_sid_" + PORT, SID_RE = new RegExp(`(?:^|;\\s*)${SID}=([a-f0-9]{48})`);
const LOCAL = ["127.0.0.1", "localhost", "::1"].includes(HOST);
fs.mkdirSync(DATA, { recursive: true });
const IMAGES = path.join(DATA, "images"); fs.mkdirSync(IMAGES, { recursive: true });
const { BANKS, findBank } = require("./banks");
const shop = require("./shop")(path.join(DATA, "shop.db"));
const bot = require("./bot")(shop, IMAGES);

const sessions = new Map(); let fails = 0, lockUntil = 0;
const setupCode = crypto.randomBytes(4).toString("hex");
const hash = (pw, salt) => crypto.scryptSync(pw, salt, 32).toString("hex");
const bad = (m, status = 400) => { const e = new Error(m); e.user = true; e.status = status; throw e; };
const setPassword = pw => { if (String(pw || "").length < 8) bad("Mật khẩu cần ít nhất 8 ký tự"); const salt = crypto.randomBytes(16).toString("hex"); shop.setSetting("password", `${salt}:${hash(pw, salt)}`); };
const checkPassword = pw => {
  if (Date.now() < lockUntil) bad("Sai nhiều lần, đợi 1 phút rồi thử lại", 429);
  const [salt, h] = shop.setting("password").split(":");
  if (h && crypto.timingSafeEqual(Buffer.from(hash(String(pw || ""), salt), "hex"), Buffer.from(h, "hex"))) { fails = 0; return; }
  if (++fails >= 5) { fails = 0; lockUntil = Date.now() + 60000; } bad("Mật khẩu không đúng", 401);
};
const sid = req => (req.headers.cookie || "").match(SID_RE)?.[1];
const authed = req => (sessions.get(sid(req)) || 0) > Date.now();
const login = res => { const id = crypto.randomBytes(24).toString("hex"); sessions.set(id, Date.now() + 7 * 864e5); res.setHeader("Set-Cookie", `${SID}=${id}; HttpOnly; SameSite=Strict; Path=/; Max-Age=604800`); return { ok: true }; };
async function body(req) {
  let n = 0; const ch = [];
  for await (const c of req) { if ((n += c.length) > 2_000_000) bad("Dữ liệu quá lớn", 413); ch.push(c); }
  try { return JSON.parse(Buffer.concat(ch).toString("utf8") || "{}") || {}; } catch { bad("Dữ liệu gửi lên không đúng"); }
}
const PLAIN = ["shopName", "welcome", "support", "channel", "bankCode", "bankAcc", "bankHolder", "adminIds", "lowStock"], SECRET = ["botToken", "sepayToken"];
const day0 = () => { const d = new Date(); d.setHours(0, 0, 0, 0); return d.toISOString(); };
const ORDERS = "SELECT o.*, u.name AS user_name, u.username FROM orders o JOIN users u ON u.id=o.user_id";

// Ảnh sản phẩm: trình duyệt đã thu nhỏ thành JPEG, ở đây kiểm tra lại rồi mới lưu
function saveIcon(b64) {
  const buf = Buffer.from(String(b64), "base64");
  if (buf.length < 60 || buf.length > 400_000 || buf.toString("latin1", 1, 4) !== "PNG" || buf.readUInt32BE(16) !== 100 || buf.readUInt32BE(20) !== 100) bad("Logo không đúng định dạng");
  const hash = crypto.createHash("sha256").update(buf).digest("hex").slice(0, 24);
  fs.writeFileSync(path.join(IMAGES, hash + ".png"), buf);
  shop.run("INSERT OR IGNORE INTO icons(hash) VALUES(?)", hash);
  bot.wakeIcons(); return hash;
}
function saveCategory(b) {
  const name = String(b.name || ""), c = shop.categories().find(x => x.name === name); if (!c) bad("Không có danh mục này");
  const icon = b.icon ? saveIcon(b.icon) : b.removeImage ? "" : c.icon;
  shop.run("INSERT INTO categories(name,icon,sort) VALUES(?,?,?) ON CONFLICT(name) DO UPDATE SET icon=excluded.icon, sort=excluded.sort", name, icon, Math.trunc(Number(b.sort)) || 0);
  return { ok: true };
}
function saveProduct(b) {
  const old = b.id ? shop.product(Number(b.id))?.image || "" : "";
  let buf = null;
  if (b.image) { buf = Buffer.from(String(b.image), "base64"); if (buf.length < 100 || buf.readUIntBE(0, 3) !== 0xffd8ff) bad("File ảnh không đúng"); }
  const id = shop.saveProduct({ ...b, hasImage: !!buf || (!!old && !b.removeImage) });
  if (b.icon) { const h = saveIcon(b.icon); shop.run("UPDATE products SET icon=? WHERE id=?", h, id); }
  else if (b.removeImage) shop.run("UPDATE products SET icon='' WHERE id=?", id);
  if (buf || b.removeImage) {
    let name = "";
    if (buf) { name = crypto.randomBytes(12).toString("hex") + ".jpg"; fs.writeFileSync(path.join(IMAGES, name), buf); }
    shop.run("UPDATE products SET image=? WHERE id=?", name, id);
    if (old) fs.rmSync(path.join(IMAGES, old), { force: true });
  }
  return { id };
}
const api = {
  "GET overview": () => ({
    today: shop.get("SELECT COUNT(*) n, COALESCE(SUM(total),0) t FROM orders WHERE status<>'refunded' AND created_at>=?", day0()),
    month: shop.get("SELECT COUNT(*) n, COALESCE(SUM(total),0) t FROM orders WHERE status<>'refunded' AND created_at>=?", new Date(new Date().getFullYear(), new Date().getMonth(), 1).toISOString()),
    users: shop.get("SELECT COUNT(*) n FROM users").n, processing: shop.get("SELECT COUNT(*) n FROM orders WHERE status='processing'").n,
    low: shop.products().filter(p => p.active && p.delivery === "auto" && p.stock <= Number(shop.setting("lowStock", "3"))),
    recent: shop.all(`${ORDERS} ORDER BY o.id DESC LIMIT 8`), status: bot.status,
    ready: { bot: !!shop.setting("botToken"), bank: !!(findBank(shop.setting("bankCode")) && shop.setting("bankAcc")), sepay: !!shop.setting("sepayToken"), admin: !!shop.setting("adminIds"), product: shop.products().length > 0 },
  }),
  "GET products": () => shop.products(),
  "GET categories": () => shop.categories(),
  "POST category": b => saveCategory(b),
  "POST product": b => saveProduct(b),
  "POST product/delete": b => { shop.run("UPDATE products SET deleted=1, active=0 WHERE id=?", Number(b.id)); return { ok: true }; },
  "GET stock": (b, q) => shop.all("SELECT id, content, contact, added_at FROM stock WHERE product_id=? AND order_id IS NULL ORDER BY id LIMIT 1000", Number(q.get("product"))),
  "POST stock": b => { const r = shop.addStock(Number(b.product), b.text || ""); if (b.notify) bot.restock(Number(b.product), r.added); return r; },
  "POST stock/contact": b => { const r = shop.setContact(Number(b.product), Number(b.n)); if (b.notify) bot.restock(Number(b.product), r.added); return r; },
  "POST stock/delete": b => ({ removed: shop.run("DELETE FROM stock WHERE id=? AND order_id IS NULL", Number(b.id)).changes }),
  "GET orders": (b, q) => { const s = `%${q.get("q") || ""}%`; return shop.all(`${ORDERS} WHERE (?='' OR o.status=?) AND (CAST(o.id AS TEXT) LIKE ? OR u.name LIKE ? OR u.username LIKE ? OR o.product_name LIKE ? OR CAST(u.id AS TEXT) LIKE ?) ORDER BY o.id DESC LIMIT 200`, q.get("status") || "", q.get("status") || "", s, s, s, s, s); },
  "POST order/deliver": async b => { const o = shop.deliver(Number(b.id), String(b.content || "")); const sent = await bot.sendOrder(o.user_id, o).then(() => true, () => false); return { sent }; },
  "POST order/refund": async b => { const o = shop.refund(Number(b.id)); await bot.trySend(o.user_id, `↩️ Đơn #${o.id} đã được hoàn <b>${bot.vnd(o.total)}</b> vào ví.\nSố dư ví: <b>${bot.vnd(o.balance)}</b>`); return { ok: true }; },
  "GET money": () => ({ pending: shop.all("SELECT p.*, u.name AS user_name, u.username, pr.name AS product_name FROM payments p JOIN users u ON u.id=p.user_id LEFT JOIN products pr ON pr.id=p.product_id ORDER BY p.created_at DESC LIMIT 100"), tx: shop.all("SELECT * FROM bank_tx ORDER BY at DESC LIMIT 100") }),
  "POST payment/approve": async b => { const r = shop.approve(String(b.code)); await bot.afterPaid(r); return { bought: !!r.order, error: r.error || "" }; },
  "GET users": (b, q) => { const s = `%${q.get("q") || ""}%`; return shop.all("SELECT u.id,u.name,u.username,u.balance,u.blocked,u.created_at,(SELECT COUNT(*) FROM orders o WHERE o.user_id=u.id AND o.status<>'refunded') n,(SELECT COALESCE(SUM(total),0) FROM orders o WHERE o.user_id=u.id AND o.status<>'refunded') spent FROM users u WHERE u.name LIKE ? OR u.username LIKE ? OR CAST(u.id AS TEXT) LIKE ? ORDER BY u.created_at DESC LIMIT 200", s, s, s); },
  "POST user/adjust": async b => { const u = shop.adjust(Number(b.id), Number(b.delta), String(b.reason || "").trim().slice(0, 200)); await bot.trySend(u.id, `💰 Ví của bạn ${b.delta > 0 ? "được cộng" : "bị trừ"} <b>${bot.vnd(Math.abs(b.delta))}</b>${b.reason ? `\nLý do: ${bot.esc(b.reason)}` : ""}\nSố dư ví: <b>${bot.vnd(u.balance)}</b>`); return { balance: u.balance }; },
  "POST user/block": b => { shop.run("UPDATE users SET blocked=? WHERE id=?", b.blocked ? 1 : 0, Number(b.id)); return { ok: true }; },
  "GET broadcast": () => bot.cast,
  "POST broadcast": async b => { const t = String(b.text || "").trim(); if (!t || t.length > 3500) bad("Nội dung từ 1 tới 3500 ký tự"); await bot.broadcast(t); return { ok: true }; },
  "GET settings": () => ({ banks: BANKS, bank: findBank(shop.setting("bankCode"))?.bin || "", ...Object.fromEntries(PLAIN.map(k => [k, shop.setting(k, k === "lowStock" ? "3" : "")])), saved: Object.fromEntries(SECRET.map(k => [k, !!shop.setting(k)])), status: bot.status }),
  "POST settings": b => {
    if (b.bankCode) b.bankCode = (findBank(b.bankCode) || bad("Không nhận ra ngân hàng này")).bin;
    if (b.bankAcc && !/^[A-Za-z0-9]+$/.test(b.bankAcc)) bad("Số tài khoản chỉ gồm chữ và số");
    if (b.adminIds && !/^[\d\s,]+$/.test(b.adminIds)) bad("ID chủ shop chỉ gồm số, cách nhau bằng dấu phẩy");
    if (b.botToken && !/^\d+:[\w-]{20,}$/.test(b.botToken.trim())) bad("Token bot không đúng dạng (ví dụ 123456:ABC…)");
    if (b.lowStock !== undefined && !/^\d{1,4}$/.test(b.lowStock)) bad("Mức báo sắp hết phải là số");
    for (const k of PLAIN) if (typeof b[k] === "string") shop.setSetting(k, b[k].trim().slice(0, 2000));
    for (const k of SECRET) { if (b[k]) { const v = String(b[k]).trim(); if (k === "sepayToken" && v !== shop.setting(k)) shop.setSetting("sepayLast", ""); shop.setSetting(k, v); } else if (b.clear === k) shop.setSetting(k, ""); }
    return { ok: true };
  },
  "POST password": (b, q, req, res) => { checkPassword(b.old); setPassword(b.password); sessions.clear(); return login(res); },
  "POST logout": (b, q, req) => { sessions.delete(sid(req)); return { ok: true }; },
};
const FILES = { "/": ["index.html", "text/html"], "/app.js": ["app.js", "text/javascript"], "/style.css": ["style.css", "text/css"] };

const server = http.createServer(async (req, res) => {
  const send = (code, data) => { res.writeHead(code, { "Content-Type": "application/json; charset=utf-8" }); res.end(JSON.stringify(data)); };
  try {
    res.setHeader("Content-Security-Policy", "default-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    res.setHeader("X-Content-Type-Options", "nosniff"); res.setHeader("Referrer-Policy", "no-referrer"); res.setHeader("Cache-Control", "no-store");
    const host = req.headers.host || "";
    if (LOCAL && !/^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/.test(host)) return send(403, { error: "Địa chỉ không được phép" });
    const url = new URL(req.url, "http://x"), f = FILES[url.pathname];
    if (f && req.method === "GET") { res.writeHead(200, { "Content-Type": `${f[1]}; charset=utf-8` }); return res.end(fs.readFileSync(path.join(__dirname, "public", f[0]))); }
    const img = url.pathname.match(/^\/img\/([a-f0-9]{24}\.(jpg|png))$/);
    if (img && req.method === "GET") {
      const p = path.join(IMAGES, img[1]); if (!authed(req) || !fs.existsSync(p)) return send(404, { error: "Không có ảnh" });
      res.writeHead(200, { "Content-Type": img[2] === "png" ? "image/png" : "image/jpeg" }); return res.end(fs.readFileSync(p));
    }
    if (!url.pathname.startsWith("/api/")) return send(404, { error: "Không có trang này" });
    if (req.method !== "GET") {
      const o = req.headers.origin; let same = false; try { same = new URL(o).host === host; } catch {}
      if (!same || !/^application\/json/.test(req.headers["content-type"] || "")) return send(403, { error: "Yêu cầu bị chặn" });
    }
    const name = `${req.method} ${url.pathname.slice(5)}`, isNew = !shop.setting("password");
    if (name === "GET session") return send(200, { setup: isNew, needCode: !LOCAL, auth: authed(req) });
    const b = req.method === "GET" ? {} : await body(req);
    if (name === "POST setup") { if (!isNew) bad("Đã tạo mật khẩu rồi", 403); if (!LOCAL && b.code !== setupCode) bad("Mã cài đặt không đúng", 403); setPassword(b.password); return send(200, login(res)); }
    if (name === "POST login") { if (isNew) bad("Chưa tạo mật khẩu"); checkPassword(b.password); return send(200, login(res)); }
    if (!authed(req)) return send(401, { error: "Cần đăng nhập" });
    const fn = Object.hasOwn(api, name) && api[name]; if (!fn) return send(404, { error: "Không có chức năng này" });
    send(200, await fn(b, url.searchParams, req, res));
  } catch (e) { if (!e.user) console.error("• Lỗi:", e); if (!res.headersSent) send(e.status || (e.user ? 400 : 500), { error: e.user ? e.message : "Lỗi hệ thống, xem cửa sổ chạy bot" }); else res.end(); }
});
server.on("error", e => { console.error(e.code === "EADDRINUSE" ? `Cổng ${PORT} đang được dùng: có thể bot đã chạy sẵn ở cửa sổ khác.` : e.message); process.exit(2); });
server.listen(PORT, HOST, () => {
  console.log(`✔ Trang quản lý: http://${LOCAL ? "127.0.0.1" : HOST}:${PORT}`);
  if (!LOCAL && !shop.setting("password")) console.log(`  Mã cài đặt lần đầu: ${setupCode}`);
  bot.start();
});
for (const s of ["SIGINT", "SIGTERM"]) process.on(s, () => { bot.stop(); shop.close(); process.exit(0); });
