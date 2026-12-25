# ShopBot: bot Telegram bán hàng số tự động

## Mở bán lần đầu

1. **Chạy bot**: bấm đúp `Chay-Bot.bat`. Trang quản lý tự mở ở http://127.0.0.1:5180, đặt mật khẩu lần đầu.
2. **Tạo bot Telegram**: nhắn @BotFather, gõ `/newbot`, đặt tên. Dán token vào **Cài đặt → Token bot**.
3. **Nhận báo đơn**: nhắn `/id` cho bot của bạn, dán số đó vào **ID Telegram của chủ shop**.
4. **Nhận tiền**: điền ngân hàng, số tài khoản, tên chủ tài khoản.
5. **Tự nhận biết tiền vào**: tạo tài khoản ở sepay.vn, liên kết ngân hàng, tạo API token rồi dán vào **Token SePay**.
   Chưa có SePay vẫn bán được: vào **Tiền vào** bấm **Đã nhận tiền** cho từng khoản.
6. **Thêm hàng**: **Hàng hoá → Thêm sản phẩm**, rồi bấm **Kho** để dán hàng, mỗi dòng một món. Ảnh và hướng dẫn sử dụng điền ngay trong form này; hướng dẫn được bot tự gửi sau khi giao hàng.

## Logo trên nút (giống các shop lớn)

- Danh mục: **Hàng hoá → Danh mục → Sửa logo**. Món lẻ: chọn **Ảnh sản phẩm** trong form sản phẩm.
- Điều kiện của Telegram: tài khoản đã tạo bot ở @BotFather phải có **Telegram Premium**. Không có thì menu vẫn chạy, chỉ thiếu logo.
- Điền ID chủ shop trong Cài đặt và bấm Start bot trước, vì bộ logo được tạo dưới tên tài khoản đó.
- Món để trống ô Danh mục sẽ nằm thành hàng riêng dưới lưới danh mục.

## Quản lý hàng ngay trong Telegram (chỉ chủ shop)

- `/kho`: xem tồn kho và ID sản phẩm
- `/them 3` rồi xuống dòng, mỗi dòng một món: nhập hàng cho sản phẩm số 3

## Tiền chạy thế nào

- Tiền khách chuyển luôn vào ví trong bot trước, rồi bot mới trừ ví để mua.
- Hết hàng, chuyển thiếu hoặc chuyển trễ: tiền nằm trong ví, khách mua lại được.
- Khách ghi sai nội dung: khoản đó hiện "Không có mã" ở **Tiền vào**, bạn cộng tay ở tab **Khách**.

## Bot thứ hai

- Bấm đúp `Chay-Bot-2.bat`, trang quản lý ở http://127.0.0.1:5181. Hai bot chạy cùng lúc được, mỗi bot một cửa sổ.
- Bot 2 dùng chung code nhưng kho, khách, đơn, số dư, mật khẩu nằm riêng trong `data2`.
- Phải tạo bot mới ở @BotFather và dán token mới. Dùng chung token với bot 1 thì cả hai cùng lỗi.
- Dùng chung ngân hàng và SePay được: mỗi bot tự nhận mã của mình. Tiền của bot kia sẽ hiện "Không có mã" ở **Tiền vào**, đừng cộng tay lần nữa.
- `Len-VPS.bat` chỉ đưa bot 1 lên VPS.

## Cần nhớ

- Tắt máy hoặc đóng cửa sổ là bot dừng. Muốn bán 24/7 thì để trên VPS.
- Chỉ chạy bot ở một nơi mỗi lúc.
- Hàng, đơn, số dư và token nằm trong `data/shop.db`, ảnh sản phẩm trong `data/images`. Tắt bot rồi chép cả thư mục `data` để sao lưu. Đừng gửi thư mục này cho ai.
- Quên mật khẩu trang quản lý: tắt bot, mở PowerShell trong thư mục này và chạy
  `node -e "require('./shop')('data/shop.db').run('DELETE FROM settings WHERE key=?','password')"`, rồi mở lại để đặt mật khẩu mới.

Kiểm tra lại code sau khi sửa: `npm test`
