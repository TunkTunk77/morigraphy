// Bot Telegram: menu cho khách, lệnh nhanh cho chủ shop, và dò tiền vào qua SePay
"use strict";
const fs = require("node:fs"), path = require("node:path");
const TG = process.env.SHOP_TG_API || "https://api.telegram.org";
const QR = process.env.SHOP_QR_API || "https://vietqr.app";
const { findBank } = require("./banks");
const SEPAY = process.env.SHOP_SEPAY_API || "https://my.sepay.vn";
const RESTOCK_MS = Number(process.env.SHOP_RESTOCK_MS) || 60000;
const SEPAY_MS = Number(process.env.SHOP_SEPAY_MS) || 10000;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const esc = s => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const vnd = n => Number(n).toLocaleString("vi-VN") + "đ";
// Luôn theo giờ Việt Nam, dù máy chủ đặt múi giờ nào
const when = iso => { const p = Object.fromEntries(new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Ho_Chi_Minh", day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(new Date(iso)).map(x => [x.type, x.value])); return `${p.day}/${p.month}/${p.year} ${p.hour}:${p.minute}`; };
const delivered = o => o.delivered_at ? `\nNgày trả đơn: ${when(o.delivered_at)}` : o.status === "processing" ? "\nNgày trả đơn: chờ giao" : "";
const short = n => n >= 1000 && n % 1000 === 0 ? (n / 1000).toLocaleString("vi-VN") + "k" : Number(n).toLocaleString("vi-VN");
const btn = (text, callback_data, emoji) => ({ text, callback_data, ...(emoji ? { icon_custom_emoji_id: emoji } : {}) });
const hasIcon = b => !!b?.reply_markup?.inline_keyboard?.some(r => r.some(x => x.icon_custom_emoji_id));
const noIcon = b => ({ ...b, reply_markup: { inline_keyboard: b.reply_markup.inline_keyboard.map(r => r.map(({ icon_custom_emoji_id, ...x }) => x)) } });

const MENU = { buy: "🛍 Mua hàng", topup: "💰 Nạp tiền", me: "👤 Tài khoản", orders: "📦 Đơn đã mua", help: "☎️ Hỗ trợ" };
const KEYBOARD = { keyboard: [[{ text: MENU.buy }, { text: MENU.topup }], [{ text: MENU.me }, { text: MENU.orders }], [{ text: MENU.help }]], resize_keyboard: true, is_persistent: true };
const COMMANDS = [["start", "Mở menu"], ["sanpham", "Xem sản phẩm"], ["nap", "Nạp tiền vào ví"], ["donhang", "Đơn đã mua"], ["hotro", "Liên hệ hỗ trợ"], ["id", "Xem ID của bạn"]].map(([command, description]) => ({ command, description }));

module.exports = function createBot(shop, imageDir) {
  const fileIds = new Map(); // ảnh đã gửi một lần thì dùng lại mã của Telegram, khỏi tải lên lại
  const status = { bot: "", botError: "", icons: "", iconError: "", qrError: "", sepayOk: "", sepayError: "" };
  const used = new Set(); // tin nhắn đã bấm "trả bằng ví": chặn bấm đúp mua hai lần
  let stopped = false;

  let iconRetry = 0;
  // Chủ bot không có Premium thì Telegram từ chối hoặc lặng lẽ bỏ logo: khách vẫn phải thấy menu
  async function call(method, body, ...rest) {
    if (!hasIcon(body)) return rawCall(method, body, ...rest);
    if (Date.now() < iconRetry) return rawCall(method, noIcon(body), ...rest);
    try {
      const r = await rawCall(method, body, ...rest);
      if (r?.reply_markup) status.icons = hasIcon(r) ? "ok" : "off";
      return r;
    } catch (e) {
      if (e.status !== 400 || /not modified/i.test(e.message)) throw e;
      const r = await rawCall(method, noIcon(body), ...rest);
      console.error("• Telegram không nhận logo trên nút:", e.message);
      status.icons = "off"; iconRetry = Date.now() + 600000; return r;
    }
  }
  async function rawCall(method, body, ms = 15000, token = shop.setting("botToken")) {
    for (let i = 0; ; i++) {
      const form = body instanceof FormData;
      const r = await fetch(`${TG}/bot${token}/${method}`, { method: "POST", headers: form ? {} : { "Content-Type": "application/json" }, body: form ? body : JSON.stringify(body || {}), signal: AbortSignal.timeout(ms) });
      const j = await r.json().catch(() => ({}));
      if (j.ok) return j.result;
      if (r.status === 429 && i < 3) { await sleep(((j.parameters?.retry_after || 1) + 0.5) * 1000); continue; }
      const e = new Error(j.description || `Telegram lỗi ${r.status}`); e.status = r.status; e.movedTo = j.parameters?.migrate_to_chat_id; throw e;
    }
  }
  const send = (chat_id, text, reply_markup) => call("sendMessage", { chat_id, text, parse_mode: "HTML", link_preview_options: { is_disabled: true }, reply_markup });
  const trySend = (...a) => send(...a).then(() => true, e => { console.error("• Gửi tin lỗi:", e.message); return false; });
  // Sửa tin cũ cho gọn; tin ảnh hoặc quá cũ thì gửi tin mới
  const show = (chat, msgId, text, rows) => {
    const reply_markup = { inline_keyboard: rows || [] };
    if (!msgId) return send(chat, text, reply_markup);
    return call("editMessageText", { chat_id: chat, message_id: msgId, text, parse_mode: "HTML", link_preview_options: { is_disabled: true }, reply_markup })
      .catch(e => {
        if (/not modified/i.test(e.message)) return null;
        call("deleteMessage", { chat_id: chat, message_id: msgId }).catch(() => {}); // tin ảnh không đổi thành tin chữ được: xoá rồi gửi mới
        return send(chat, text, reply_markup);
      });
  };
  const admins = () => shop.setting("adminIds").split(/[\s,]+/).filter(Boolean).map(Number);
  // Đã chọn group thì báo vào group; gửi group không được thì báo riêng cho chủ shop để không sót đơn
  async function notify(text) {
    const [chat, topic] = shop.setting("notifyChat").split(":");
    let note = "";
    if (chat) {
      const body = id => ({ chat_id: Number(id), text, parse_mode: "HTML", link_preview_options: { is_disabled: true }, ...(topic ? { message_thread_id: Number(topic) } : {}) });
      try { return void await call("sendMessage", body(chat)); }
      catch (e) {
        if (e.movedTo) { // group thường được nâng lên supergroup thì đổi ID
          shop.setSetting("notifyChat", String(e.movedTo));
          try { return void await call("sendMessage", { ...body(e.movedTo), message_thread_id: undefined }); } catch (x) { e = x; }
        }
        console.error("• Báo vào group lỗi:", e.message);
        note = `\n\n⚠️ Không gửi được vào group thông báo (${esc(e.message)}). Kiểm tra bot còn trong group không, rồi gõ lại /thongbao trong group.`;
      }
    }
    for (const id of admins()) await trySend(id, text + note);
  }
  async function onGroupMessage(m) {
    const c = (m.text || "").trim().match(/^\/(thongbao|tatthongbao)(?:@(\w+))?$/i);
    if (!c || (c[2] && c[2].toLowerCase() !== status.bot.toLowerCase())) return;
    const chat = m.chat.id, topic = m.is_topic_message ? m.message_thread_id : 0;
    const reply = text => call("sendMessage", { chat_id: chat, text, parse_mode: "HTML", ...(topic ? { message_thread_id: topic } : {}) });
    if (m.sender_chat) return reply("Bạn đang nhắn ẩn danh nên bot không biết có phải chủ shop không. Tắt ẩn danh rồi gõ lại nhé.");
    if (!admins().includes(m.from?.id)) return; // người khác trong group gõ thì bỏ qua
    if (c[1].toLowerCase() === "thongbao") {
      shop.setSetting("notifyChat", topic ? `${chat}:${topic}` : String(chat));
      return reply("✅ Từ giờ đơn hàng, tiền vào và báo sắp hết hàng sẽ gửi vào đây, không gửi vào chat riêng nữa.\nMuốn tắt: gõ /tatthongbao");
    }
    if (shop.setting("notifyChat").split(":")[0] !== String(chat)) return reply("Group này đang không nhận thông báo.");
    shop.setSetting("notifyChat", ""); return reply("🔕 Đã tắt. Thông báo quay về chat riêng của chủ shop.");
  }
  const who = u => `${esc(u.name || "Khách")}${u.username ? ` (@${esc(u.username)})` : ""} · <code>${u.id}</code>`;
  const bankReady = () => !!(findBank(shop.setting("bankCode")) && shop.setting("bankAcc"));

  /* ---------- Màn hình cho khách ---------- */
  const visible = () => shop.products().filter(p => p.active);
  const line = p => btn(`${p.name} | ${short(p.price)} | 📦 ${p.delivery === "manual" ? "∞" : p.stock}`, `p:${p.id}`, p.emoji);
  const stockText = p => p.delivery === "manual" ? "đặt trước" : p.stock ? `còn ${p.stock}` : "hết hàng";
  function shopView(chat, msgId) {
    const list = visible();
    if (!list.length) return show(chat, msgId, "Shop đang cập nhật hàng, bạn quay lại sau nhé.");
    // Danh mục xếp lưới 3 cột, món không có danh mục nằm bên dưới (Telegram cho tối đa 100 nút)
    const cats = shop.categories().filter(c => c.active).slice(0, 60).map(c => btn(c.name, `c:${list.find(p => p.category === c.name).id}`, c.emoji));
    const rows = []; for (let i = 0; i < cats.length; i += 3) rows.push(cats.slice(i, i + 3));
    for (const p of list.filter(p => !p.category).slice(0, 98 - cats.length)) rows.push([line(p)]);
    rows.push([btn("🔄 Làm mới", "s")]);
    return show(chat, msgId, `🛍 <b>${esc(shop.setting("shopName") || "Shop")}</b>\n${cats.length ? "Chọn danh mục hoặc món muốn mua:" : "Chọn món muốn mua:"}`, rows);
  }
  function listView(chat, msgId, ref) {
    if (!ref.category) return shopView(chat, msgId);
    const list = visible().filter(p => p.category === ref.category);
    const rows = list.slice(0, 98).map(p => [line(p)]);
    rows.push([btn("🔄 Làm mới", `c:${ref.id}`), btn("⬅️ Danh mục", "s")]);
    return show(chat, msgId, `🛍 <b>${esc(ref.category || "Sản phẩm")}</b>\nBấm vào món muốn mua:`, rows);
  }
  async function sendPhoto(chat, image, caption, reply_markup) {
    const key = shop.setting("offsetBot") + image, known = fileIds.get(key);
    if (known) try { return await call("sendPhoto", { chat_id: chat, photo: known, caption, parse_mode: "HTML", reply_markup }); } catch { fileIds.delete(key); }
    const fd = new FormData();
    for (const [k, v] of Object.entries({ chat_id: String(chat), caption, parse_mode: "HTML", reply_markup: JSON.stringify(reply_markup) })) fd.append(k, v);
    fd.append("photo", new Blob([fs.readFileSync(path.join(imageDir, image))], { type: "image/jpeg" }), "sp.jpg");
    const r = await call("sendPhoto", fd, 30000), id = r?.photo?.at(-1)?.file_id; if (id) fileIds.set(key, id);
    return r;
  }
  // Có @username thì mở thẳng chat với chủ shop, soạn sẵn mã đơn; không có (số điện thoại…) thì hiện thông tin hỗ trợ
  function contactBtn(o) {
    const s = shop.setting("support").trim(), text = "💬 Liên hệ chủ shop để nhận acc";
    const name = s.match(/(?:^|[\s:(,])(?:@|(?:https?:\/\/)?t\.me\/)([a-z]\w{3,31})(?![\w@]|\.\w)/i)?.[1] || s.match(/^[a-z]\w{4,31}$/i)?.[0];
    return name ? { text, url: `https://t.me/${name}?text=${encodeURIComponent(`Mình muốn nhận acc đơn #${o.id}: ${o.product_name} × ${o.contact}`)}` } : btn(text, "sp");
  }
  async function productView(chat, msgId, p, isPhoto) {
    const max = p.delivery === "auto" ? Math.min(p.stock, 100) : 100;
    const qtys = [1, 2, 3, 5, 10].filter(n => n <= max);
    const rows = [];
    if (qtys.length) rows.push(qtys.map(n => btn(String(n), `q:${p.id}:${n}`)));
    if (max > 1) rows.push([btn("✍️ Nhập số khác", `qc:${p.id}`)]);
    rows.push([btn("🔄 Cập nhật", `p:${p.id}`), btn("⬅️ Quay lại", `c:${p.id}`)]);
    const text = `<b>${esc(p.name)}</b>\n\n${p.description ? esc(p.description) + "\n\n" : ""}💵 Giá: <b>${vnd(p.price)}</b>\n📦 Kho: ${stockText(p)}\n\n${max ? "Chọn số lượng:" : "Tạm hết hàng, bạn quay lại sau nhé."}`;
    if (!p.image) return show(chat, msgId, text, rows);
    const reply_markup = { inline_keyboard: rows };
    if (isPhoto) return call("editMessageCaption", { chat_id: chat, message_id: msgId, caption: text, parse_mode: "HTML", reply_markup }).catch(e => { if (!/not modified/i.test(e.message)) throw e; });
    try { await sendPhoto(chat, p.image, text, reply_markup); } catch (e) { console.error("• Ảnh sản phẩm lỗi:", e.message); return show(chat, msgId, text, rows); }
    if (msgId) await call("deleteMessage", { chat_id: chat, message_id: msgId }).catch(() => {});
  }
  function confirmView(chat, msgId, p, qty, u) {
    const total = p.price * qty, rows = [];
    if (u.balance >= total) rows.push([btn("✅ Trả bằng số dư ví", `w:${p.id}:${qty}`)]);
    if (bankReady()) rows.push([btn("🏦 Chuyển khoản QR", `b:${p.id}:${qty}`)]);
    rows.push([btn("⬅️ Quay lại", `p:${p.id}`)]);
    return show(chat, msgId, `🧾 <b>Xác nhận đơn</b>\n\n${esc(p.name)} × ${qty}\nTổng: <b>${vnd(total)}</b>\nSố dư ví: ${vnd(u.balance)}${rows.length === 1 ? "\n\nSố dư chưa đủ và shop chưa mở chuyển khoản. Liên hệ hỗ trợ giúp shop nhé." : ""}`, rows);
  }
  async function payView(chat, code, amount, what) {
    const bank = findBank(shop.setting("bankCode")), acc = shop.setting("bankAcc"), holder = shop.setting("bankHolder");
    const caption = `🏦 <b>${esc(what)}</b>\n\nNgân hàng: <b>${esc(bank.short)}</b>\nSố TK: <code>${esc(acc)}</code>\n${holder ? `Chủ TK: <b>${esc(holder)}</b>\n` : ""}Số tiền: <b>${vnd(amount)}</b>\nNội dung: <code>${code}</code>\n\n⚠️ Giữ đúng nội dung chuyển khoản. Mã có hiệu lực ${shop.EXPIRE_MIN} phút, ${shop.setting("sepayToken") ? "tiền vào là bot tự xử lý." : "shop kiểm tra rồi duyệt."}`;
    const reply_markup = { inline_keyboard: [[btn("❌ Huỷ", `x:${code}`)]] };
    let img = null;
    for (let i = 0; i < 2 && !img; i++) try {
      const r = await fetch(`${QR}/img?${new URLSearchParams({ acc, bank: bank.bin, amount, des: code })}`, { signal: AbortSignal.timeout(10000) });
      const buf = Buffer.from(await r.arrayBuffer());
      // Dịch vụ báo lỗi bằng trang chữ với mã 200, nên phải nhìn vào nội dung
      if (!/^image\//.test(r.headers.get("content-type") || "")) throw new Error(buf.toString("utf8").slice(0, 150));
      img = new Blob([buf], { type: "image/png" }); status.qrError = "";
    } catch (e) { status.qrError = "Không tạo được ảnh QR: " + e.message; console.error("•", status.qrError); }
    if (!img) return send(chat, caption, reply_markup); // vẫn chuyển khoản tay được
    const fd = new FormData();
    for (const [k, v] of Object.entries({ chat_id: String(chat), caption, parse_mode: "HTML", reply_markup: JSON.stringify(reply_markup) })) fd.append(k, v);
    fd.append("photo", img, "qr.png");
    try { await call("sendPhoto", fd, 30000); } catch (e) { console.error("• Gửi ảnh QR lỗi:", e.message); await send(chat, caption, reply_markup); }
  }
  function topupView(chat, msgId) {
    if (!bankReady()) return show(chat, msgId, "Shop chưa mở nạp tiền tự động, bạn liên hệ hỗ trợ nhé.");
    const b = n => btn(vnd(n), `n:${n}`);
    return show(chat, msgId, "💰 <b>Nạp tiền vào ví</b>\nChọn số tiền:", [[b(20000), b(50000), b(100000)], [b(200000), b(500000), b(1000000)], [btn("✍️ Nhập số khác", "nc")]]);
  }
  const STATUS = { done: "✅ Đã giao", processing: "⏳ Chờ shop xử lý", refunded: "↩️ Đã hoàn tiền" };
  function ordersView(chat, u) {
    const list = shop.all("SELECT * FROM orders WHERE user_id=? ORDER BY id DESC LIMIT 15", u.id);
    if (!list.length) return send(chat, "Bạn chưa có đơn nào.");
    return send(chat, "📦 <b>15 đơn gần nhất</b>\nBấm để xem lại hàng:", { inline_keyboard: list.map(o => [btn(`#${o.id} ${o.product_name} ×${o.qty} · ${STATUS[o.status]}`, `o:${o.id}`)]) });
  }
  // Gửi hàng xong thì gửi thêm tin hướng dẫn; xem lại đơn cũ cũng thấy
  async function sendOrder(chat, o) {
    await sendItems(chat, o);
    if (o.contact && o.status === "processing") await send(chat, `💬 <b>Liên hệ chủ shop để nhận acc</b>\n${o.content ? `Còn ${o.contact} acc nữa, bấm` : "Bấm"} nút bên dưới và gửi mã đơn <b>#${o.id}</b> cho chủ shop.`, { inline_keyboard: [[contactBtn(o)]] });
    const guide = o.status === "done" && shop.get("SELECT guide FROM products WHERE id=?", o.product_id)?.guide;
    if (guide) await trySend(chat, `📖 <b>Hướng dẫn sử dụng ${esc(o.product_name)}</b>\n\n${esc(guide)}`);
    if (o.status === "done") await trySend(chat, "Bạn muốn làm gì tiếp theo?", { inline_keyboard: [[btn("🛒 Mua lại", `p:${o.product_id}`), btn("📋 Đơn hàng", "ol")]] });
  }
  async function sendItems(chat, o) {
    const head = `📦 <b>Đơn #${o.id}</b> · ${STATUS[o.status]}\n${esc(o.product_name)} × ${o.qty} · ${vnd(o.total)}${delivered(o)}`;
    if (!o.content || o.status === "refunded") return send(chat, head);
    if (o.content.length <= 3000) return send(chat, `${head}\n\n<pre>${esc(o.content)}</pre>`);
    const fd = new FormData(); fd.append("chat_id", String(chat)); fd.append("caption", head); fd.append("parse_mode", "HTML");
    fd.append("document", new Blob([o.content], { type: "text/plain" }), `don-${o.id}.txt`);
    return call("sendDocument", fd, 30000);
  }
  async function afterBuy({ order, product }) {
    const u = shop.user(order.user_id);
    if (order.status === "processing" && !order.contact) {
      const ask = product.ask || "Gửi thông tin cần thiết cho đơn này (email, ghi chú…):";
      shop.run("UPDATE users SET state=? WHERE id=?", `note:${order.id}`, u.id);
      await trySend(u.id, `✅ Đã nhận đơn <b>#${order.id}</b>: ${esc(order.product_name)} × ${order.qty}\n\n✍️ ${esc(ask)}`);
    } else await sendOrder(u.id, order).catch(e => console.error(`• Giao đơn #${order.id} lỗi:`, e.message));
    await notify(`🛒 <b>Đơn #${order.id}</b>${order.contact ? " · KHÁCH LIÊN HỆ NHẬN ACC" : order.status === "processing" ? " · CẦN GIAO TAY" : ""}\n${esc(order.product_name)} × ${order.qty} · ${vnd(order.total)}\n${who(u)}${delivered(order)}`);
    const low = Number(shop.setting("lowStock", "3"));
    if (product.delivery === "auto" && product.stock <= low) await notify(`⚠️ <b>${esc(product.name)}</b> chỉ còn ${product.stock} trong kho.`);
  }
  async function afterPaid(r) {
    await trySend(r.userId, `✅ Đã nhận <b>${vnd(r.amount)}</b> (mã ${r.code}).${r.error ? `\n⚠️ Chưa mua được: ${esc(r.error)}. Tiền đã nằm trong ví của bạn.` : ""}\nSố dư ví: <b>${vnd(r.balance)}</b>`);
    await notify(`💰 Nhận ${vnd(r.amount)} · ${r.code}\n${who(shop.user(r.userId))}${r.error ? `\nChưa mua được: ${esc(r.error)}` : ""}`);
    if (r.order) await afterBuy(r);
  }

  /* ---------- Xử lý tin nhắn ---------- */
  const helpText = () => `☎️ <b>Hỗ trợ</b>\n${esc(shop.setting("support") || "Shop chưa cập nhật liên hệ.")}${shop.setting("channel") ? `\n📢 Kênh: ${esc(shop.setting("channel"))}` : ""}`;
  const welcome = u => `👋 Chào <b>${esc(u.name || "bạn")}</b>, đây là <b>${esc(shop.setting("shopName", "Shop"))}</b>\n\n${esc(shop.setting("welcome", "Mua hàng tự động 24/7: chọn món, quét QR, nhận hàng ngay trong chat."))}`;
  const money = t => { const s = t.trim().toLowerCase(), m = s.match(/^(\d[\d.,\s]*)(k|đ|d)?$/); return m ? Number(m[1].replace(/\D/g, "")) * (m[2] === "k" ? 1000 : 1) : NaN; };

  async function adminCommand(chat, text) {
    if (/^\/kho\b/.test(text)) {
      await send(chat, "📦 <b>Kho</b>\n" + (shop.products().map(p => `<code>${p.id}</code> ${esc(p.name)} · ${p.delivery === "manual" ? "giao tay" : p.stock}${p.active ? "" : " (ẩn)"}`).join("\n").slice(0, 3500) || "Chưa có sản phẩm") + "\n\nThêm hàng: <code>/them ID</code> rồi xuống dòng, mỗi dòng một món.");
      return true;
    }
    const m = text.match(/^\/them\s+(\d+)\s*\n([\s\S]+)/);
    if (m) { const r = shop.addStock(Number(m[1]), m[2]); restock(Number(m[1]), r.added); await send(chat, `✅ Đã thêm ${r.added} món vào ${esc(shop.product(Number(m[1])).name)}${r.skipped ? `, bỏ ${r.skipped} món trùng` : ""}.${r.added ? " Khoảng 1 phút nữa bot sẽ báo khách có hàng." : ""}`); return true; }
    if (/^\/them\b/.test(text)) { await send(chat, "Cú pháp:\n<pre>/them ID\nmón 1\nmón 2</pre>\nXem ID bằng /kho"); return true; }
    return false;
  }
  async function onMessage(m) {
    if (m.chat.type === "group" || m.chat.type === "supergroup") return onGroupMessage(m);
    if (m.chat.type !== "private" || !m.text) return;
    const u = shop.touchUser(m.from), chat = m.chat.id, t = m.text.trim();
    if (u.blocked) return;
    const state = u.state;
    if (state) shop.run("UPDATE users SET state='' WHERE id=?", u.id);
    if (admins().includes(u.id) && await adminCommand(chat, t)) return;
    const cmd = t.startsWith("/") ? t.slice(1).split(/[\s@]/)[0].toLowerCase() : "";
    if (cmd === "start" || cmd === "menu") return send(chat, welcome(u), KEYBOARD);
    if (cmd === "id") return send(chat, `ID của bạn: <code>${u.id}</code>`);
    if (cmd === "sanpham" || t === MENU.buy) return shopView(chat);
    if (cmd === "nap" || t === MENU.topup) return topupView(chat);
    if (cmd === "donhang" || t === MENU.orders) return ordersView(chat, u);
    if (cmd === "hotro" || t === MENU.help) return send(chat, helpText());
    if (t === MENU.me) {
      const s = shop.get("SELECT COUNT(*) n, COALESCE(SUM(total),0) t FROM orders WHERE user_id=? AND status<>'refunded'", u.id);
      return send(chat, `👤 <b>${esc(u.name)}</b>\nID: <code>${u.id}</code>\n💰 Số dư: <b>${vnd(u.balance)}</b>\n📦 Đã mua: ${s.n} đơn · ${vnd(s.t)}`);
    }
    const [kind, arg] = state.split(":");
    if (kind === "note") {
      const o = shop.get("SELECT * FROM orders WHERE id=? AND user_id=? AND status='processing'", Number(arg), u.id);
      if (o) { shop.run("UPDATE orders SET note=? WHERE id=?", t.slice(0, 1000), o.id); await send(chat, `✅ Shop đã nhận thông tin cho đơn #${o.id}, sẽ giao cho bạn ngay trong chat này.`); return notify(`✍️ Đơn #${o.id}: ${esc(t.slice(0, 1000))}\n${who(u)}`); }
    }
    if (kind === "qty") {
      const p = shop.product(Number(arg)), n = Number(t), max = p?.delivery === "auto" ? Math.min(p.stock, 100) : 100;
      if (p?.active && Number.isInteger(n) && n >= 1 && n <= max) return confirmView(chat, null, p, n, u);
      return send(chat, `Số lượng phải từ 1 tới ${max}. Bấm ${MENU.buy} để chọn lại.`);
    }
    if (kind === "topup") {
      const n = money(t);
      if (n >= 10000 && n <= 50000000) return payView(chat, shop.createPayment(u.id, { amount: n }), n, "Nạp tiền vào ví");
      return send(chat, `Số tiền phải từ 10.000đ tới 50.000.000đ. Bấm ${MENU.topup} để nhập lại.`);
    }
    return send(chat, "Bấm menu bên dưới để tiếp tục nhé.", KEYBOARD);
  }
  async function onCallback(c) {
    const m = c.message; let toast = "";
    try {
      if (!m || m.chat.type !== "private") return;
      const u = shop.touchUser(c.from), chat = m.chat.id, id = m.message_id;
      if (u.blocked) return;
      if (u.state && !u.state.startsWith("note:")) shop.run("UPDATE users SET state='' WHERE id=?", u.id);
      const [k, a, b] = String(c.data || "").split(":");
      if (k === "s") return await shopView(chat, id);
      if (k === "sp") return await send(chat, helpText());
      if (k === "ol") return await ordersView(chat, u);
      if (k === "nc") { shop.run("UPDATE users SET state='topup' WHERE id=?", u.id); return await send(chat, "✍️ Nhập số tiền muốn nạp (ví dụ 150000 hoặc 150k):"); }
      if (k === "n") { const n = Number(a); if (!bankReady()) return; return await payView(chat, shop.createPayment(u.id, { amount: n }), n, "Nạp tiền vào ví"); }
      if (k === "o") { const o = shop.get("SELECT * FROM orders WHERE id=? AND user_id=?", Number(a), u.id); return o && await sendOrder(chat, o); }
      if (k === "x") {
        const done = shop.run("UPDATE payments SET status='expired' WHERE code=? AND user_id=? AND status='pending'", a, u.id).changes;
        toast = done ? "Đã huỷ" : "Mã này đã xử lý hoặc hết hạn";
        return await call("editMessageReplyMarkup", { chat_id: chat, message_id: id, reply_markup: { inline_keyboard: [] } }).catch(() => {});
      }
      const p = shop.product(Number(a));
      if (!p || !p.active) { toast = "Sản phẩm này đang ngừng bán"; return; }
      if (k === "c") return await listView(chat, id, p);
      if (k === "p") return await productView(chat, id, p, !!m.photo);
      if (k === "qc") { shop.run("UPDATE users SET state=? WHERE id=?", `qty:${p.id}`, u.id); return await send(chat, `✍️ Nhập số lượng <b>${esc(p.name)}</b> muốn mua:`); }
      const qty = Number(b);
      if (!Number.isInteger(qty) || qty < 1 || qty > 100) return;
      if (p.delivery === "auto" && p.stock < qty) { toast = p.stock ? `Kho chỉ còn ${p.stock}` : "Vừa hết hàng"; return await productView(chat, id, p, !!m.photo); }
      if (k === "q") return await confirmView(chat, id, p, qty, u);
      if (k === "b" && bankReady()) return await payView(chat, shop.createPayment(u.id, { amount: p.price * qty, productId: p.id, qty, unit: p.price }), p.price * qty, `${p.name} × ${qty}`);
      if (k === "w") {
        const key = `${chat}:${id}`; if (used.has(key)) return;
        const r = shop.buy(u.id, p.id, qty); used.add(key); if (used.size > 5000) used.delete(used.values().next().value);
        await show(chat, id, `✅ Đã thanh toán ${vnd(r.order.total)} bằng ví.`).catch(() => {});
        return await afterBuy(r);
      }
    } catch (e) { if (!e.user) throw e; toast = e.message; }
    finally { await call("answerCallbackQuery", { callback_query_id: c.id, text: toast || undefined }).catch(() => {}); }
  }

  /* ---------- Vòng lặp ---------- */
  async function pollTelegram() {
    let active = "";
    while (!stopped) {
      const token = shop.setting("botToken");
      if (!token) { active = ""; status.bot = ""; status.botError = ""; await sleep(1000); continue; }
      try {
        if (token !== active) {
          status.bot = "";
          const me = await call("getMe", {}, 15000, token);
          await call("deleteWebhook", {}, 15000, token); await call("setMyCommands", { commands: COMMANDS }, 15000, token);
          if (shop.setting("offsetBot") !== String(me.id)) { shop.setSetting("offsetBot", me.id); shop.setSetting("offset", 0); }
          active = token; status.bot = me.username;
        }
        const ups = await call("getUpdates", { offset: Number(shop.setting("offset", "0")), timeout: 25, allowed_updates: ["message", "callback_query"] }, 35000, token);
        status.botError = "";
        for (const up of ups) {
          shop.setSetting("offset", up.update_id + 1); // ghi trước khi xử lý: tắt máy giữa chừng cũng không mua lặp
          try { if (up.message) await onMessage(up.message); else if (up.callback_query) await onCallback(up.callback_query); }
          catch (e) { console.error("• Xử lý tin lỗi:", e.message); if (e.user && up.message) await trySend(up.message.chat.id, esc(e.message)); }
        }
      } catch (e) {
        if (stopped) return;
        status.botError = e.status === 401 || e.status === 404 ? "Token bot không đúng" : e.status === 409 ? "Bot này đang chạy ở một chỗ khác, hãy tắt bên kia" : e.message;
        console.error("• Telegram:", status.botError); await sleep(e.status === 401 || e.status === 404 ? 10000 : 3000);
      }
    }
  }
  async function pollSepay() {
    while (!stopped) {
      await sleep(SEPAY_MS);
      try {
        shop.expireOld();
        const token = shop.setting("sepayToken"); if (!token) { status.sepayOk = status.sepayError = ""; continue; }
        const last = shop.setting("sepayLast");
        const r = await fetch(`${SEPAY}/userapi/transactions/list?${new URLSearchParams(last ? { since_id: last, limit: 1000 } : { limit: 100 })}`, { headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, signal: AbortSignal.timeout(20000) });
        if (!r.ok) throw new Error(r.status === 401 ? "Token SePay không đúng" : r.status === 429 ? "SePay báo gọi quá nhanh, sẽ thử lại" : `SePay lỗi ${r.status}`);
        const j = await r.json(); if (!Array.isArray(j.transactions)) throw new Error("SePay trả dữ liệu lạ");
        for (const t of j.transactions.sort((a, b) => Number(a.id) - Number(b.id))) {
          const amount = Math.round(Number(t.amount_in));
          if (amount > 0) { const res = shop.bankIn({ id: String(t.id), amount, content: t.transaction_content || "" }); if (res) await afterPaid(res).catch(e => console.error("• Báo tiền vào lỗi:", e.message)); }
          shop.setSetting("sepayLast", t.id);
        }
        status.sepayOk = new Date().toISOString(); status.sepayError = "";
      } catch (e) { status.sepayError = e.message; console.error("• SePay:", e.message); }
    }
  }
  /* ---------- Logo trên nút: đưa ảnh vào bộ custom emoji của bot ---------- */
  let iconWake = () => {};
  async function uploadIcon(hash) {
    const owner = admins()[0]; if (!owner) throw new Error("Điền ID Telegram của chủ shop trước");
    const suffix = "_by_" + status.bot; let set = shop.setting("emojiSet"), before = [];
    if (set.toLowerCase().endsWith(suffix.toLowerCase())) before = (await call("getStickerSet", { name: set })).stickers; else set = "";
    if (before.length >= 200) { set = ""; before = []; }
    const fd = new FormData(), sticker = { sticker: "attach://icon", format: "static", emoji_list: ["🛍"] };
    fd.append("user_id", String(owner)); fd.append("icon", new Blob([fs.readFileSync(path.join(imageDir, hash + ".png"))], { type: "image/png" }), "icon.png");
    if (set) { fd.append("name", set); fd.append("sticker", JSON.stringify(sticker)); await call("addStickerToSet", fd, 30000); }
    else {
      set = "s" + Date.now().toString(36) + suffix;
      fd.append("name", set); fd.append("title", "Shop icons"); fd.append("sticker_type", "custom_emoji"); fd.append("stickers", JSON.stringify([sticker]));
      await call("createNewStickerSet", fd, 30000); shop.setSetting("emojiSet", set);
    }
    const old = new Set(before.map(s => s.custom_emoji_id)), after = (await call("getStickerSet", { name: set })).stickers;
    const id = (after.find(s => !old.has(s.custom_emoji_id)) || after.at(-1))?.custom_emoji_id;
    if (!id) throw new Error("Telegram chưa trả mã logo");
    shop.run("UPDATE icons SET emoji_id=? WHERE hash=?", id, hash);
  }
  async function pollIcons() {
    while (!stopped) {
      let wait = 5000;
      if (status.bot) for (const { hash } of shop.all("SELECT hash FROM icons WHERE emoji_id='' AND (hash IN (SELECT icon FROM products WHERE deleted=0) OR hash IN (SELECT icon FROM categories))")) {
        try { await uploadIcon(hash); status.iconError = ""; }
        catch (e) {
          if (stopped) return;
          status.iconError = /PEER_ID_INVALID|user not found|chat not found/i.test(e.message) ? "Chủ shop cần bấm Start bot trước" : /STICKERSET_INVALID/i.test(e.message) ? (shop.setSetting("emojiSet", ""), "Bộ logo cũ đã bị xoá, đang tạo lại") : e.message;
          console.error("• Tạo logo:", e.message); wait = 30000; break;
        }
      }
      await new Promise(r => { const t = setTimeout(r, wait); iconWake = () => { clearTimeout(t); r(); }; });
    }
  }
  const cast = { running: false, sent: 0, failed: 0, total: 0 };
  /* ---------- Báo khách có hàng mới ----------
     Đợi 1 phút sau lần nhập cuối rồi gửi một tin chung, để nhập nhiều món liền nhau không thành nhiều tin.
     Danh sách chờ lưu trong dữ liệu nên tắt mở bot giữa chừng vẫn gửi. */
  function restock(productId, added) {
    if (!(added > 0)) return;
    const w = JSON.parse(shop.setting("restock") || '{"ids":[]}');
    shop.setSetting("restock", JSON.stringify({ ids: [...new Set([...w.ids, productId])], at: Date.now() }));
  }
  async function pollRestock() {
    while (!stopped) {
      await sleep(Math.min(5000, RESTOCK_MS));
      try {
        const w = JSON.parse(shop.setting("restock") || "null");
        if (!w || !status.bot || cast.running || Date.now() - w.at < RESTOCK_MS) continue;
        shop.setSetting("restock", "");
        const list = w.ids.map(id => shop.product(id)).filter(p => p?.active && p.stock > 0).slice(0, 20);
        if (list.length) broadcast(`🔔 <b>${esc(shop.setting("shopName") || "Shop")} vừa có thêm hàng!</b>\n\n${list.map(p => `• ${esc(p.name)} · <b>${vnd(p.price)}</b> · còn ${p.stock}`).join("\n")}\n\nBấm để mua ngay:`, { inline_keyboard: list.map(p => [btn(`🛒 ${p.name}`, `p:${p.id}`, p.emoji)]) });
      } catch (e) { console.error("• Báo hàng mới lỗi:", e.message); }
    }
  }
  // markup có sẵn thì text đã là HTML; tin chủ shop tự gõ thì phải escape
  async function broadcast(text, markup) {
    if (cast.running) { const e = new Error("Đang gửi một thông báo khác"); e.user = true; throw e; }
    const ids = shop.all("SELECT id FROM users WHERE blocked=0").map(u => u.id);
    Object.assign(cast, { running: true, sent: 0, failed: 0, total: ids.length });
    (async () => { for (const id of ids) { (await trySend(id, markup ? text : esc(text), markup)) ? cast.sent++ : cast.failed++; await sleep(60); } cast.running = false; })();
  }
  return { status, cast, wakeIcons: () => iconWake(), restock, broadcast, afterPaid, trySend, sendOrder, vnd, esc, start() { pollTelegram(); pollSepay(); pollIcons(); pollRestock(); }, stop() { stopped = true; } };
};
