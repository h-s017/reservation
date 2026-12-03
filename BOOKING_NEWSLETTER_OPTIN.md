# 《氣味通信》｜預約課程時選填訂閱（2026-12-03）

## 已完成、尚未對顧客開放

- 預約網站 Step 04 的「我願意訂閱 Hana Scent Artist《氣味通信》」核取方塊：**預設未勾選**，尚未完成後端設定時保持隱藏；未勾選仍可正常預約。
- 文案告知透過 Email 不定期提供香氛知識、氣味創作、課程與活動資訊、可隨時退訂，連至官網隱私政策。
- 預約 Worker 接收嚴格布林值 `newsletterOptIn`，只有明確 `true` 才在 D1 同筆訂單交易中建立獨立的同意紀錄；`false`、舊版表單、競賽預約及人工建立訂單都不自動訂閱。
- D1 同意記錄表為 `order_newsletter_consents`，只存訂單 ID、同意版本及時間、同步狀態；不將個資放在公開 GitHub。
- 既有金流驗證仍是唯一付款完成依據。Worker 排程每十分鐘只處理 `PAID`、尚未取消／申請退款的有效訂單，採用重試、租約與冪等設計。
- Supabase `hanascent-cms` 的私有 `reservation_newsletter_receipts` 與 `reservation-newsletter-enroll` Edge Function 已建立，只有持獨立伺服器密鑰的預約 Worker 才可呼叫。檢查既有 email 訂閱、退訂紀錄，不覆蓋仍有效的拒收意願。新來源 `source='course-booking'`。
- HANA FOCUS 訂閱管理預覽分支已增加「課程預約勾選」來源篩選，但尚待該網站既有發布核准。
- 未設定跨系統憑證、正式 D1 migration 及啟用旗標前，**新核取方塊不會在正式預約網站顯示，也不會同步任何顧客資料**。訂閱與寄送電子報是兩件事；Resend 群發另行設定，不會因這次變更自動寄送。

## 上線前必須完成（保持先後順序）

1. 在 Cloudflare D1 的**正式**資料庫 `hana-course-production` 套用 migration：
   `payment-worker/migrations/0013_newsletter_optin.sql`。
   確認資料表存在，**不要**重跑其他可能覆寫正式訂單的初始資料 migration。
2. 分別在 Cloudflare Worker `hana-course-production` 與 Supabase 專案 `uzqaodfmnrjrsbvxhlmh` 的 Edge Functions Secrets，設定相同的長隨機 `RESERVATION_NEWSLETTER_TOKEN`（至少 50 字元）；僅以管理介面／CLI Secrets 儲存，**不得放在程式庫、前端或聊天室**。本憑證與 `RESEND_API_KEY` 不同，不得混用。
3. 檢查 Supabase Edge Function `reservation-newsletter-enroll` 以拒絕無密鑰請求、已付款測試訂單能回覆 `subscribed`／`already_subscribed`，以及退訂後拒絕重播舊訂單的同意。
4. 完整驗收後，在 `payment-worker/wrangler.production.toml` 的 `[vars]` 設定 `NEWSLETTER_OPTIN_ENABLED = "true"`，由既有受審核 GitHub Actions 發布。**現在不要設定這個旗標**。本變數與密鑰必須同時存在，Worker 會查詢 D1 表是否已就緒，才回傳 `/api/capabilities` 的 `newsletterOptInAvailable:true`。
5. 用經明確同意的測試 Email 完成「不勾選仍可訂購／勾選但未付款不加入／付款成功加入／重複通知不重複加入／取消或退款不加入／已退訂不被舊同意重新加入／新同意可正常加入」等端對端測試。
6. 正式電子報要寄出，仍須完成另外一套 Supabase → Resend Contacts 的金鑰、群組及退訂 Webhook 設定；這次沒有啟用自動群發。

## 使用者看見的訂閱說明

> ☐ 我願意訂閱 Hana Scent Artist《氣味通信》。不定期透過 Email 分享香氛知識、氣味創作、課程與活動資訊。可隨時取消訂閱；不勾選也不影響課程預約。

備註：顧客在報名時勾選，系統記錄原訂單的同意時間；**正式付款成功後**才觸發加入既有 email_subscribers 名單（不是將未完成訂單視為有效訂閱）。歷史訂單不回填，不更動現有學員訂閱偏好。

## 自動測試與發布

- 測試：`payment-worker/test/newsletter-optin.test.mjs`；GitHub Actions「Payment safety tests」執行後確認。
- Worker 網站：`https://reservation.hanascent.com/`；能力檢查 `https://hana-course-production.hana-reservation-payment.workers.dev/api/capabilities`。
- HANA FOCUS：`h-s017/hana-focus` 分支 `hana-focus-preview`，在「氣味通信訂閱管理」新增來源 `course-booking`。
- Supabase SQL：`h-s017/official_site/supabase/reservation-newsletter-enroll.sql`。
- Supabase Edge：`h-s017/official_site/supabase/functions/reservation-newsletter-enroll/index.ts`。
