/* =========================================================
   MoriGraphy — server (Node.js ≥ 18, không cần cài thư viện)
   - Phục vụ trang web tĩnh (index.html, admin.html, css/, js/, assets/) + ảnh tải lên /uploads/ (data/uploads/)
   - API công khai:  GET /api/data · POST /api/bookings
   - API admin:      /api/admin/*  (đăng nhập bằng cookie phiên)
   Dữ liệu lưu trong thư mục data/ (file JSON). Chạy: npm start
   ========================================================= */
"use strict";
const http = require("node:http");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const path = require("node:path");
const crypto = require("node:crypto");
const vm = require("node:vm");
const zlib = require("node:zlib");

const ROOT = path.resolve(__dirname, "..");
const DATA_DIR = process.env.MG_DATA_DIR ? path.resolve(process.env.MG_DATA_DIR) : path.join(ROOT, "data");
const FILES = {
  site: path.join(DATA_DIR, "site.json"),
  bookings: path.join(DATA_DIR, "bookings.json"),
  admin: path.join(DATA_DIR, "admin.json"),
  payhook: path.join(DATA_DIR, "payhook.json"), // khóa bí mật webhook SePay (không công khai)
  blocks: path.join(DATA_DIR, "blocks.json"),   // ngày bận admin tích tay cho từng thám tử
  notify: path.join(DATA_DIR, "notify.json"),   // Telegram + đăng ký thông báo điện thoại (bí mật)
  reminders: path.join(DATA_DIR, "reminders.json"), // các lần đã nhắc lịch (không nhắc trùng khi khởi động lại)
  invoices: path.join(DATA_DIR, "invoices.json"), // lịch từ hoá đơn admin tự làm (bot Telegram đọc cùng đơn đặt lịch)
};
const PORT = Number(process.env.PORT || 5173);
const HOST = process.env.HOST || "127.0.0.1";
const SESSION_HOURS = 8;
const PUBLIC_DIRS = ["css", "js", "assets"];
const PUBLIC_FILES = ["index.html", "admin.html", "favicon.ico", "robots.txt"];
const MIME = { ".html": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".avif": "image/avif", ".ico": "image/x-icon", ".woff2": "font/woff2", ".webmanifest": "application/manifest+json" };
const BOOKING_STATUSES = ["new", "confirmed", "deposited", "done", "cancelled"];

/* ---------------- Lưu trữ JSON (ghi nguyên tử) ---------------- */
async function readJSON(file, fallback) { try { return JSON.parse(await fsp.readFile(file, "utf8")); } catch (e) { if (e.code === "ENOENT") return fallback; throw e; } }
let writeChain = Promise.resolve();
function writeJSON(file, value) {
  writeChain = writeChain.then(async () => {
    const tmp = file + "." + process.pid + ".tmp";
    await fsp.writeFile(tmp, JSON.stringify(value, null, 2), "utf8");
    await fsp.rename(tmp, file);
  });
  return writeChain;
}

/* Lần chạy đầu: lấy dữ liệu mẫu từ js/data.js */
function seedFromDataJs() {
  const code = fs.readFileSync(path.join(ROOT, "js", "data.js"), "utf8");
  const sandbox = { window: {} };
  vm.runInNewContext(code, sandbox, { timeout: 1000 });
  const w = sandbox.window;
  return { hero: w.HERO, sections: w.SECTIONS || {}, studio: w.STUDIO, categories: w.CATEGORIES, services: w.SERVICES, photographers: w.PHOTOGRAPHERS, addons: w.ADDONS,
    products: w.PRODUCTS || [], zones: w.TRAVEL_ZONES, shifts: w.SHIFTS, bookingWindowDays: w.BOOKING_WINDOW_DAYS };
}

/* ---------------- Kiểm tra dữ liệu admin gửi lên ---------------- */
const TONES = ["warm", "rose", "sage", "sky", "dusk", "stone"];
class Invalid extends Error {}
const clean = (v, max = 400) => { if (typeof v !== "string") throw new Invalid("Thiếu chữ"); const s = v.replace(/[<>]/g, "").trim(); if (s.length > max) throw new Invalid(`Quá dài (tối đa ${max} ký tự): "${s.slice(0, 30)}…"`); return s; };
const req = (v, label, max) => { const s = clean(v ?? "", max); if (!s) throw new Invalid(`Thiếu ${label}`); return s; };
const int = (v, label, min = 0, max = 1e10) => { const n = Number(v); if (!Number.isInteger(n) || n < min || n > max) throw new Invalid(`${label} phải là số nguyên từ ${min.toLocaleString("vi-VN")} đến ${max.toLocaleString("vi-VN")}`); return n; };
const idOf = (v, label) => { const s = req(v, label, 40); if (!/^[a-z0-9-]+$/.test(s)) throw new Invalid(`Mã ${label} chỉ gồm chữ thường, số, dấu gạch: "${s}"`); return s; };
const tone = v => (TONES.includes(v) ? v : "stone");
const strList = (v, label, maxItems = 20) => { if (!Array.isArray(v)) throw new Invalid(`${label} phải là danh sách`); return v.slice(0, maxItems).map(x => clean(String(x), 120)).filter(Boolean); };
function uniqueIds(list, label) { const seen = new Set(); for (const x of list) { if (seen.has(x.id)) throw new Invalid(`Trùng mã ${label}: ${x.id}`); seen.add(x.id); } }
function arr(v, label, max = 100) { if (!Array.isArray(v)) throw new Invalid(`${label} phải là danh sách`); if (v.length > max) throw new Invalid(`${label} tối đa ${max} mục`); return v; }

/* ---------------- Ảnh tải lên (portfolio, ảnh đại diện) ---------------- */
const UPLOAD_DIR = path.join(DATA_DIR, "uploads");
const MAX_UPLOAD = 6 * 1024 * 1024, MAX_PORTFOLIO = 30;
const IMG_TYPES = { "image/webp": "webp", "image/jpeg": "jpg", "image/png": "png" };
const UPLOAD_RE = /^\/uploads\/[a-f0-9]{24}\.(webp|jpg|png)$/;
const uploadSrc = v => { if (typeof v !== "string" || !UPLOAD_RE.test(v)) throw new Invalid("Đường dẫn ảnh không hợp lệ"); return v; };
// Nhận dạng ảnh theo byte đầu file (không tin Content-Type)
function sniffImage(b) {
  if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "jpg";
  if (b.length > 8 && b.slice(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "png";
  if (b.length > 12 && b.toString("ascii", 0, 4) === "RIFF" && b.toString("ascii", 8, 12) === "WEBP") return "webp";
  return null;
}
class TooLarge extends Invalid {}
// Đọc hết body (bỏ phần thừa) để trả được lỗi 413 rõ ràng thay vì cắt kết nối
function readRaw(req, limit, msg = `Ảnh quá lớn (tối đa ${Math.round(limit / 1048576)} MB)`) {
  return new Promise((resolve, reject) => {
    if (Number(req.headers["content-length"]) > limit) { req.resume(); req.on("end", () => reject(new TooLarge(msg))); return; }
    let size = 0, over = false; const chunks = [];
    req.on("data", c => { size += c.length; if (size > limit) over = true; else if (!over) chunks.push(c); });
    req.on("end", () => (over ? reject(new TooLarge(msg)) : resolve(Buffer.concat(chunks))));
    req.on("error", reject);
  });
}
// Xóa ảnh không còn dùng (bỏ qua ảnh mới tải < 30 phút, có thể đang nằm trong bản nháp chưa lưu)
async function cleanUploads(site) {
  const used = new Set(); for (const p of site.photographers) { if (p.avatar) used.add(path.basename(p.avatar)); for (const it of p.portfolio || []) used.add(path.basename(it.src)); }
  for (const x of site.staff || []) if (x.avatar) used.add(path.basename(x.avatar));
  if (site.hero && site.hero.photo) used.add(path.basename(site.hero.photo)); // ảnh bìa trang chủ
  for (const b of await readJSON(FILES.bookings, [])) for (const src of [...((b.review || {}).photos || []), ...(b.reviewUploads || [])]) used.add(path.basename(src)); // ảnh khách gửi kèm đánh giá
  let names = []; try { names = await fsp.readdir(UPLOAD_DIR); } catch { return 0; }
  let removed = 0;
  for (const n of names) {
    if (used.has(n) || !/^[a-f0-9]{24}\.(webp|jpg|png)$/.test(n)) continue;
    const st = await fsp.stat(path.join(UPLOAD_DIR, n)).catch(() => null);
    if (st && Date.now() - st.mtimeMs > 30 * 60000) { await fsp.unlink(path.join(UPLOAD_DIR, n)).catch(() => {}); removed++; }
  }
  return removed;
}

/* Tài khoản nhận cọc (VietQR). Chỉ bật khi đủ thông tin. */
function validatePayment(p, label = "Thanh toán cọc") {
  p = p || {};
  const out = { enabled: !!p.enabled, bankBin: clean(String(p.bankBin || ""), 6), accountNo: clean(String(p.accountNo || ""), 19).replace(/\s/g, ""),
    accountName: clean(String(p.accountName || ""), 60).toUpperCase(), bankLabel: clean(String(p.bankLabel || ""), 40) };
  if (out.enabled) {
    if (!/^\d{6}$/.test(out.bankBin)) throw new Invalid(`${label}: chọn ngân hàng (mã BIN 6 số)`);
    if (!/^[0-9A-Za-z]{4,19}$/.test(out.accountNo)) throw new Invalid(`${label}: số tài khoản không hợp lệ`);
    if (!out.accountName) throw new Invalid(`${label}: thiếu tên chủ tài khoản`);
  }
  return out;
}
// Tài khoản nhận cọc cho một đơn: ưu tiên tài khoản riêng của thám tử, không có thì dùng tài khoản team
function payToFor(site, ph) {
  const pick = (p, owner, ownerName) => p && p.enabled ? { owner, ownerName, bankBin: p.bankBin, bankLabel: p.bankLabel, accountNo: p.accountNo, accountName: p.accountName } : null;
  return pick(ph && ph.payment, "photographer", ph && ph.name) || pick(site.studio.payment, "team", site.studio.name);
}
// SĐT riêng của thám tử (không bắt buộc): 0xxxxxxxxx hoặc +84xxxxxxxxx
function phoneOf(v, who) {
  const s = clean(String(v || ""), 20).replace(/[\s.-]/g, "").replace(/^\+84/, "0");
  if (s && !/^0\d{9}$/.test(s)) throw new Invalid(`Số điện thoại của ${who || "thám tử"} không hợp lệ (10 số, bắt đầu bằng 0)`);
  return s;
}
// Dữ liệu công khai: ẩn số tài khoản và SĐT riêng của thám tử (chỉ gửi cho khách có đơn: TK khi đặt, SĐT khi đã cọc)
function publicSite(site) {
  return { ...site, photographers: site.photographers.map(({ payment, phone, ...p }) => ({ ...p, hasOwnPayment: !!(payment && payment.enabled) })),
    staff: (site.staff || []).map(({ phone, ...x }) => x) };
}
// Nội dung chuyển khoản theo mã hồ sơ (không dấu, không ký tự đặc biệt)
const transferNote = code => code.replace(/-/g, "") + " COC";

/* Ảnh bìa trang chủ (tập hồ sơ CASE FILE) — admin tự chỉnh */
const HERO_DEFAULT = { photo: "", photoTone: "dusk", caption: "Bằng chứng #001 — ảnh mẫu", tab: "CASE FILE · MG-001",
  stampTitle: "CASE FILE", stampSub: "MG · ĐÃ XÁC NHẬN", showStamp: true, showMagnifier: true, folderTone: "warm" };
// Chữ phần đầu trang: chỉ lưu trường admin đã gửi (thiếu → trang dùng mặc định trong js/hero.js; chuỗi rỗng → ẩn dòng đó)
const HERO_TEXT_LIMITS = { eyebrow: 80, title1: 40, title2: 40, sub: 300, btnPrimary: 30, btnGhost: 30 };
function validateHero(h) {
  const src = h || {};
  h = { ...HERO_DEFAULT, ...src };
  const out = { photo: h.photo ? uploadSrc(h.photo) : "", photoTone: tone(h.photoTone), caption: clean(String(h.caption), 60), tab: clean(String(h.tab), 40),
    stampTitle: clean(String(h.stampTitle), 16), stampSub: clean(String(h.stampSub), 30), showStamp: h.showStamp !== false, showMagnifier: h.showMagnifier !== false,
    folderTone: tone(h.folderTone) };
  for (const [k, max] of Object.entries(HERO_TEXT_LIMITS)) if (typeof src[k] === "string") out[k] = clean(src[k], max);
  if (Array.isArray(src.stats)) out.stats = arr(src.stats, "Con số thống kê", 4).map(s => ({ value: clean(String((s && s.value) || ""), 12), label: clean(String((s && s.label) || ""), 30), auto: STAT_AUTO.includes(s && s.auto) ? s.auto : "" })).filter(s => s.value || s.label || s.auto);
  return out;
}
// Tiêu đề các mục trang chủ (chỉ nhận đúng các mục/trường đã biết)
const SECTION_FIELDS = { services: ["eyebrow", "title", "sub"], team: ["eyebrow", "title", "sub"], extras: ["eyebrow", "title", "sub"], travel: ["eyebrow", "title", "sub"],
  booking: ["eyebrow", "title", "sub"], cta: ["title", "sub", "btn"], contact: ["eyebrow", "title", "sub"] };
function validateSections(s) {
  const out = {};
  for (const [k, fields] of Object.entries(SECTION_FIELDS)) {
    const v = (s || {})[k]; if (!v || typeof v !== "object") continue;
    out[k] = {}; for (const f of fields) if (typeof v[f] === "string") out[k][f] = clean(v[f], f === "sub" ? 300 : f === "btn" ? 30 : 90);
  }
  return out;
}

function validateSite(d) {
  if (!d || typeof d !== "object") throw new Invalid("Dữ liệu không hợp lệ");
  const s = d.studio || {};
  const url = (v, label) => { const u = clean(v || "", 300); if (u && !/^https:\/\/[^\s"']+$/.test(u)) throw new Invalid(`${label} phải là link bắt đầu bằng https://`); return u; };
  const studio = { name: req(s.name, "tên team", 60), tagline: clean(s.tagline || "", 120), phone: req(s.phone, "số điện thoại", 30), email: clean(s.email || "", 120),
    area: clean(s.area || "", 200), openHours: clean(s.openHours || "", 120), facebook: url(s.facebook, "Facebook"), instagram: url(s.instagram, "Instagram"),
    depositPercent: int(s.depositPercent, "% đặt cọc", 0, 100), payment: validatePayment(s.payment) };
  const services = arr(d.services, "Gói chụp").map(x => ({ id: idOf(x.id, "gói"), name: req(x.name, "tên gói", 80), category: req(x.category, "danh mục", 40),
    price: int(x.price, "Giá gói"), priceFull: x.priceFull ? int(x.priceFull, "Giá cả ngày") : 0, contact: !!x.contact, tone: tone(x.tone), desc: clean(x.desc || "", 300), includes: strList(x.includes || [], "Bao gồm", 8) }));
  uniqueIds(services, "gói"); if (!services.length) throw new Invalid("Cần ít nhất 1 gói chụp");
  const svcIds = new Set(services.map(x => x.id));
  const photographers = arr(d.photographers, "Thám tử").map(x => ({ id: idOf(x.id, "thám tử"), name: req(x.name, "tên thám tử", 60), role: clean(x.role || "", 60),
    years: int(x.years || 0, "Số năm", 0, 60), rating: Math.min(5, Math.max(0, Number(x.rating) || 0)), reviews: int(x.reviews || 0, "Số đánh giá", 0, 1e6),
    phone: phoneOf(x.phone, x.name), surcharge: int(x.surcharge || 0, "Phụ phí"), tone: tone(x.tone), specialties: strList(x.specialties || [], "Chuyên môn", 8), style: clean(x.style || "", 300), bio: clean(x.bio || "", 600),
    workDays: arr(x.workDays || [], "Ngày làm", 7).map(n => int(n, "Ngày làm", 0, 6)), services: arr(x.services || [], "Gói nhận chụp", 50).map(String).filter(id => svcIds.has(id)),
    avatar: x.avatar ? uploadSrc(x.avatar) : "",
    portfolio: arr(x.portfolio || [], "Portfolio", MAX_PORTFOLIO).map(it => ({ id: /^[a-z0-9]{4,16}$/.test(it.id) ? it.id : crypto.randomBytes(4).toString("hex"),
      src: uploadSrc(it.src), title: clean(it.title || "", 80), serviceId: svcIds.has(it.serviceId) ? it.serviceId : "" })),
    payment: validatePayment(x.payment, `Tài khoản của ${String(x.name || x.id)}`) }));
  uniqueIds(photographers, "thám tử");
  // Staff take care buổi chụp: khách chọn khi đặt lịch, không phụ phí, mỗi buổi một người (khóa lịch như thám tử)
  const staff = arr(d.staff || [], "Staff").map(x => ({ id: idOf(x.id, "staff"), name: req(x.name, "tên staff", 60), role: clean(x.role || "", 60),
    phone: phoneOf(x.phone, x.name), price: int(x.price || 0, "Giá staff"), tone: tone(x.tone), bio: clean(x.bio || "", 300), avatar: x.avatar ? uploadSrc(x.avatar) : "",
    workDays: arr(x.workDays || [], "Ngày làm", 7).map(n => int(n, "Ngày làm", 0, 6)) }));
  uniqueIds([...photographers, ...staff], "thám tử / staff");
  const item = (x, kind) => ({ id: idOf(x.id, kind), name: req(x.name, "tên " + kind, 80), price: int(x.price, "Giá " + kind), unit: req(x.unit || "cái", "đơn vị", 20),
    tone: tone(x.tone), desc: clean(x.desc || "", 200), max: x.max ? int(x.max, "Tối đa", 1, 100) : undefined });
  const addonOf = x => ({ ...item(x, "dịch vụ"), extraMinutes: x.extraMinutes ? int(x.extraMinutes, "Thêm phút", 0, 480) : undefined });
  // Dịch vụ đi kèm theo từng thám tử (mỗi người có đồ riêng). Dữ liệu cũ chưa có thì chép danh sách chung cũ sang.
  photographers.forEach((p, i) => { const raw = d.photographers[i].addons;
    p.addons = arr(raw === undefined ? (d.addons || []) : raw, "Dịch vụ đi kèm của " + p.name, 50).map(addonOf); uniqueIds(p.addons, "dịch vụ của " + p.name); });
  const addons = [];
  /* Mục Sản phẩm đã bỏ khỏi web/admin; vẫn đọc được dữ liệu cũ */
  const products = arr(d.products || [], "Sản phẩm").map(x => ({ ...item(x, "sản phẩm"), type: req(x.type || "Khác", "loại", 30) }));
  uniqueIds(products, "sản phẩm");
  const zones = arr(d.zones, "Vùng", 80).map(x => ({ id: idOf(x.id, "vùng"), name: req(x.name, "tên vùng", 80), short: req(x.short, "tên ngắn", 30), fee: int(x.fee || 0, "Phí vùng"),
    feeMax: int(x.feeMax || 0, "Phí tối đa") > int(x.fee || 0, "Phí vùng") ? int(x.feeMax, "Phí tối đa") : 0, // giá khoảng: đơn tính mức thấp (fee), hiển thị fee – feeMax
    perNight: int(x.perNight || 0, "Phí lưu trú"), leadDays: int(x.leadDays || 0, "Số ngày đặt trước", 0, 90), quote: !!x.quote, contact: !!x.contact, fullDay: !!x.fullDay,
    examples: clean(x.examples || "", 160), note: clean(x.note || "", 200) }));
  uniqueIds(zones, "vùng"); if (!zones.length) throw new Invalid("Cần ít nhất 1 khu vực chụp");
  const shifts = validateShifts(d.shifts);
  const ev = eveningOf(d), evening = { end: String(ev.end), price: int(ev.price || 0, "Giá chụp buổi tối") };
  if (!HHMM.test(evening.end) || toMin(evening.end) <= toMin(shifts.afternoon.end)) throw new Invalid("Giờ kết thúc buổi tối phải sau khi hết buổi chiều");
  const categories = ["Tất cả", ...[...new Set(services.map(x => x.category))]];
  return { studio, categories, services, photographers, staff, addons, products, zones, shifts, evening, bookingWindowDays: int(d.bookingWindowDays, "Số ngày mở lịch", 1, 365),
    hero: validateHero(d.hero), sections: validateSections(d.sections) };
}

/* ---------------- Buổi chụp: sáng / chiều / cả ngày ----------------
   site.shifts = { morning: {start, end}, afternoon: {start, end} } — "Cả ngày" = sáng.start → chiều.end */
const DEFAULT_SHIFTS = { morning: { start: "08:00", end: "12:00" }, afternoon: { start: "13:00", end: "17:00" } };
const SHIFT_IDS = ["morning", "afternoon", "full"];
// Con số tự tính trên trang chủ: hồ sơ đã khép (đơn Hoàn tất), điểm đánh giá trung bình của khách, số thám tử
const STAT_AUTO = ["closed", "rating", "team"];
/* Điểm đánh giá chỉ lấy từ khách: trung bình số sao khách gửi qua link đánh giá sau buổi chụp (không nhập tay) */
const avgStars = rv => rv.length ? Math.round(rv.reduce((s, b) => s + b.review.stars, 0) / rv.length * 10) / 10 : null;
function ratingsByPhotographer(bookings) {
  const by = {}; for (const b of bookings) if (b.review && b.review.stars && b.photographerId) (by[b.photographerId] = by[b.photographerId] || []).push(b);
  return Object.fromEntries(Object.entries(by).map(([id, rv]) => [id, { rating: avgStars(rv), reviews: rv.length }]));
}
/* Đánh giá kiểu sàn TMĐT: sao + thẻ khen + bình luận + ảnh, hiện công khai cho khách khác xem */
const REVIEW_TAGS = ["Ảnh đẹp", "Thợ chụp có tâm", "Tạo dáng nhiệt tình", "Đúng giờ", "Trả ảnh nhanh", "Giá hợp lý", "Sẽ quay lại"];
const MAX_REVIEW_PHOTOS = 5;
// "Nguyễn Văn An" → "N***n" (khách chọn ẩn tên)
const maskName = n => { const s = String(n || "").trim(); return s.length < 2 ? "K***h" : s[0] + "***" + s[s.length - 1]; };
function publicReviews(bookings, limit = 300) {
  return bookings.filter(b => b.review && b.review.stars && !b.review.hidden)
    .sort((a, b) => String(b.review.at).localeCompare(String(a.review.at))).slice(0, limit)
    .map(b => { const r = b.review, name = r.name || (b.customer && b.customer.name) || "Khách";
      return { name: r.anonymous ? maskName(name) : name, stars: r.stars, text: r.text || "", tags: r.tags || [], photos: r.photos || [], at: r.at,
        service: b.serviceName, photographer: String(b.photographerName || "").replace(/ \(team xếp\)$/, ""), photographerId: b.photographerId,
        ...(r.reply && r.reply.text && { reply: r.reply }) }; });
}
function liveStats(site, bookings) {
  const rv = bookings.filter(b => b.review && b.review.stars);
  return { closed: bookings.filter(b => b.status === "done").length, team: (site.photographers || []).length,
    rating: avgStars(rv), reviews: rv.length };
}
// Dịch vụ đi kèm của thám tử (dữ liệu cũ chưa tách thì dùng danh sách chung)
const phAddons = (site, p) => p.addons || site.addons || [];
// Chụp thêm buổi tối (nối tiếp buổi chiều / cả ngày). Giá 0 = không nhận. Chưa cài: mặc định đến 20:00, 500.000đ
const eveningOf = site => Object.assign({ end: "20:00", price: 500000 }, site && site.evening);
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
const toMin = t => { const [h, m] = t.split(":").map(Number); return h * 60 + m; };
function validateShifts(s) {
  s = s && typeof s === "object" ? s : DEFAULT_SHIFTS;
  const one = (x, def, label) => {
    x = x && typeof x === "object" ? x : def;
    const start = String(x.start || def.start), end = String(x.end || def.end);
    if (!HHMM.test(start) || !HHMM.test(end)) throw new Invalid(`Giờ ${label} không hợp lệ`);
    if (toMin(end) <= toMin(start)) throw new Invalid(`Giờ kết thúc ${label} phải sau giờ bắt đầu`);
    return { start, end };
  };
  const morning = one(s.morning, DEFAULT_SHIFTS.morning, "buổi sáng"), afternoon = one(s.afternoon, DEFAULT_SHIFTS.afternoon, "buổi chiều");
  if (toMin(afternoon.start) < toMin(morning.end)) throw new Invalid("Buổi chiều phải bắt đầu sau khi buổi sáng kết thúc");
  return { morning, afternoon };
}
// Quy đổi khung giờ cũ (["07:00","08:00",…]) sang buổi: sáng = giờ đầu → hết giờ cuối trước trưa; chiều = giờ đầu sau trưa → hết giờ cuối
function shiftsFromSlots(slots) {
  const toT = m => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
  const ms = (Array.isArray(slots) ? slots : []).filter(t => HHMM.test(t)).map(toMin).sort((a, b) => a - b);
  const am = ms.filter(m => m < 720), pm = ms.filter(m => m >= 720);
  if (!am.length || !pm.length) return DEFAULT_SHIFTS;
  const out = { morning: { start: toT(am[0]), end: toT(Math.min(am[am.length - 1] + 60, pm[0])) }, afternoon: { start: toT(pm[0]), end: toT(Math.min(pm[pm.length - 1] + 60, 1439)) } };
  try { return validateShifts(out); } catch { return DEFAULT_SHIFTS; }
}
// Khoảng giờ của một buổi (phút trong ngày)
function shiftRange(shifts, id) {
  const s = shifts || DEFAULT_SHIFTS;
  if (id === "full") return [toMin(s.morning.start), toMin(s.afternoon.end)];
  return [toMin(s[id].start), toMin(s[id].end)];
}
// Đơn chiếm những nửa buổi nào. Đơn cũ (giờ "09:00") được quy đổi theo giờ bắt đầu + thời lượng.
function halvesOf(b, shifts) {
  if (b.time === "full") return ["morning", "afternoon"];
  if (b.time === "morning" || b.time === "afternoon") return [b.time];
  if (!HHMM.test(b.time || "")) return ["morning", "afternoon"];
  const noon = toMin((shifts || DEFAULT_SHIFTS).morning.end), start = toMin(b.time), end = start + (b.minutes || 60), out = [];
  if (start < noon) out.push("morning");
  if (end > noon || start >= noon) out.push("afternoon");
  return out;
}

/* ---------------- Tính giá phía server (không tin giá từ trình duyệt) ---------------- */
const pad = n => String(n).padStart(2, "0");
const todayKey = () => { const d = new Date(); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
const dayDiff = (a, b) => Math.round((Date.parse(a + "T00:00:00Z") - Date.parse(b + "T00:00:00Z")) / 86400000);
function priceBooking(site, b) {
  const s = site.services.find(x => x.id === b.serviceId); if (!s) throw new Invalid("Gói chụp không tồn tại");
  const z = site.zones.find(x => x.id === b.zoneId); if (!z) throw new Invalid("Địa điểm không hợp lệ");
  let p = null;
  if (b.photographerId !== "any") { p = site.photographers.find(x => x.id === b.photographerId); if (!p || !p.services.includes(s.id)) throw new Invalid("Thám tử không nhận gói này"); }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(b.date || "")) throw new Invalid("Ngày không hợp lệ");
  const ahead = dayDiff(b.date, todayKey());
  if (ahead < (z.leadDays || 0) || ahead > site.bookingWindowDays) throw new Invalid("Ngày chụp nằm ngoài thời gian nhận lịch");
  if (!SHIFT_IDS.includes(b.time)) throw new Invalid("Buổi chụp không hợp lệ");
  if (z.fullDay && b.time !== "full") throw new Invalid("Chụp đi tỉnh chỉ nhận lịch cả ngày");
  if (p && !p.workDays.includes(new Date(b.date + "T00:00:00").getDay())) throw new Invalid("Thám tử nghỉ ngày này");
  // Giá gói theo buổi: cả ngày dùng giá cả ngày (nếu có), nửa ngày dùng giá thường
  const full = b.time === "full" && s.priceFull > 0, base = full ? s.priceFull : s.price;
  const lines = []; let total = base; lines.push([s.priceFull > 0 ? (full ? "Giá gói · cả ngày" : "Giá gói · nửa ngày") : "Giá gói", base]);
  if (p && p.surcharge) { total += p.surcharge; lines.push(["Phụ phí chọn thám tử", p.surcharge]); }
  // Staff take care chọn đích danh: cộng giá của staff đó (để team sắp xếp: không tính)
  const stPick = b.staffId && b.staffId !== "any" ? (site.staff || []).find(x => x.id === b.staffId) : null;
  if (b.staffId && b.staffId !== "any" && !stPick) throw new Invalid("Staff không tồn tại");
  if (stPick && stPick.price) { total += stPick.price; lines.push(["Staff take care · " + stPick.name, stPick.price]); }
  // Chụp thêm buổi tối: chỉ khi chụp cả ngày hoặc buổi chiều
  const ev = eveningOf(site), evening = !!b.evening;
  if (evening) {
    if (!(ev.price > 0)) throw new Invalid("Hiện team chưa nhận chụp buổi tối");
    if (b.time === "morning") throw new Invalid("Buổi tối chỉ nhận khi chụp cả ngày hoặc buổi chiều");
    total += ev.price; lines.push([`Chụp thêm buổi tối đến ${ev.end}`, ev.price]);
  }
  if (z.fee && !z.contact) { total += z.fee; lines.push(["Phí đi tỉnh · " + z.short, z.fee]); } // "Liên hệ team": thám tử tự báo giá qua inbox
  const nights = z.perNight && !z.quote && !z.contact ? int(b.nights || 0, "Số đêm", 0, 10) : 0;
  if (nights) { total += z.perNight * nights; lines.push([`Lưu trú × ${nights} đêm`, z.perNight * nights]); }
  let minutes = 0; // gói không còn thời lượng; chỉ dịch vụ "thêm phút" mới kéo dài buổi chụp
  const pick = (bag, list, label) => { const out = {}; for (const [id, q] of Object.entries(bag || {})) { const it = list.find(x => x.id === id); if (!it) throw new Invalid(`${label} không tồn tại`); const n = int(q, "Số lượng", 0, it.max || 10); if (n) { out[id] = n; total += it.price * n; lines.push([`${it.name} × ${n}`, it.price * n]); if (it.extraMinutes) minutes += it.extraMinutes * n; } } return out; };
  if (!p && Object.values(b.addons || {}).some(n => Number(n) > 0)) throw new Invalid("Chọn thám tử để thêm dịch vụ đi kèm");
  const addons = pick(b.addons, p ? phAddons(site, p) : [], "Dịch vụ"), products = pick(b.products, site.products, "Sản phẩm");
  if (b.time !== "full") { const [st, en] = shiftRange(site.shifts, b.time); if (minutes > en - st) throw new Invalid(`Buổi chụp cần ${Math.ceil(minutes / 60)} tiếng, dài hơn nửa buổi. Chọn “Cả ngày”.`); }
  const deposit = Math.round(total * site.studio.depositPercent / 100 / 1000) * 1000;
  return { service: s, zone: z, photographer: p, evening, eveningEnd: evening ? ev.end : "", nights, addons, products, lines, total, deposit, minutes, needsQuote: !!(z.quote || z.contact) };
}

/* ---------------- Lịch bận theo đơn thật ----------------
   Đơn chưa hủy khóa buổi (sáng/chiều) của thám tử được giao; "Cả ngày" khóa cả hai.
   Đơn đi tỉnh (zone.fullDay) khóa trọn ngày + số đêm lưu trú. */
const addDaysKey = (k, n) => { const d = new Date(k + "T00:00:00Z"); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
function busyMap(bookings, shifts, fromKey = todayKey(), blocks = {}) {
  const map = {};
  const mark = (date, pid, t) => {
    if (date < fromKey) return;
    const day = (map[date] ||= {});
    if (t === "day") day[pid] = "day";
    else if (day[pid] !== "day") (day[pid] ||= new Set()).add(t);
  };
  for (const b of bookings) {
    if (b.status === "cancelled") continue;
    const who = [b.photographerId, b.staffId].filter(id => id && id !== "any");
    for (const id of who) {
      if (b.fullDay) for (let i = 0; i <= (b.nights || 0); i++) mark(addDaysKey(b.date, i), id, "day");
      else for (const h of halvesOf(b, shifts)) mark(b.date, id, h);
    }
  }
  // Ngày admin tích "bận": "day" khóa cả ngày, "morning"/"afternoon" khóa nửa buổi
  for (const [pid, days] of Object.entries(blocks || {})) for (const [date, v] of Object.entries(days || {})) mark(date, pid, v);
  return map;
}
const BLOCK_VALUES = ["day", "morning", "afternoon"];
const readBlocks = () => readJSON(FILES.blocks, {});
function isFree(map, pid, date, shift, fullDay, nights) {
  if (fullDay) { for (let i = 0; i <= nights; i++) if (map[addDaysKey(date, i)]?.[pid]) return false; return true; }
  const e = map[date]?.[pid]; if (e === "day") return false;
  const need = shift === "full" ? ["morning", "afternoon"] : [shift];
  return !need.some(h => e && e.has(h));
}
const serializeBusy = map => Object.fromEntries(Object.entries(map).map(([d, ps]) => [d, Object.fromEntries(Object.entries(ps).map(([p, v]) => [p, v === "day" ? "day" : [...v].sort()]))]));
// Khóa tuần tự: kiểm tra trùng + ghi đơn không bị chen ngang
let bookingLock = Promise.resolve();
function withBookingLock(fn) { const run = bookingLock.then(fn, fn); bookingLock = run.catch(() => {}); return run; }

/* ---------------- Mật khẩu & phiên ---------------- */
const hashPassword = (pw, salt = crypto.randomBytes(16).toString("hex")) => ({ salt, hash: crypto.scryptSync(pw, salt, 64, { N: 16384, r: 8, p: 1 }).toString("hex") });
function verifyPassword(pw, rec) { const h = crypto.scryptSync(pw, rec.salt, 64, { N: 16384, r: 8, p: 1 }); const ref = Buffer.from(rec.hash, "hex"); return ref.length === h.length && crypto.timingSafeEqual(ref, h); }
const sessions = new Map(); // token -> { user, expires }
const loginFails = new Map(); // ip -> { count, until }
let setupToken = null;

function getSession(req) {
  const m = /(?:^|;\s*)mg_admin=([a-f0-9]{64})/.exec(req.headers.cookie || ""); if (!m) return null;
  const s = sessions.get(m[1]); if (!s) return null;
  if (s.expires < Date.now()) { sessions.delete(m[1]); return null; }
  return { token: m[1], ...s };
}
function sessionCookie(req, token, maxAge) {
  const secure = req.socket.encrypted || req.headers["x-forwarded-proto"] === "https" ? "; Secure" : "";
  return `mg_admin=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAge}${secure}`;
}
// TRUST_PROXY=1 khi chạy sau reverse proxy (Caddy/Nginx): lấy IP khách ở cuối X-Forwarded-For
// (mục do chính proxy thêm vào, khách không giả được). Chỉ bật khi cổng server KHÔNG mở thẳng ra mạng.
const TRUST_PROXY = process.env.TRUST_PROXY === "1";
const clientIp = req => {
  if (TRUST_PROXY) { const xff = String(req.headers["x-forwarded-for"] || "").split(",").map(s => s.trim()).filter(Boolean); if (xff.length) return xff[xff.length - 1]; }
  return req.socket.remoteAddress || "?";
};
function tooManyFails(ip) { const f = loginFails.get(ip); return f && f.count >= 5 && f.until > Date.now(); }
function noteFail(ip) { const f = loginFails.get(ip); const now = Date.now(); if (!f || f.until < now) loginFails.set(ip, { count: 1, until: now + 15 * 60000 }); else f.count++; }

/* ---------------- Thông báo có đơn (Telegram + app điện thoại) ---------------- */
const notifier = require("./notify")({ file: FILES.notify, readJSON, writeJSON });
const SHIFT_VN = { full: "Cả ngày", morning: "Buổi sáng", afternoon: "Buổi chiều" };
const shiftVN = b => (SHIFT_VN[b.time] || b.time) + (b.evening ? ` + tối đến ${b.eveningEnd || "20:00"}` : "");
const vnd = n => (Number(n) || 0).toLocaleString("vi-VN") + "đ";
const dmy = k => String(k || "").split("-").reverse().join("/");
async function notifySubject() { const st = (await readJSON(FILES.site, {})).studio || {}; return st.email ? "mailto:" + st.email : "mailto:admin@example.com"; }
// Đã cọc = admin để Đã cọc / Hoàn tất, hoá đơn ghi đã thanh toán đủ, hoặc SePay báo nhận đủ tiền cọc
const isDeposited = b => b.status === "deposited" || b.status === "done" || !!b.paidAll || (b.deposit > 0 && paidOf(b) >= b.deposit);
const depositLine = b => b.paidAll ? "✅ Đã thanh toán đủ" : isDeposited(b) ? `✅ ĐÃ CỌC ${vnd(paidOf(b) || b.deposit)} · còn ${vnd(Math.max(0, b.total - (paidOf(b) || b.deposit)))}` : "⏳ Chưa cọc";
function notifyBooking(bk) {
  const lines = [
    `📸 ĐƠN ĐẶT LỊCH MỚI · ${bk.code}`,
    `Khách: ${bk.customer.name} · ${bk.customer.phone}${bk.customer.instagram ? " · IG @" + bk.customer.instagram : ""}`,
    `Gói: ${bk.serviceName}`,
    `Ngày: ${dmy(bk.date)} · ${shiftVN(bk)}`,
    `Thám tử: ${bk.photographerName}${bk.staffName ? ` · Staff: ${bk.staffName}` : ""}`,
    `Nơi chụp: ${bk.zoneName} · ${bk.address}`,
    `Tổng: ${vnd(bk.total)} · Cọc: ${vnd(bk.deposit)}`,
    depositLine(bk),
    bk.customer.note ? `Ghi chú: ${bk.customer.note}` : "",
  ].filter(Boolean);
  notifySubject().then(sub => notifier.send({ title: `Đơn mới ${bk.code}`, body: `${bk.customer.name} · ${bk.serviceName} · ${dmy(bk.date)} ${SHIFT_VN[bk.time] || ""}`, url: "/admin.html#bookings", tag: bk.code, text: lines.join("\n") }, sub));
}
/* Bot Telegram: xem lịch khách đã đặt bằng lệnh. Chỉ chat có trong danh sách nhận báo mới xem được. */
const STATUS_VN = { new: "Mới", confirmed: "Đã xác nhận", deposited: "Đã cọc", paid: "Đã thanh toán đủ", done: "Hoàn tất", cancelled: "Đã hủy" };
const placeOf = b => [b.zoneName, b.address].filter(Boolean).join(" · ") || "—";
// Đơn đặt lịch + lịch từ hoá đơn tự làm (bỏ đơn đã hủy)
// Lưu / cập nhật lịch từ hoá đơn tự làm (app Làm hoá đơn hoặc file hoá đơn gửi cho bot). Không có ngày chụp → gỡ khỏi lịch.
// Chưa có ngày chụp vẫn lưu (date = "") để hiện trong Đơn đặt lịch; lịch bot và nhắc lịch tự bỏ qua đơn chưa có ngày
async function saveInvoiceSchedule(v, by, savedAt) {
  const t = (x, n) => clean(String(x ?? ""), n), m = x => Math.max(0, Math.min(1e11, Math.round(Number(x) || 0)));
  const code = t(v.code, 40), name = t(v.name, 80) || "(chưa có tên)";
  if (!/^MG-[A-Z0-9-]{4,30}$/i.test(code)) return false;
  return withBookingLock(async () => {
    const list = await readJSON(FILES.invoices, []), i = list.findIndex(x => x.code === code);
    const date = /^\d{4}-\d{2}-\d{2}$/.test(String(v.dateISO || "")) ? v.dateISO : "";
    const made = Number(savedAt) > 0 && Number(savedAt) < Date.now() ? new Date(Number(savedAt)) : new Date();
    const old = i >= 0 ? list[i] : null, auto = v.paid || v.paidAll ? "deposited" : "new";
    const entry = { code, manual: true, status: old && old.statusByAdmin && !(auto === "deposited" && old.status === "new") ? old.status : auto, statusByAdmin: !!(old && old.statusByAdmin), paidAll: !!v.paidAll, date, time: t(v.time, 60) || "—", evening: false,
      customer: { name, phone: t(v.phone, 30), instagram: t(v.ig, 40).replace(/^@/, "") }, serviceName: t(v.pkg, 80) || "—", photographerName: t(v.ph, 60) || "—", staffName: t(v.staff, 60),
      zoneName: t(v.place, 120), address: "", lines: (Array.isArray(v.items) ? v.items : []).slice(0, 30).map(it => [`${t(it && it.n, 80)}${m(it && it.q) > 1 ? " × " + m(it.q) : ""}`, m(it && it.sum)]),
      total: m(v.total), deposit: m(v.dep), invoiceNote: t(v.note, 300), adminNote: old ? old.adminNote || "" : "", by: t(by, 40), createdAt: old ? old.createdAt : made.toISOString(), updatedAt: new Date().toISOString() };
    if (i >= 0) list[i] = entry; else list.push(entry);
    await writeJSON(FILES.invoices, list); return true;
  });
}
// Đọc dữ liệu hồ sơ nhúng trong file PNG hoá đơn (khối tEXt "mg-invoice" do app Làm hoá đơn ghi)
function pngInvoiceData(buf) {
  if (!buf || buf.length < 20 || buf.readUInt32BE(0) !== 0x89504e47) return null;
  for (let o = 8; o + 12 <= buf.length;) {
    const len = buf.readUInt32BE(o), type = buf.toString("latin1", o + 4, o + 8);
    if (o + 12 + len > buf.length) break;
    if (type === "tEXt") { const d = buf.subarray(o + 8, o + 8 + len), z = d.indexOf(0);
      if (z > 0 && d.toString("latin1", 0, z) === "mg-invoice") { try { const j = JSON.parse(Buffer.from(d.toString("latin1", z + 1), "base64").toString("utf8")); return j && typeof j === "object" ? j : null; } catch { return null; } } }
    if (type === "IEND") break; o += 12 + len;
  }
  return null;
}
// Bot nhận ảnh / file hoá đơn
async function botFile(m, allowed, chatId, download) {
  if (!allowed) return `Chat này chưa được phép lưu lịch.\nChat ID của bạn: ${chatId}\nNhờ admin thêm ID này ở Admin → Thông báo → Telegram.`;
  const doc = m.document, label = [m.caption, doc && doc.file_name].filter(Boolean).join(" ");
  const codeHit = (/MG-?\d{6}-?[A-Z0-9]{4}/i.exec(label) || [])[0];
  const HOW = "Cách gửi: bấm 📎 → Document (Tài liệu) → chọn file PNG tải từ app. Trên máy tính có thể kéo file vào rồi bỏ tick \u201cNén ảnh\u201d.";
  const isPng = doc && (/png$/i.test(doc.mime_type || "") || /\.png$/i.test(doc.file_name || ""));
  if (isPng) {
    const v = pngInvoiceData(await download(doc.file_id));
    if (v) {
      const ok = await saveInvoiceSchedule(v, "Telegram");
      if (!ok) return "Hoá đơn này thiếu mã hồ sơ MG-… nên chưa lưu được.";
      const b = (await readJSON(FILES.invoices, [])).find(x => x.code === clean(String(v.code), 40));
      if (!b.date) return `🧾 Đã lưu hoá đơn ${b.code} vào Admin → Đơn đặt lịch, nhưng chưa có ngày chụp nên chưa vào lịch. Thêm ngày chụp trong app Làm hoá đơn rồi lưu lại.`;
      return `✅ Đã lưu lịch từ file hoá đơn\n\n${dayTitle(b.date)}\n${bookingLine(b)}\n\nXem lại: /don ${b.code} · cũng đã hiện trong Admin → Đơn đặt lịch.`;
    }
  }
  if (codeHit) { // có mã MG-… trong chú thích / tên file → tìm lịch đã lưu
    const q = codeHit.toUpperCase().replace(/[^A-Z0-9]/g, "");
    const b = (await allSchedule()).find(x => x.code.replace(/-/g, "") === q);
    if (b) return `📌 Hồ sơ ${b.code} đã có trong lịch:\n\n${dayTitle(b.date)}\n${bookingLine(b)}`;
  }
  if (isPng) return `File này không có dữ liệu hồ sơ${codeHit ? " " + codeHit.toUpperCase() : ""}, thường do tải từ app trước bản cập nhật.\nMở hồ sơ trong app Làm hoá đơn, bấm \u201cTải hoá đơn về máy\u201d để tải lại, rồi gửi file mới cho bot.\n\n${HOW}`;
  if (doc) return `Bot chỉ đọc được file hoá đơn PNG tải từ app Làm hoá đơn.\n\n${HOW}`;
  return `Ảnh gửi kiểu thường (Photo) bị Telegram nén nên mất dữ liệu hoá đơn.\n\n${HOW}`;
}
async function allSchedule() { return [...await readJSON(FILES.bookings, []), ...await readJSON(FILES.invoices, [])].filter(b => b.status !== "cancelled" && b.date); }
const WEEKDAY_VN = ["Chủ nhật", "Thứ 2", "Thứ 3", "Thứ 4", "Thứ 5", "Thứ 6", "Thứ 7"];
// Ngày theo giờ Việt Nam (máy chủ/Docker có thể chạy giờ UTC)
const vnKey = (offsetDays = 0) => { const d = new Date(Date.now() + 7 * 3600000 + offsetDays * 86400000); return d.toISOString().slice(0, 10); };
const dayTitle = k => { const d = new Date(k + "T00:00:00Z"); return `📅 ${WEEKDAY_VN[d.getUTCDay()]}, ${dmy(k)}`; };
const SHIFT_ORDER = { morning: 0, full: 1, afternoon: 2 };
const bookingLine = b => `• ${shiftVN(b)} · ${b.customer.name} ${b.customer.phone}\n   ${b.serviceName} · ${b.photographerName}${b.staffName ? " + " + b.staffName : ""}\n   📍 ${placeOf(b)}\n   ${b.code}${b.manual ? " 🧾" : ""} · ${b.paidAll ? "Đã thanh toán đủ" : STATUS_VN[b.status] || b.status} · Tổng ${vnd(b.total)}${b.paidAll || ["deposited", "done"].includes(b.status) ? "" : (isDeposited(b) ? " · Đã cọc " : " · Chưa cọc ") + vnd(b.deposit)}`;
function listByDay(list, empty) {
  if (!list.length) return empty;
  const by = {}; for (const b of list) (by[b.date] ||= []).push(b);
  return Object.keys(by).sort().map(k => dayTitle(k) + "\n" + by[k].sort((a, c) => (SHIFT_ORDER[a.time] ?? 9) - (SHIFT_ORDER[c.time] ?? 9)).map(bookingLine).join("\n")).join("\n\n");
}
const BOT_HELP = "Mori Graphy · xem lịch khách đặt\n\n/homnay  lịch hôm nay\n/mai  lịch ngày mai\n/tuan  lịch 7 ngày tới\n/lich  lịch sắp tới (chỉ đơn đã cọc)\n/ranh 20/12  ai rảnh ngày đó (hoặc /ranh mai, /ranh t7)\n  · hỏi thường cũng được: \u201cngày 20/12 có ai trống không\u201d\n/moi  đơn mới chưa xác nhận\n/don MG-261129-ABCD  chi tiết 1 đơn";
/* ---------- Ai rảnh ngày nào (thám tử + staff) ----------
   Bận = đơn khách đặt được giao + ngày admin tích bận (Lịch bận thám tử) + đơn tự làm có ghi tên người đó + ngày nghỉ (không có trong ngày làm). */
const noAccent = t => String(t || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/đ/g, "d").replace(/Đ/g, "D").toLowerCase();
// Đọc ngày trong câu: 20/12, 20-12-2026, hôm nay, mai, mốt / ngày kia, thứ 2…7, t7, cn, chủ nhật
function parseAskDate(text) {
  const t = noAccent(text), today = vnKey(0), [ty] = today.split("-").map(Number);
  const m = /(\d{1,2})\s*[\/.-]\s*(\d{1,2})(?:\s*[\/.-]\s*(\d{2,4}))?/.exec(t);
  if (m) {
    const d = +m[1], mo = +m[2]; let y = m[3] ? +m[3] : ty; if (y < 100) y += 2000;
    if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
    let k = `${y}-${String(mo).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
    if (!m[3] && k < vnKey(-30)) k = `${y + 1}${k.slice(4)}`; // 05/01 hỏi vào tháng 12 → năm sau
    const chk = new Date(k + "T00:00:00Z"); if (chk.getUTCDate() !== d) return null;
    return k;
  }
  const w = /(?:\bthu\s*|\bt)([2-7])\b|\b(cn|chu nhat)\b/.exec(t); // thứ trong tuần: lần gần nhất tính từ hôm nay
  if (w) { const want = w[2] ? 0 : (+w[1] - 1) % 7, now = new Date(today + "T00:00:00Z").getUTCDay(); return vnKey((want - now + 7) % 7); }
  if (/ngay kia|\bmot\b/.test(t)) return vnKey(2);
  if (/\bmai\b|ngay mai/.test(t)) return vnKey(1);
  if (/hom nay|homnay|bay gio|\bgio\b/.test(t)) return today;
  return null;
}
function halvesFromText(t) { // giờ tự gõ của đơn tự làm → buổi
  const s = noAccent(t);
  if (/ca ngay|full/.test(s)) return ["morning", "afternoon"];
  const am = /sang/.test(s), pm = /chieu|toi/.test(s);
  if (am || pm) return [am && "morning", pm && "afternoon"].filter(Boolean);
  const h = /(\d{1,2})\s*(?:h|:)/.exec(s); if (h) return [+h[1] < 12 ? "morning" : "afternoon"];
  return ["morning", "afternoon"];
}
async function whoIsFree(date) {
  const site = await readJSON(FILES.site, {}), bookings = await readJSON(FILES.bookings, []), own = await readJSON(FILES.invoices, []), blocks = await readBlocks();
  const shifts = site.shifts || DEFAULT_SHIFTS, dow = new Date(date + "T00:00:00Z").getUTCDay();
  const HALF = { morning: "sáng", afternoon: "chiều" };
  const hm = h => `${HALF[h]} ${(shifts[h] || {}).start || ""}–${(shifts[h] || {}).end || ""}`;
  const row = p => {
    const why = { morning: [], afternoon: [] }, add = (hs, r) => { for (const h of hs) if (!why[h].includes(r)) why[h].push(r); };
    for (const b of bookings) {
      if (b.status === "cancelled" || ![b.photographerId, b.staffId].includes(p.id)) continue;
      if (b.fullDay) { if (date >= b.date && date <= addDaysKey(b.date, b.nights || 0)) add(["morning", "afternoon"], `đơn ${b.code}`); }
      else if (b.date === date) add(halvesOf(b, shifts), `đơn ${b.code}`);
    }
    const bl = (blocks[p.id] || {})[date]; if (bl) add(bl === "day" ? ["morning", "afternoon"] : [bl], "tích bận");
    const nm = noAccent(p.name);
    for (const b of own) if (b.status !== "cancelled" && b.date === date && [b.photographerName, b.staffName].some(x => x && noAccent(x).trim() && (noAccent(x).includes(nm) || nm.includes(noAccent(x).trim()))))
      add(halvesFromText(b.time), `đơn tự làm ${b.code}`);
    if (Array.isArray(p.workDays) && p.workDays.length && !p.workDays.includes(dow)) return `💤 ${p.name}: nghỉ (không làm ${WEEKDAY_VN[dow]})`;
    const busy = ["morning", "afternoon"].filter(h => why[h].length);
    if (!busy.length) return `✅ ${p.name}: rảnh cả ngày`;
    const detail = busy.map(h => `${HALF[h]}: ${why[h].join(", ")}`).join(" · ");
    if (busy.length === 2) return `❌ ${p.name}: bận cả ngày (${detail})`;
    const freeH = busy[0] === "morning" ? "afternoon" : "morning";
    return `🌓 ${p.name}: rảnh ${hm(freeH)} (bận ${detail})`;
  };
  const ph = site.photographers || [], st = site.staff || [];
  const free = ph.filter(p => row(p).startsWith("✅")).length;
  return [`🔎 ${dayTitle(date).slice(3)} · ai rảnh?`, "",
    ph.length ? "Thám tử:\n" + ph.map(row).join("\n") : "Chưa có thám tử nào trong Admin.",
    st.length ? "\nStaff take care:\n" + st.map(row).join("\n") : "",
    `\n${free ? `→ ${free}/${ph.length} thám tử rảnh cả ngày.` : "→ Không thám tử nào rảnh cả ngày."} Xem đơn ngày này: /don hoặc /lich`].filter(Boolean).join("\n");
}

async function botReply(text, allowed, chatId) {
  const words = String(text).trim().split(/\s+/), cmd = (words[0] || "").toLowerCase().replace(/@\w+$/, "").replace(/^\//, "");
  if (!allowed) return `Chat này chưa được phép xem lịch.\nChat ID của bạn: ${chatId}\nNhờ admin thêm ID này ở Admin → Thông báo → Telegram.`;
  const all = await allSchedule();
  const today = vnKey(0);
  // Hỏi thường: "ngày 20/12 có ai trống không", "mai ai rảnh", "t7 còn ai trống"
  if (!String(text).trim().startsWith("/") && (/\branh\b/.test(noAccent(text)) || (/\btrong\b/.test(noAccent(text)) && /\bai\b/.test(noAccent(text))))) {
    return whoIsFree(parseAskDate(text) || today); // không nói ngày → hôm nay
  }
  const range = (from, to) => all.filter(b => b.date >= from && b.date <= to);
  switch (cmd) {
    case "start": case "help": case "menu": case "trogiup": return BOT_HELP;
    case "homnay": case "today": return listByDay(range(today, today), `Hôm nay (${dmy(today)}) chưa có lịch chụp nào.`);
    case "mai": case "tomorrow": { const t = vnKey(1); return listByDay(range(t, t), `Ngày mai (${dmy(t)}) chưa có lịch chụp nào.`); }
    case "tuan": case "week": return listByDay(range(today, vnKey(6)), "7 ngày tới chưa có lịch chụp nào.");
    case "lich": case "sap": case "saptoi": {
      const up = range(today, "9999-12-31").filter(isDeposited); const shown = up.slice().sort((a, c) => a.date.localeCompare(c.date)).slice(0, 40);
      return listByDay(shown, "Chưa có đơn đã cọc nào sắp tới.") + (up.length > shown.length ? `\n\n… còn ${up.length - shown.length} đơn nữa, xem trong trang admin.` : "");
    }
    case "moi": case "new": {
      const fresh = all.filter(b => b.status === "new").sort((a, c) => a.date.localeCompare(c.date));
      return fresh.length ? `🆕 ${fresh.length} đơn mới chưa xác nhận\n\n` + listByDay(fresh, "") : "Không có đơn mới nào đang chờ xác nhận. 👍";
    }
    case "don": case "order": {
      const q = (words[1] || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
      if (!q) return "Gõ kèm mã đơn, ví dụ: /don MG-261129-ABCD";
      const b = [...await readJSON(FILES.bookings, []), ...await readJSON(FILES.invoices, [])].find(x => x.code.replace(/-/g, "") === q || x.code.replace(/-/g, "").endsWith(q));
      if (!b) return `Không tìm thấy đơn ${words[1]}.`;
      const paid = (b.payments || []).reduce((s, p) => s + p.amount, 0);
      return [`📄 ${b.code} · ${STATUS_VN[b.status] || b.status}`, `Khách: ${b.customer.name} · ${b.customer.phone}${b.customer.instagram ? " · IG @" + b.customer.instagram : ""}${b.customer.email ? " · " + b.customer.email : ""}`,
        `Ngày: ${b.date ? dayTitle(b.date).slice(3) : "chưa có"} · ${shiftVN(b)}`, `Gói: ${b.serviceName}`, `Thám tử: ${b.photographerName}${b.staffName ? " · Staff: " + b.staffName : ""}`,
        `Nơi chụp: ${placeOf(b)}`, ...(b.lines || []).map(([k, v]) => `  ${k}: ${vnd(v)}`), `Tổng: ${vnd(b.total)} · Cọc: ${vnd(b.deposit)}${paid ? ` · Đã nhận: ${vnd(paid)}` : ""}`,
        b.customer.note ? `Ghi chú khách: ${b.customer.note}` : "", b.invoiceNote ? `Ghi chú hoá đơn: ${b.invoiceNote}` : "", b.adminNote ? `Ghi chú nội bộ: ${b.adminNote}` : ""].filter(Boolean).join("\n");
    }
    case "ranh": case "free": {
      const d = parseAskDate(words.slice(1).join(" ") || "hôm nay");
      return d ? whoIsFree(d) : "Chưa hiểu ngày. Ví dụ: /ranh 20/12 · /ranh mai · /ranh t7 · /ranh cn";
    }
    default: return "Mình chưa hiểu lệnh này.\n\n" + BOT_HELP;
  }
}

/* Nhắc lịch chụp tự động (Telegram + thông báo điện thoại), giờ Việt Nam:
   • 20:00 hôm trước: "Ngày mai chụp"   • 06:30 ngày chụp: "Hôm nay chụp"
   Mỗi đơn mỗi mốc chỉ nhắc 1 lần (ghi vào data/reminders.json). Server tắt lúc đến giờ → bật lại vẫn nhắc bù. */
const REMIND_STAGES = [
  { id: "d1", day: 1, at: 20 * 60, head: "⏰ NHẮC LỊCH · NGÀY MAI CHỤP" },
  { id: "d0", day: 0, at: 6 * 60 + 30, head: "📸 NHẮC LỊCH · HÔM NAY CHỤP" },
];
let remindBusy = false, remindRetryAt = 0;
async function remindTick() {
  if (remindBusy || Date.now() < remindRetryAt) return; remindBusy = true;
  try {
    const vn = new Date(Date.now() + 7 * 3600000), mins = vn.getUTCHours() * 60 + vn.getUTCMinutes();
    const due = REMIND_STAGES.filter(st => mins >= st.at);
    if (!due.length) return;
    const all = (await allSchedule()).filter(b => b.status !== "done");
    const sent = await readJSON(FILES.reminders, {}); let changed = false, failed = false;
    for (const st of due) {
      const day = vnKey(st.day);
      for (const b of all.filter(x => x.date === day).sort((a, c) => (SHIFT_ORDER[a.time] ?? 9) - (SHIFT_ORDER[c.time] ?? 9))) {
        const key = `${b.code}|${st.id}|${b.date}`; if (sent[key]) continue;
        const paid = (b.payments || []).reduce((t, x) => t + (Number(x.amount) || 0), 0);
        const money = b.paidAll ? "Đã thanh toán đủ" : `Tổng ${vnd(b.total)}${paid || b.status === "deposited" ? ` · đã cọc ${vnd(paid || b.deposit)} · còn ${vnd(Math.max(0, b.total - (paid || b.deposit)))}` : ` · CHƯA CỌC (${vnd(b.deposit)})`}`;
        const text = [st.head, `${dayTitle(b.date)} · ${shiftVN(b)}`,
          `Khách: ${b.customer.name}${b.customer.phone ? " · " + b.customer.phone : ""}${b.customer.instagram ? " · IG @" + b.customer.instagram : ""}`,
          `Gói: ${b.serviceName}`, `Thám tử: ${b.photographerName}${b.staffName ? " · Staff: " + b.staffName : ""}`, `📍 ${placeOf(b)}`,
          money, `${b.code}${b.manual ? " 🧾" : ""} · ${STATUS_VN[b.status] || b.status}`,
          b.customer.note ? `Ghi chú khách: ${b.customer.note}` : "", b.invoiceNote ? `Ghi chú hoá đơn: ${b.invoiceNote}` : "", b.adminNote ? `Ghi chú nội bộ: ${b.adminNote}` : ""].filter(Boolean).join("\n");
        const r = await notifier.send({ title: `${st.day ? "Mai chụp" : "Hôm nay chụp"} · ${b.customer.name}`, body: `${shiftVN(b)} · ${placeOf(b)}`, url: "/admin.html#bookings", tag: "nhac-" + b.code + st.id, text }, await notifySubject());
        if (r && (r.telegram || r.push)) { sent[key] = new Date().toISOString(); changed = true; } else failed = true;
      }
    }
    if (changed) { // dọn mốc đã quá 7 ngày
      const old = vnKey(-7); for (const k of Object.keys(sent)) if ((k.split("|")[2] || "") < old) delete sent[k];
      await writeJSON(FILES.reminders, sent);
    }
    if (failed) remindRetryAt = Date.now() + 10 * 60000; // chưa gửi được (bot chưa cài / lỗi mạng) → thử lại sau 10 phút
  } catch (e) { console.error("• Nhắc lịch:", e.message); }
  finally { remindBusy = false; }
}

function notifyDeposit(bk, amount) {
  // amount = tiền SePay vừa báo; không có = admin tự chuyển trạng thái sang "Đã cọc"
  const text = [`💰 KHÁCH ĐÃ CỌC · ${bk.code}`, `Khách: ${bk.customer.name}${bk.customer.phone ? " · " + bk.customer.phone : ""}${bk.customer.instagram ? " · IG @" + bk.customer.instagram : ""}`,
    `Gói: ${bk.serviceName}`, `Ngày: ${bk.date ? dmy(bk.date) : "chưa có"} · ${shiftVN(bk)}`, `Thám tử: ${bk.photographerName}${bk.staffName ? " · Staff: " + bk.staffName : ""}`, `Nơi chụp: ${placeOf(bk)}`,
    amount ? `Vừa nhận: ${vnd(amount)}` : "", `Tổng: ${vnd(bk.total)}`, depositLine(bk)].filter(Boolean).join("\n");
  notifySubject().then(sub => notifier.send({ title: `Khách đã cọc ${bk.code}`, body: `${bk.customer.name} · ${vnd(amount || bk.deposit)}`, url: "/admin.html#bookings", tag: bk.code + "-coc", text }, sub));
}

/* ---------------- HTTP helpers ---------------- */
const SEC_HEADERS = { "X-Content-Type-Options": "nosniff", "Referrer-Policy": "same-origin", "X-Frame-Options": "DENY" };
function send(res, status, body, headers = {}) {
  const isObj = typeof body === "object" && !Buffer.isBuffer(body);
  let out = isObj ? Buffer.from(JSON.stringify(body), "utf8") : body;
  const h = { ...SEC_HEADERS, "Content-Type": isObj ? "application/json; charset=utf-8" : "text/plain; charset=utf-8", "Cache-Control": "no-store", ...headers };
  // JSON lớn (VD /api/data) → nén gzip nhanh, nhẹ hơn ~4 lần trên mạng điện thoại
  if (isObj && out.length > 1500 && res.req && /\bgzip\b/.test(String(res.req.headers["accept-encoding"] || ""))) {
    out = zlib.gzipSync(out, { level: 6 }); h["Content-Encoding"] = "gzip"; h.Vary = "Accept-Encoding";
  }
  res.writeHead(status, h);
  res.end(out);
}
function readBody(req, limit = 1_000_000) {
  return new Promise((resolve, reject) => {
    if (!/^application\/json/.test(req.headers["content-type"] || "")) { req.resume(); return reject(new Invalid("Cần Content-Type: application/json")); }
    readRaw(req, limit, "Dữ liệu quá lớn").then(buf => { try { resolve(JSON.parse(buf.toString("utf8") || "{}")); } catch { reject(new Invalid("JSON không hợp lệ")); } }, reject);
  });
}
// Chống CSRF: request ghi dữ liệu phải đến từ cùng origin
function sameOrigin(req) { const o = req.headers.origin; if (!o) return true; try { return new URL(o).host === req.headers.host; } catch { return false; } }

/* ---------------- Tệp tĩnh: nén sẵn + nhớ đệm ----------------
   - Nén brotli/gzip một lần rồi giữ trong RAM (tự làm mới khi file đổi)
   - ETag → trình duyệt hỏi lại chỉ nhận 304, không tải lại
   - HTML được gắn ?v=<mã> vào css/js/ảnh → các file đó cache 1 năm, sửa file là mã đổi */
const COMPRESSIBLE = /\.(html|css|js|json|svg|ico)$/i;
const fileCache = new Map(); // đường dẫn → { mtimeMs, size, raw, gz, br, etag }
function compressAll(raw) {
  return {
    gz: zlib.gzipSync(raw, { level: 9 }),
    br: zlib.brotliCompressSync(raw, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: raw.length } }),
  };
}
async function loadFile(file) {
  let st;
  try { st = await fsp.stat(file); } catch (e) { fileCache.delete(file); throw e; }
  if (!st.isFile()) throw new Error("not file");
  const isHtml = /\.html$/i.test(file);
  const hit = fileCache.get(file);
  // HTML phụ thuộc mã phiên bản của css/js → luôn dựng lại phần link (rẻ), chỉ nén lại khi kết quả khác
  if (hit && !isHtml && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit;
  let raw = await fsp.readFile(file);
  if (isHtml) { raw = Buffer.from(await versionLinks(raw.toString("utf8")), "utf8"); if (hit && hit.raw.equals(raw)) return hit; }
  const entry = { mtimeMs: st.mtimeMs, size: st.size, raw, etag: '"' + crypto.createHash("sha1").update(raw).digest("base64url").slice(0, 16) + '"' };
  if (COMPRESSIBLE.test(file) && raw.length > 1024) Object.assign(entry, compressAll(raw));
  fileCache.set(file, entry);
  return entry;
}
// Gắn ?v=<etag> cho css/…, js/…, assets/… trong HTML (giữ nguyên link ngoài)
async function versionLinks(html) {
  const refs = new Set(); html.replace(/\b(?:src|href|srcset)="((?:css|js|assets)\/[^"?#\s]+)"/g, (_, p) => refs.add(p));
  const ver = {};
  for (const p of refs) { try { ver[p] = (await loadFile(path.resolve(ROOT, p))).etag.slice(1, 9); } catch { /* file thiếu: để nguyên */ } }
  return html.replace(/\b(src|href|srcset)="((?:css|js|assets)\/[^"?#\s]+)"/g, (m, a, p) => ver[p] ? `${a}="${p}?v=${ver[p]}"` : m);
}
function sendFile(req, res, entry, type, cacheControl) {
  const headers = { ...SEC_HEADERS, "Content-Type": type, "Cache-Control": cacheControl, ETag: entry.etag, Vary: "Accept-Encoding" };
  if (req.headers["if-none-match"] === entry.etag) { res.writeHead(304, headers); return res.end(); }
  const ae = String(req.headers["accept-encoding"] || "");
  let body = entry.raw;
  if (entry.br && /\bbr\b/.test(ae)) { body = entry.br; headers["Content-Encoding"] = "br"; }
  else if (entry.gz && /\bgzip\b/.test(ae)) { body = entry.gz; headers["Content-Encoding"] = "gzip"; }
  headers["Content-Length"] = body.length;
  res.writeHead(200, headers);
  res.end(req.method === "HEAD" ? undefined : body);
}

/* ---------------- SEO: canonical, Open Graph, schema, robots.txt, sitemap.xml ----------------
   Địa chỉ gốc lấy theo thứ tự: SITE_URL → https://DOMAIN → Host của yêu cầu (chỉ dùng khi chạy thử) */
function siteOrigin(req) {
  const env = String(process.env.SITE_URL || "").trim().replace(/\/+$/, "");
  if (/^https?:\/\/[a-z0-9.-]+(:\d+)?$/i.test(env)) return env;
  const dom = String(process.env.DOMAIN || "").trim();
  if (/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(dom)) return "https://" + dom.toLowerCase();
  const host = String(req.headers.host || "");
  const proto = TRUST_PROXY && req.headers["x-forwarded-proto"] === "https" ? "https" : "http";
  return /^[a-z0-9.-]+(:\d+)?$/i.test(host) ? `${proto}://${host}` : "http://localhost:" + PORT;
}
const escAttr = s => String(s).replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const cut = (s, n) => { s = String(s).replace(/\s+/g, " ").trim(); return s.length <= n ? s : s.slice(0, n - 1).replace(/[\s,.;:–-]+\S*$/, "") + "…"; };
function seoFor(site, origin) {
  const st = site.studio || {}, name = st.name || "Mori Graphy", area = st.area || "";
  const services = (site.services || []).filter(s => s && s.name && s.price > 0);
  const title = cut(`${name} — Chụp ảnh${area ? " " + area : ""} · Đặt lịch online`, 70);
  const desc = cut(`${name}: team nhiếp ảnh chụp tại địa điểm bạn chọn${area ? " ở " + area : ""}. `
    + (services.length ? services.slice(0, 5).map(s => s.name).join(", ") + ". " : "")
    + `Xem giá, chọn thợ chụp và đặt lịch online${st.depositPercent ? `, cọc ${st.depositPercent}%` : ""}.`, 160);
  const heroPhoto = site.hero && site.hero.photo ? String(site.hero.photo) : "";
  const image = origin + (heroPhoto || "/assets/brand/og-cover.jpg");
  const url = origin + "/";
  const sh = site.shifts || {}, open = sh.morning && sh.morning.start, close = sh.afternoon && sh.afternoon.end;
  const prices = services.map(s => s.price);
  const business = {
    "@type": "ProfessionalService", "@id": url + "#team", name, url, image, logo: origin + "/assets/brand/logo.png",
    description: desc, ...(st.tagline && { slogan: st.tagline }), ...(st.phone && { telephone: st.phone }), ...(st.email && { email: st.email }),
    ...(area && { areaServed: area, address: { "@type": "PostalAddress", addressRegion: area, addressCountry: "VN" } }),
    ...((site.photographers || []).length && { employee: site.photographers.filter(p => p && p.name).map(p => ({ "@type": "Person", name: p.name, jobTitle: p.role || "Thợ chụp ảnh", ...(p.specialties && p.specialties.length && { knowsAbout: p.specialties }) })) }),
    ...(prices.length && { priceRange: `${Math.min(...prices).toLocaleString("vi-VN")}₫ – ${Math.max(...prices).toLocaleString("vi-VN")}₫` }),
    ...(open && close && { openingHoursSpecification: [{ "@type": "OpeningHoursSpecification", dayOfWeek: ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"], opens: open, closes: close }] }),
    sameAs: [st.facebook, st.instagram].filter(u => /^https:\/\//.test(u || "")),
    ...(services.length && { hasOfferCatalog: { "@type": "OfferCatalog", name: "Gói chụp", itemListElement: services.map(s => ({
      "@type": "Offer", price: s.price, priceCurrency: "VND", url: url + "#booking",
      itemOffered: { "@type": "Service", name: s.name, ...(s.desc && { description: s.desc }), serviceType: "Chụp ảnh" } })) } }),
  };
  const ld = { "@context": "https://schema.org", "@graph": [{ "@type": "WebSite", "@id": url + "#website", name, url, inLanguage: "vi", publisher: { "@id": url + "#team" } }, business] };
  const head = [
    `<link rel="canonical" href="${escAttr(url)}" />`,
    `<meta property="og:type" content="website" />`, `<meta property="og:locale" content="vi_VN" />`,
    `<meta property="og:site_name" content="${escAttr(name)}" />`, `<meta property="og:title" content="${escAttr(title)}" />`,
    `<meta property="og:description" content="${escAttr(desc)}" />`, `<meta property="og:url" content="${escAttr(url)}" />`,
    `<meta property="og:image" content="${escAttr(image)}" />`, `<meta property="og:image:alt" content="${escAttr(name + " — chụp ảnh" + (area ? " " + area : ""))}" />`,
    ...(heroPhoto ? [`<link rel="preload" href="${escAttr(heroPhoto)}" as="image" fetchpriority="high" />`] : [`<meta property="og:image:width" content="1200" />`, `<meta property="og:image:height" content="630" />`]),
    `<meta name="twitter:card" content="summary_large_image" />`, `<meta name="twitter:title" content="${escAttr(title)}" />`,
    `<meta name="twitter:description" content="${escAttr(desc)}" />`, `<meta name="twitter:image" content="${escAttr(image)}" />`,
    `<script type="application/ld+json">${JSON.stringify(ld).replace(/</g, "\\u003c")}</script>`,
  ].join("\n  ");
  return { title, desc, head };
}
/* Dựng sẵn nội dung chính (gói chụp, thám tử, liên hệ) vào HTML: Google, Zalo, Facebook đọc được ngay cả khi không chạy JS.
   Cùng khung với js/app.js — script chạy xong sẽ vẽ lại đầy đủ (nút bấm, lọc danh mục, hiệu ứng). */
function prerender(site, reviews = []) {
  const e = escAttr, money = n => Number(n || 0).toLocaleString("vi-VN") + "đ", pad = n => String(n).padStart(2, "0");
  const st = site.studio || {};
  const services = (site.services || []).filter(s => s && s.name);
  const svc = services.map((s, i) => `<article class="card" data-card>
        <div class="card-media folder-media" style="--f: var(--tone-${e(s.tone || "stone")})" aria-hidden="true"><span class="fm-back"></span><span class="fm-paper fm-p2"></span><span class="fm-paper fm-p1"><b>#${pad(i + 1)}</b></span><span class="fm-front"><span class="card-tag">HỒ SƠ #${pad(i + 1)} · ${e(String(s.category || "").toUpperCase())}</span></span></div>
        <div class="card-body"><h3>${e(s.name)}</h3>${s.desc ? `<p class="card-desc">${e(s.desc)}</p>` : ""}<ul class="card-list">${(s.includes || []).map(x => `<li>${e(x)}</li>`).join("")}</ul>
          <div class="card-foot"><span class="price">${s.contact && !(s.price > 0) ? "Liên hệ" : s.priceFull > 0 ? `${money(s.price)}<small>nửa ngày</small><br />${money(s.priceFull)}<small>cả ngày</small>` : money(s.price)}</span></div></div></article>`).join("");
  const team = (site.photographers || []).map((p, i) => `<div class="team-card"><span class="badge-id">MG-0${i + 1}</span>
        <span class="avatar ph-${e(p.tone || "warm")}">${p.avatar ? `<img src="${e(p.avatar)}" alt="Thợ chụp ảnh ${e(p.name)}" loading="lazy" />` : ""}</span>
        <h3>${e(p.name)}</h3><span class="team-meta">${e(p.role || "Thợ chụp ảnh")}${p.years ? ` · ${e(p.years)} năm` : ""}</span>
        <span class="tags">${(p.specialties || []).map(t => `<span class="tag">${e(t)}</span>`).join("")}</span></div>`).join("");
  const tel = String(st.phone || "").replace(/\s/g, "");
  const contact = [["Khu vực", st.area && e(st.area)], ["Điện thoại", tel && `<a href="tel:${e(tel)}">${e(st.phone)}</a>`],
    ["Email", st.email && `<a href="mailto:${e(st.email)}">${e(st.email)}</a>`], ["Nhận lịch", st.openHours && e(st.openHours)]]
    .filter(([, v]) => v).map(([k, v]) => `<li><span class="contact-txt"><span class="contact-key">${k}</span><span class="contact-val">${v}</span></span></li>`).join("");
  const rv = reviews.slice(0, 10).map(r => `<article class="rv-item"><span class="rv-ava" aria-hidden="true">${e((r.name || "K")[0].toUpperCase())}</span><div class="rv-main">
        <p class="rv-name">${e(r.name)}</p><p class="rv-meta">${"★".repeat(r.stars)} · ${e(r.service || "")}${r.photographer ? ` · Thám tử ${e(r.photographer)}` : ""}</p>${r.text ? `<p class="rv-text">${e(r.text)}</p>` : ""}</div></article>`).join("");
  return { svc, team, contact, rv: rv && `<div class="rv-list">${rv}</div>` };
}
const fillBox = (html, id, inner) => inner ? html.replace(new RegExp(`(<(div|ul) [^>]*id="${id}"[^>]*>)(</\\2>)`), `$1${inner}$3`) : html;

let seoPage = null; // { key, entry } — trang chủ đã gắn SEO, dựng lại khi HTML hoặc dữ liệu team đổi
async function indexWithSeo(req, base) {
  const site = await readJSON(FILES.site, null); if (!site) return base;
  const { title, desc, head } = seoFor(site, siteOrigin(req));
  const pre = prerender(site, publicReviews(await readJSON(FILES.bookings, []), 10));
  const key = base.etag + crypto.createHash("sha1").update(title + desc + head + pre.svc + pre.team + pre.contact + pre.rv).digest("base64url");
  if (seoPage && seoPage.key === key) return seoPage.entry;
  let html = base.raw.toString("utf8");
  html = fillBox(fillBox(fillBox(fillBox(html, "servicesGrid", pre.svc), "teamGrid", pre.team), "contactList", pre.contact), "reviewsBox", pre.rv);
  html = html
    .replace(/<title>[^<]*<\/title>/, `<title>${escAttr(title)}</title>`)
    .replace(/<meta name="description" content="[^"]*" \/>/, `<meta name="description" content="${escAttr(desc)}" />`)
    .replace(/<!--SEO:[^>]*-->/, head);
  const raw = Buffer.from(html, "utf8");
  const entry = { raw, etag: '"' + crypto.createHash("sha1").update(raw).digest("base64url").slice(0, 16) + '"', ...compressAll(raw) };
  seoPage = { key, entry };
  return entry;
}
const NOINDEX = { "X-Robots-Tag": "noindex, nofollow" };
async function serveSeoFile(req, res, rel) {
  const origin = siteOrigin(req);
  if (rel === "robots.txt") return send(res, 200, req.method === "HEAD" ? "" : ["User-agent: *", "Allow: /", "Disallow: /admin", "Disallow: /admin.html", "Disallow: /api/", "", `Sitemap: ${origin}/sitemap.xml`, ""].join("\n"),
    { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "public, max-age=3600" });
  let lastmod = ""; try { lastmod = (await fsp.stat(FILES.site)).mtime.toISOString().slice(0, 10); } catch { /* chưa có dữ liệu */ }
  const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n  <url><loc>${escAttr(origin)}/</loc>${lastmod ? `<lastmod>${lastmod}</lastmod>` : ""}<changefreq>weekly</changefreq><priority>1.0</priority></url>\n</urlset>\n`;
  return send(res, 200, req.method === "HEAD" ? "" : xml, { "Content-Type": "application/xml; charset=utf-8", "Cache-Control": "public, max-age=3600" });
}

async function serveStatic(req, res, pathname, versioned = false) {
  let rel = decodeURIComponent(pathname).replace(/^\/+/, "");
  if (rel === "robots.txt" || rel === "sitemap.xml") return serveSeoFile(req, res, rel);
  if (rel === "" ) rel = "index.html";
  if (rel === "admin") rel = "admin.html";
  if (rel === "sw.js") rel = "js/sw.js"; // service worker của app quản trị cần nằm ở gốc trang
  // App làm hoá đơn: chỉ mở khi đã đăng nhập admin (cho phép nhúng trong trang admin cùng origin)
  if (rel === "admin/hoa-don") {
    if (!getSession(req)) return send(res, 404, "Not found");
    const entry = await loadFile(path.join(ROOT, "hoa-don", "index.html"));
    return send(res, 200, req.method === "HEAD" ? "" : entry.raw, { "Content-Type": "text/html; charset=utf-8", "X-Frame-Options": "SAMEORIGIN", ...NOINDEX });
  }
  const top = rel.split("/")[0];
  // Ảnh tải lên: /uploads/<tên-ngẫu-nhiên>.<đuôi> → data/uploads/
  if (top === "uploads") {
    const m = /^uploads\/([a-f0-9]{24}\.(webp|jpg|png))$/.exec(rel); if (!m) return send(res, 404, "Not found");
    try { const entry = await loadFile(path.join(UPLOAD_DIR, m[1]));
      return sendFile(req, res, entry, MIME["." + m[2]], "public, max-age=31536000, immutable");
    } catch { return send(res, 404, "Not found"); }
  }
  if (!(PUBLIC_FILES.includes(rel) || PUBLIC_DIRS.includes(top))) return send(res, 404, "Not found");
  const file = path.resolve(ROOT, rel);
  if (!file.startsWith(ROOT + path.sep)) return send(res, 403, "Forbidden");
  try {
    let entry = await loadFile(file);
    if (rel === "index.html") entry = await indexWithSeo(req, entry);
    if (rel === "admin.html") res.setHeader("X-Robots-Tag", NOINDEX["X-Robots-Tag"]);
    // Link có ?v= (do HTML gắn) → cache 1 năm; HTML và link không có mã → hỏi lại mỗi lần (rẻ nhờ ETag/304)
    const cc = versioned && !rel.endsWith(".html") ? "public, max-age=31536000, immutable" : rel.startsWith("assets/") ? "public, max-age=86400" : "no-cache";
    sendFile(req, res, entry, MIME[path.extname(file).toLowerCase()] || "application/octet-stream", cc);
  } catch { send(res, 404, "Not found"); }
}

/* ---------------- Định tuyến API ---------------- */
async function api(req, res, url) {
  const p = url.pathname, method = req.method;
  if (method !== "GET" && !sameOrigin(req)) return send(res, 403, { error: "Sai nguồn gửi" });

  if (p === "/api/data" && method === "GET") {
    const site = await readJSON(FILES.site), bookings = await readJSON(FILES.bookings, []), pub = publicSite(site), by = ratingsByPhotographer(bookings);
    pub.photographers = pub.photographers.map(x => ({ ...x, ...(by[x.id] || { rating: null, reviews: 0 }) }));
    return send(res, 200, { ...pub, live: liveStats(site, bookings), reviews: publicReviews(bookings), reviewTags: REVIEW_TAGS });
  }
  // Khách đánh giá buổi chụp (link riêng team gửi sau khi hồ sơ "Hoàn tất")
  // Khách gửi ảnh kèm đánh giá (thân yêu cầu là ảnh; mã hồ sơ + mã bí mật trên địa chỉ)
  if (p === "/api/bookings/review/photo" && method === "POST") {
    const code = String(url.searchParams.get("code") || ""), t = String(url.searchParams.get("t") || "");
    const ext = IMG_TYPES[(req.headers["content-type"] || "").split(";")[0].trim()];
    if (!ext) throw new Invalid("Chỉ nhận ảnh JPG, PNG hoặc WebP");
    const buf = await readRaw(req, 3 * 1024 * 1024);
    if (sniffImage(buf) !== ext) throw new Invalid("File không phải ảnh hợp lệ");
    return withBookingLock(async () => {
      const all = await readJSON(FILES.bookings, []), bk = all.find(x => x.code === code);
      if (!bk || !bk.viewToken || !safeEqual(t, bk.viewToken)) return send(res, 404, { error: "Không tìm thấy hồ sơ" });
      if (bk.status !== "done" || bk.review) throw new Invalid("Hồ sơ này không nhận ảnh đánh giá nữa");
      if ((bk.reviewUploads || []).length >= MAX_REVIEW_PHOTOS * 3) throw new Invalid("Bạn đã tải quá nhiều ảnh, hãy tải lại trang");
      await fsp.mkdir(UPLOAD_DIR, { recursive: true });
      const name = crypto.randomBytes(12).toString("hex") + "." + ext;
      await fsp.writeFile(path.join(UPLOAD_DIR, name), buf);
      bk.reviewUploads = [...(bk.reviewUploads || []), "/uploads/" + name];
      await writeJSON(FILES.bookings, all);
      return send(res, 201, { src: "/uploads/" + name });
    });
  }
  if (p === "/api/bookings/review" && (method === "GET" || method === "POST")) {
    const b = method === "POST" ? await readBody(req, 8000) : null;
    const code = String((b ? b.code : url.searchParams.get("code")) || ""), t = String((b ? b.t : url.searchParams.get("t")) || "");
    return withBookingLock(async () => {
      const all = await readJSON(FILES.bookings, []), bk = all.find(x => x.code === code);
      if (!bk || !bk.viewToken || !safeEqual(t, bk.viewToken)) return send(res, 404, { error: "Không tìm thấy hồ sơ" });
      const info = () => ({ code: bk.code, serviceName: bk.serviceName, photographerName: bk.photographerName, date: bk.date, customerName: bk.customer.name, done: bk.status === "done", review: bk.review || null, tags: REVIEW_TAGS });
      if (method === "GET") return send(res, 200, info());
      if (bk.status !== "done") throw new Invalid("Hồ sơ chưa khép — bạn đánh giá sau buổi chụp nhé");
      if (bk.review) throw new Invalid("Hồ sơ này đã được đánh giá rồi");
      const mine = new Set(bk.reviewUploads || []);
      const photos = arr(b.photos || [], "Ảnh", MAX_REVIEW_PHOTOS).map(uploadSrc);
      if (photos.some(x => !mine.has(x))) throw new Invalid("Ảnh không hợp lệ, hãy tải lại");
      const tags = [...new Set(arr(b.tags || [], "Thẻ", REVIEW_TAGS.length).filter(x => REVIEW_TAGS.includes(x)))];
      const name = clean(String(b.name || bk.customer.name || ""), 40) || bk.customer.name;
      bk.review = { stars: int(b.stars, "Số sao", 1, 5), text: clean(String(b.text || ""), 1000), tags, photos, name, anonymous: !!b.anonymous, at: new Date().toISOString() };
      delete bk.reviewUploads;
      await writeJSON(FILES.bookings, all);
      return send(res, 200, info());
    });
  }
  // Chỉ trả về giờ bận theo thám tử — không lộ thông tin khách
  if (p === "/api/availability" && method === "GET") return send(res, 200, serializeBusy(busyMap(await readJSON(FILES.bookings, []), (await readJSON(FILES.site)).shifts, todayKey(), await readBlocks())));

  if (p === "/api/bookings" && method === "POST") {
    const b = await readBody(req, 50_000);
    return withBookingLock(() => createBooking(b, res));
  }
  // Khách xem trạng thái đơn của mình (cần mã đơn + mã bí mật trả về lúc đặt)
  if (p === "/api/bookings/status" && method === "GET") {
    const code = String(url.searchParams.get("code") || ""), t = String(url.searchParams.get("t") || "");
    const bk = (await readJSON(FILES.bookings, [])).find(x => x.code === code);
    if (!bk || !bk.viewToken || !safeEqual(t, bk.viewToken)) return send(res, 404, { error: "Không tìm thấy hồ sơ" });
    const paidUp = bk.status === "deposited" || bk.status === "done";
    let contact = null; // SĐT thám tử chỉ gửi khi khách đã cọc
    if (paidUp) { const ph = ((await readJSON(FILES.site)).photographers || []).find(x => x.id === bk.photographerId); if (ph && ph.phone) contact = { name: ph.name, phone: ph.phone }; }
    return send(res, 200, { code: bk.code, status: bk.status, paid: paidOf(bk), deposit: bk.deposit, depositedAt: bk.depositedAt || null, contact });
  }
  // Webhook SePay: ngân hàng báo có tiền vào → tự chuyển đơn sang "Đã cọc"
  if (p === "/api/webhooks/sepay" && method === "POST") return sepayWebhook(req, res);
  return adminApi(req, res, p, method);
}

/* ---------------- Tự xác nhận cọc (SePay) ----------------
   SePay theo dõi tài khoản ngân hàng và gọi POST /api/webhooks/sepay mỗi khi có giao dịch,
   kèm header "Authorization: Apikey <khóa>". Nội dung CK chứa mã hồ sơ (VD "MG261201GUYT COC"). */
const safeEqual = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };
const paidOf = bk => (bk.payments || []).reduce((s, x) => s + (x.amount || 0), 0);
const CODE_RE = /MG(\d{6})([A-HJKMNP-Z2-9]{4})/;
async function sepayWebhook(req, res) {
  const hook = await readJSON(FILES.payhook, null);
  const auth = String(req.headers.authorization || "").replace(/^Apikey\s+/i, "").trim();
  if (!hook || !hook.apiKey || !safeEqual(auth, hook.apiKey)) return send(res, 401, { success: false, error: "Sai khóa API" });
  const t = await readBody(req, 20_000);
  if (t.transferType !== "in") return send(res, 200, { success: true, note: "bỏ qua giao dịch tiền ra" });
  const amount = Math.round(Number(t.transferAmount) || 0);
  const m = CODE_RE.exec(String(t.content || t.description || "").toUpperCase().replace(/[^A-Z0-9]/g, ""));
  if (!m || amount <= 0) { console.log(`• SePay: giao dịch ${t.id} (${amount}đ) không khớp mã hồ sơ nào`); return send(res, 200, { success: true, matched: false }); }
  const code = `MG-${m[1]}-${m[2]}`;
  return withBookingLock(async () => {
    const all = await readJSON(FILES.bookings, []); const bk = all.find(x => x.code === code);
    if (!bk) { console.log(`• SePay: không có hồ sơ ${code}`); return send(res, 200, { success: true, matched: false }); }
    bk.payments ||= [];
    const txId = String(t.id ?? t.referenceCode ?? "");
    if (txId && bk.payments.some(x => x.txId === txId)) return send(res, 200, { success: true, duplicate: true });
    bk.payments.push({ txId, amount, at: new Date().toISOString(), bank: clean(String(t.gateway || ""), 40), account: clean(String(t.accountNumber || ""), 30), via: "sepay" });
    if (paidOf(bk) >= (bk.deposit || 0) && (bk.status === "new" || bk.status === "confirmed")) { bk.status = "deposited"; bk.depositedAt = new Date().toISOString(); notifyDeposit(bk, amount); }
    bk.updatedAt = new Date().toISOString(); await writeJSON(FILES.bookings, all);
    console.log(`• SePay: ${code} nhận ${amount}đ → ${bk.status}`);
    return send(res, 200, { success: true, matched: true, status: bk.status });
  });
}

async function createBooking(b, res) {
    const site = await readJSON(FILES.site);
    const q = priceBooking(site, b);
    const c = b.customer || {};
    const customer = { name: req2(c.name, "họ tên", 80), phone: clean(String(c.phone || ""), 20).replace(/[\s.-]/g, ""), instagram: clean(String(c.instagram || ""), 120).replace(/^https?:\/\/(www\.)?instagram\.com\//i, "").replace(/^@/, "").replace(/[/?#].*$/, ""), note: clean(c.note || "", 1000) };
    if (!/^(0|\+84)\d{9}$/.test(customer.phone)) throw new Invalid("Số điện thoại không hợp lệ");
    if (!customer.instagram) throw new Invalid("Thiếu Instagram của khách");
    if (!/^[A-Za-z0-9._]{1,30}$/.test(customer.instagram)) throw new Invalid("Instagram không hợp lệ");
    if (c.agree !== true) throw new Invalid("Chưa đồng ý điều khoản đặt cọc");
    const address = req2(b.address, "địa chỉ chụp", 200);
    // Kiểm tra trùng lịch với đơn thật & giao thám tử khi khách để team sắp xếp
    const all = await readJSON(FILES.bookings, []);
    const map = busyMap(all, site.shifts, todayKey(), await readBlocks()), fullDay = !!q.zone.fullDay, dow = new Date(b.date + "T00:00:00").getDay();
    let ph = q.photographer;
    if (ph) {
      if (!isFree(map, ph.id, b.date, b.time, fullDay, q.nights)) return send(res, 409, { error: `${ph.name} vừa có lịch vào buổi này. Chọn buổi khác hoặc để team sắp xếp.`, conflict: true });
    } else {
      ph = site.photographers.find(p => p.services.includes(q.service.id) && p.workDays.includes(dow) && isFree(map, p.id, b.date, b.time, fullDay, q.nights));
      if (!ph) return send(res, 409, { error: "Buổi này vừa kín lịch. Vui lòng chọn buổi khác.", conflict: true });
    }
    // Staff take care: khách chọn đích danh → phải còn trống; "để team sắp xếp" → xếp người trống đầu tiên (không ai trống thì team xếp sau)
    const staffList = site.staff || [];
    let st = null;
    if (b.staffId && b.staffId !== "any") {
      st = staffList.find(x => x.id === b.staffId);
      if (!st) throw new Invalid("Staff không tồn tại");
      if (!st.workDays.includes(dow)) throw new Invalid(`${st.name} nghỉ ngày này`);
      if (!isFree(map, st.id, b.date, b.time, fullDay, q.nights)) return send(res, 409, { error: `${st.name} vừa có lịch vào buổi này. Chọn staff khác hoặc để team sắp xếp.`, conflict: true });
    } else st = staffList.find(x => x.workDays.includes(dow) && isFree(map, x.id, b.date, b.time, fullDay, q.nights)) || null;
    const staffPicked = !!(b.staffId && b.staffId !== "any");
    const chars = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"; let r = ""; for (let i = 0; i < 4; i++) r += chars[crypto.randomInt(chars.length)];
    const code = `MG-${b.date.slice(2, 4)}${b.date.slice(5, 7)}${b.date.slice(8, 10)}-${r}`;
    const booking = { code, status: "new", createdAt: new Date().toISOString(), serviceId: q.service.id, serviceName: q.service.name,
      requestedPhotographer: q.photographer ? q.photographer.id : "any", photographerId: ph.id, photographerName: ph.name + (q.photographer ? "" : " (team xếp)"),
      staffId: st ? st.id : "", staffName: st ? st.name + (staffPicked ? "" : " (team xếp)") : (staffList.length ? "Team sắp xếp" : ""),
      zoneId: q.zone.id, zoneName: q.zone.name, fullDay, address, nights: q.nights, date: b.date, time: b.time, evening: q.evening, eveningEnd: q.eveningEnd, minutes: q.minutes,
      addons: q.addons, products: q.products, lines: q.lines, total: q.total, deposit: q.deposit, needsQuote: q.needsQuote, customer, adminNote: "",
      transferNote: transferNote(code), payTo: payToFor(site, ph), viewToken: crypto.randomBytes(16).toString("hex"), payments: [] };
    all.push(booking); await writeJSON(FILES.bookings, all);
    notifyBooking(booking); // không chờ: gửi thông báo chậm cũng không làm khách đợi
    return send(res, 201, { code, total: q.total, deposit: q.deposit, photographerId: ph.id, photographerName: ph.name, staffName: booking.staffName, transferNote: booking.transferNote, payTo: booking.payTo, viewToken: booking.viewToken });
}

async function adminApi(req, res, p, method) {
  /* ---- Admin ---- */
  if (p === "/api/admin/status" && method === "GET") {
    const admin = await readJSON(FILES.admin, null); const s = getSession(req);
    return send(res, 200, { setupRequired: !admin, loggedIn: !!s, user: s ? s.user : null });
  }
  if (p === "/api/admin/setup" && method === "POST") {
    if (await readJSON(FILES.admin, null)) return send(res, 409, { error: "Đã có tài khoản admin" });
    const ip = clientIp(req); if (tooManyFails(ip)) return send(res, 429, { error: "Thử lại sau 15 phút" });
    const b = await readBody(req, 5000);
    if (!setupToken || typeof b.token !== "string" || b.token.trim().toUpperCase() !== setupToken) { noteFail(ip); return send(res, 403, { error: "Mã thiết lập không đúng (xem cửa sổ chạy server)" }); }
    const user = req2(b.username, "tên đăng nhập", 40);
    if (typeof b.password !== "string" || b.password.length < 10) throw new Invalid("Mật khẩu tối thiểu 10 ký tự");
    await writeJSON(FILES.admin, { user, ...hashPassword(b.password), createdAt: new Date().toISOString() });
    setupToken = null;
    return login(req, res, user);
  }
  if (p === "/api/admin/login" && method === "POST") {
    const ip = clientIp(req); if (tooManyFails(ip)) return send(res, 429, { error: "Sai quá 5 lần. Thử lại sau 15 phút." });
    const b = await readBody(req, 5000); const admin = await readJSON(FILES.admin, null);
    const ok = admin && typeof b.username === "string" && typeof b.password === "string" && b.username.trim() === admin.user && verifyPassword(b.password, admin);
    if (!ok) { noteFail(ip); return send(res, 401, { error: "Sai tên đăng nhập hoặc mật khẩu" }); }
    loginFails.delete(ip);
    return login(req, res, admin.user);
  }
  if (p === "/api/admin/logout" && method === "POST") {
    const s = getSession(req); if (s) sessions.delete(s.token);
    return send(res, 200, { ok: true }, { "Set-Cookie": sessionCookie(req, "", 0) });
  }

  const s = getSession(req);
  if (p.startsWith("/api/admin/") && !s) return send(res, 401, { error: "Chưa đăng nhập" });

  if (p === "/api/admin/data" && method === "GET") return send(res, 200, await readJSON(FILES.site));
  if (p === "/api/admin/data" && method === "PUT") {
    const site = validateSite(await readBody(req, 2_000_000));
    await writeJSON(FILES.site, site);
    cleanUploads(site).catch(e => console.error("Dọn ảnh lỗi:", e.message));
    return send(res, 200, { ok: true, data: site });
  }
  if (p === "/api/admin/upload" && method === "POST") {
    const ext = IMG_TYPES[(req.headers["content-type"] || "").split(";")[0].trim()];
    if (!ext) throw new Invalid("Chỉ nhận ảnh JPG, PNG hoặc WebP");
    const buf = await readRaw(req, MAX_UPLOAD);
    if (sniffImage(buf) !== ext) throw new Invalid("File không phải ảnh hợp lệ");
    await fsp.mkdir(UPLOAD_DIR, { recursive: true });
    const name = crypto.randomBytes(12).toString("hex") + "." + ext;
    await fsp.writeFile(path.join(UPLOAD_DIR, name), buf);
    return send(res, 201, { src: "/uploads/" + name });
  }
  if (p === "/api/admin/bookings" && method === "GET") { // gộp đơn khách đặt + đơn admin tự làm (hoá đơn), mới nhất lên trên
    const web = (await readJSON(FILES.bookings, [])).slice().reverse(), own = await readJSON(FILES.invoices, []);
    return send(res, 200, own.length ? [...web, ...own].sort((a, c) => String(c.createdAt || "").localeCompare(String(a.createdAt || ""))) : web);
  }
  const bm = /^\/api\/admin\/bookings\/(MG-[A-Z0-9-]{4,20})$/.exec(p);
  if (bm && method === "PATCH") {
    const b = await readBody(req, 5000);
    return withBookingLock(async () => {
      const all = await readJSON(FILES.bookings, []);
      const bk = all.find(x => x.code === bm[1]); let justPaid = false; // vừa chuyển sang Đã cọc → báo bot
      if (!bk) { // đơn tự làm từ app hoá đơn: chỉ đổi trạng thái + ghi chú nội bộ
        const own = await readJSON(FILES.invoices, []), ib = own.find(x => x.code === bm[1]); if (!ib) return send(res, 404, { error: "Không tìm thấy đơn" });
        if (b.status !== undefined) { if (!BOOKING_STATUSES.includes(b.status)) throw new Invalid("Trạng thái không hợp lệ"); justPaid = b.status === "deposited" && !isDeposited(ib); ib.status = b.status; ib.statusByAdmin = true; }
        if (b.adminNote !== undefined) ib.adminNote = clean(String(b.adminNote), 1000);
        ib.updatedAt = new Date().toISOString(); await writeJSON(FILES.invoices, own); if (justPaid) notifyDeposit(ib);
        return send(res, 200, ib);
      }
      if (b.status !== undefined) { if (!BOOKING_STATUSES.includes(b.status)) throw new Invalid("Trạng thái không hợp lệ"); justPaid = b.status === "deposited" && !isDeposited(bk); bk.status = b.status; if (b.status === "deposited" && !bk.depositedAt) bk.depositedAt = new Date().toISOString(); }
      if (b.adminNote !== undefined) bk.adminNote = clean(String(b.adminNote), 1000);
      if (b.reviewHidden !== undefined || b.reviewReply !== undefined) {
        if (!bk.review) throw new Invalid("Đơn này chưa có đánh giá");
        if (b.reviewHidden !== undefined) bk.review.hidden = !!b.reviewHidden;
        if (b.reviewReply !== undefined) { const txt = clean(String(b.reviewReply), 600); if (txt) bk.review.reply = { text: txt, at: new Date().toISOString() }; else delete bk.review.reply; }
      }
      bk.updatedAt = new Date().toISOString(); await writeJSON(FILES.bookings, all); if (justPaid) notifyDeposit(bk);
      return send(res, 200, bk);
    });
  }
  // Cấu hình tự xác nhận cọc (SePay): xem / tạo khóa mới / tắt
  // Lịch bận thám tử: GET trả ngày tích tay + ngày đã có khách; POST đặt/bỏ một ngày
  if (p === "/api/admin/blocks" && method === "GET") {
    const site = await readJSON(FILES.site);
    return send(res, 200, { blocks: await readBlocks(), booked: serializeBusy(busyMap(await readJSON(FILES.bookings, []), site.shifts)) });
  }
  if (p === "/api/admin/blocks" && method === "POST") {
    const b = await readBody(req, 5000);
    const site = await readJSON(FILES.site);
    if (!(site.photographers || []).some(x => x.id === b.pid)) return send(res, 400, { error: "Không có thám tử này" });
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(b.date)) || isNaN(new Date(b.date + "T00:00:00Z"))) return send(res, 400, { error: "Ngày không hợp lệ" });
    if (b.value && !BLOCK_VALUES.includes(b.value)) return send(res, 400, { error: "Kiểu bận không hợp lệ" });
    return withBookingLock(async () => {
      const all = await readBlocks(), today = todayKey(), ids = new Set(site.photographers.map(x => x.id));
      // Dọn ngày đã qua và thám tử đã xóa cho file gọn
      for (const pid of Object.keys(all)) { if (!ids.has(pid)) { delete all[pid]; continue; } for (const d of Object.keys(all[pid])) if (d < today) delete all[pid][d]; }
      const mine = (all[b.pid] ||= {});
      if (b.value) mine[b.date] = b.value; else delete mine[b.date];
      if (!Object.keys(mine).length) delete all[b.pid];
      await writeJSON(FILES.blocks, all);
      return send(res, 200, { blocks: all });
    });
  }
  // Thông báo có đơn: Telegram + thiết bị đã bật thông báo
  if (p === "/api/admin/notify" && method === "GET") return send(res, 200, await notifier.status());
  if (p === "/api/admin/notify" && method === "POST") {
    const b = await readBody(req, 6_000_000); // có thể kèm ảnh hoá đơn
    if (b.action === "telegram") {
      const token = String(b.token || "").trim(), chatIds = [...new Set((Array.isArray(b.chatIds) ? b.chatIds : String(b.chatIds || "").split(/[\s,]+/)).map(x => String(x).trim()).filter(Boolean))];
      if (token && !/^\d{5,}:[A-Za-z0-9_-]{30,}$/.test(token)) return send(res, 400, { error: "Mã bot Telegram không đúng dạng (VD 123456789:AAH...)" });
      if (chatIds.some(x => !/^(-?\d{3,20}|@[A-Za-z0-9_]{4,40})$/.test(x)) || chatIds.length > 10) return send(res, 400, { error: "Chat ID không hợp lệ" });
      await notifier.saveTelegram(token, chatIds); return send(res, 200, await notifier.status());
    }
    if (b.action === "tgchats") {
      const token = String(b.token || "").trim();
      if (!/^\d{5,}:[A-Za-z0-9_-]{30,}$/.test(token)) return send(res, 400, { error: "Nhập mã bot Telegram trước" });
      try { return send(res, 200, await notifier.telegramChats(token)); } catch (e) { return send(res, 400, { error: "Telegram: " + e.message }); }
    }
    if (b.action === "subscribe") {
      const sb = b.sub || {};
      if (!/^https:\/\/[^\s]{10,800}$/.test(String(sb.endpoint || "")) || !sb.keys || !/^[A-Za-z0-9_-]{80,100}$/.test(String(sb.keys.p256dh || "")) || !/^[A-Za-z0-9_-]{16,30}$/.test(String(sb.keys.auth || ""))) return send(res, 400, { error: "Đăng ký thông báo không hợp lệ" });
      await notifier.subscribe({ endpoint: sb.endpoint, keys: { p256dh: sb.keys.p256dh, auth: sb.keys.auth } }, clean(String(b.name || "Thiết bị"), 60));
      return send(res, 200, await notifier.status());
    }
    if (b.action === "invoice") { // admin tự làm hoá đơn trong app "Làm hoá đơn" → báo về bot
      const v = b.inv || {}, t = (x, n) => clean(String(x ?? ""), n), m = x => Math.max(0, Math.min(1e11, Math.round(Number(x) || 0)));
      const items = (Array.isArray(v.items) ? v.items : []).slice(0, 30).map(it => `  • ${t(it.n, 80)}${m(it.q) > 1 ? " × " + m(it.q) : ""}: ${vnd(m(it.sum))}`);
      const code = t(v.code, 40) || "(chưa có mã)", name = t(v.name, 80) || "(chưa có tên)";
      const text = [
        `🧾 ${b.kind === "update" ? "CẬP NHẬT HOÁ ĐƠN" : "HOÁ ĐƠN MỚI"} · ${code}`,
        `Khách: ${name}${v.phone ? " · " + t(v.phone, 30) : ""}${v.ig ? " · IG @" + t(v.ig, 40).replace(/^@/, "") : ""}`,
        v.pkg ? `Gói: ${t(v.pkg, 80)}` : "",
        v.date || v.time ? `Ngày: ${[t(v.date, 20), t(v.time, 60)].filter(Boolean).join(" · ")}` : "",
        v.ph || v.staff ? `Thám tử: ${t(v.ph, 60) || "—"}${v.staff ? " · Staff: " + t(v.staff, 60) : ""}` : "",
        v.place ? `Nơi chụp: ${t(v.place, 120)}` : "",
        items.length ? "Chi tiết:\n" + items.join("\n") : "",
        m(v.disc) ? `Giảm giá: −${vnd(m(v.disc))}` : "",
        `Tổng: ${vnd(m(v.total))} · Cọc: ${vnd(m(v.dep))}${v.paidAll ? " · ĐÃ THANH TOÁN ĐỦ" : v.paid ? " · đã nhận cọc" : " · chưa cọc"}`,
        v.paidAll ? "" : `Còn lại: ${vnd(m(v.rest))}`,
        v.note ? `Ghi chú: ${t(v.note, 300)}` : "",
        `Người làm: ${t(s.user, 40)}`,
      ].filter(Boolean).join("\n");
      // Sao lưu vào lịch: bot Telegram (/homnay, /lich, /don…) đọc cả lịch này
      if (b.onlyNew && (await readJSON(FILES.invoices, [])).some(x => x.code === code)) return send(res, 200, { ok: true, saved: false, exists: true }); // đồng bộ hồ sơ cũ: không ghi đè
      const saved = await saveInvoiceSchedule(v, s.user, b.savedAt);
      if (b.send === false) return send(res, 200, { ok: true, saved });
      let photo = null; const mImg = /^data:image\/(jpeg|png);base64,([A-Za-z0-9+/=]+)$/.exec(String(b.image || ""));
      if (mImg) { photo = Buffer.from(mImg[2], "base64"); if (photo.length > 4_500_000) photo = null; }
      const r = await notifier.send({ title: `${b.kind === "update" ? "Cập nhật hoá đơn" : "Hoá đơn mới"} ${code}`, body: `${name} · ${vnd(m(v.total))}`, url: "/admin.html#invoice", tag: "hd-" + code, text, photo }, await notifySubject());
      return send(res, 200, { ...(r || {}), ok: true, saved });
    }
    if (b.action === "invoice-delete") { // xoá hồ sơ trong app → gỡ khỏi lịch bot
      const code = clean(String(b.code || ""), 40), list = await readJSON(FILES.invoices, []);
      if (list.some(x => x.code === code)) await writeJSON(FILES.invoices, list.filter(x => x.code !== code));
      return send(res, 200, { ok: true });
    }
    if (b.action === "unsubscribe") { await notifier.unsubscribe(String(b.id || "")); return send(res, 200, await notifier.status()); }
    if (b.action === "test") {
      const r = await notifier.send({ title: "Thử thông báo Mori Graphy", body: "Nếu bạn thấy tin này, thông báo đã hoạt động 🎉", url: "/admin.html#bookings", tag: "test", text: "🔔 Thử thông báo Mori Graphy: nếu bạn thấy tin này là đã hoạt động." }, await notifySubject());
      return send(res, 200, r);
    }
    return send(res, 400, { error: "Thao tác không hợp lệ" });
  }
  if (p === "/api/admin/payhook" && method === "GET") { const h = await readJSON(FILES.payhook, null); return send(res, 200, { apiKey: h?.apiKey || "", path: "/api/webhooks/sepay" }); }
  if (p === "/api/admin/payhook" && method === "POST") {
    const b = await readBody(req, 1000);
    if (b.action === "rotate") { const apiKey = crypto.randomBytes(24).toString("hex"); await writeJSON(FILES.payhook, { apiKey, createdAt: new Date().toISOString() }); return send(res, 200, { apiKey }); }
    if (b.action === "disable") { await writeJSON(FILES.payhook, { apiKey: "" }); return send(res, 200, { apiKey: "" }); }
    throw new Invalid("Thao tác không hợp lệ");
  }
  if (p === "/api/admin/password" && method === "POST") {
    const b = await readBody(req, 5000); const admin = await readJSON(FILES.admin, null);
    if (typeof b.current !== "string" || !verifyPassword(b.current, admin)) return send(res, 403, { error: "Mật khẩu hiện tại không đúng" });
    if (typeof b.next !== "string" || b.next.length < 10) throw new Invalid("Mật khẩu mới tối thiểu 10 ký tự");
    await writeJSON(FILES.admin, { ...admin, ...hashPassword(b.next), updatedAt: new Date().toISOString() });
    for (const [t, v] of sessions) if (t !== s.token && v.user === admin.user) sessions.delete(t); // đăng xuất các thiết bị khác
    return send(res, 200, { ok: true });
  }
  return send(res, 404, { error: "Không có API này" });
}
const req2 = (v, label, max) => req(v, label, max);
function login(req, res, user) {
  const token = crypto.randomBytes(32).toString("hex");
  sessions.set(token, { user, expires: Date.now() + SESSION_HOURS * 3600000 });
  return send(res, 200, { ok: true, user }, { "Set-Cookie": sessionCookie(req, token, SESSION_HOURS * 3600) });
}

/* ---------------- Khởi động ---------------- */
async function main() {
  await fsp.mkdir(DATA_DIR, { recursive: true });
  const current = await readJSON(FILES.site, null);
  if (!current) { await writeJSON(FILES.site, validateSite(seedFromDataJs())); console.log("• Đã tạo data/site.json từ js/data.js"); }
  else if (current.studio && (current.studio.address !== undefined || current.zones.some(z => z.id === "studio"))) {
    // Chuyển dữ liệu cũ (studio có địa chỉ) sang mô hình team không có studio
    const oldAddr = current.studio.address || "";
    current.studio.area = current.studio.area || (oldAddr.startsWith("123 Đường Ví Dụ") ? "TP. Hồ Chí Minh & các tỉnh lân cận" : oldAddr); delete current.studio.address;
    current.zones = current.zones.filter(z => z.id !== "studio");
    for (const z of current.zones) if (z.fullDay === undefined) z.fullDay = (z.leadDays || 0) >= 2; // vùng xa: chiếm trọn ngày
    // Chỉ thay mô tả mẫu cũ còn nhắc "studio" (nếu admin chưa tự sửa)
    const OLD_DESC = {
      "Chụp chân dung trong studio, phù hợp ảnh profile, CV, mạng xã hội.": "Chân dung tại địa điểm bạn chọn: quán cà phê, công viên, nhà riêng… Phù hợp ảnh profile, CV, mạng xã hội.",
      "Nhóm 10–30 người, chụp tại studio hoặc trường. Giá tính cho cả nhóm.": "Nhóm 10–30 người, chụp tại trường hoặc địa điểm nhóm chọn. Giá tính cho cả nhóm.",
    };
    for (const s of current.services) if (OLD_DESC[s.desc]) s.desc = OLD_DESC[s.desc];
    await fsp.copyFile(FILES.site, FILES.site.replace(/\.json$/, `.backup-${Date.now()}.json`)); // giữ bản sao trước khi chuyển
    await writeJSON(FILES.site, validateSite(current)); console.log("• Đã chuyển data/site.json sang mô hình team (bỏ studio/địa chỉ)");
  }
  const site2 = await readJSON(FILES.site, null);
  if (site2 && !site2.shifts) {
    // Chuyển từ khung giờ từng tiếng sang buổi sáng / chiều / cả ngày (đơn cũ giữ nguyên, tự quy đổi khi xem lịch)
    await fsp.copyFile(FILES.site, FILES.site.replace(/\.json$/, `.backup-${Date.now()}.json`));
    site2.shifts = shiftsFromSlots(site2.timeSlots); delete site2.timeSlots;
    await writeJSON(FILES.site, validateSite(site2)); console.log("• Đã chuyển lịch nhận khách sang buổi sáng / chiều / cả ngày");
  }
  if (!(await readJSON(FILES.bookings, null))) await writeJSON(FILES.bookings, []);
  if (!(await readJSON(FILES.admin, null))) {
    setupToken = crypto.randomBytes(4).toString("hex").toUpperCase();
    console.log("\n=== CHƯA CÓ TÀI KHOẢN ADMIN ===");
    console.log(`Mở http://localhost:${PORT}/admin.html và nhập MÃ THIẾT LẬP: ${setupToken}`);
    console.log("(Mã chỉ dùng một lần, đổi mỗi khi khởi động lại server.)\n");
  }
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://x");
    try {
      if (url.pathname.startsWith("/api/")) await api(req, res, url);
      else if (req.method === "GET" || req.method === "HEAD") await serveStatic(req, res, url.pathname, url.searchParams.has("v"));
      else send(res, 405, "Method not allowed");
    } catch (e) {
      if (e instanceof Invalid) send(res, e instanceof TooLarge ? 413 : 400, { error: e.message });
      else { console.error(e); send(res, 500, { error: "Lỗi máy chủ" }); }
    }
  }).listen(PORT, HOST, () => console.log(`MoriGraphy đang chạy: http://localhost:${PORT}  ·  Admin: http://localhost:${PORT}/admin.html`));
    notifier.startBot(botReply, botFile); // bot Telegram trả lời lệnh xem lịch (nếu đã nhập mã bot)
    setTimeout(remindTick, 15000); setInterval(remindTick, 60000); // nhắc lịch chụp tự động
  setInterval(() => { const now = Date.now(); for (const [t, s] of sessions) if (s.expires < now) sessions.delete(t); }, 600000).unref();
  // Dừng êm (Docker/systemd gửi SIGTERM): ngừng nhận request, chờ ghi file xong rồi thoát
  const shutdown = sig => {
    console.log(`Nhận ${sig}, đang dừng server…`);
    server.close(() => writeChain.finally(() => process.exit(0)));
    setTimeout(() => process.exit(0), 8000).unref();
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}
main();
