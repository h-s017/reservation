# 正式預約 D1 遷移（獨立於 Worker 部署）

正式 D1: hana-course-production。此流程只對 wrangler.production.toml 所列的正式資料庫 UUID 執行經審核的指定增量 SQL，不會自動執行歷史 migration。既有 Worker 部署 Token、環境及付款流程不變。

## 一次性管理者設定（不在聊天、程式碼或公開 repo 貼上 Token）

1. Cloudflare 控制台 → Manage account → Settings → Access management → Account API tokens。新增自訂 Account API token，名稱 HANA D1 migration，權限僅 Account > D1 > Write (Edit)，只選 HANA 所在的 Cloudflare 帳號。建議設定有效期限並安排輪替。D1 權限通常是帳號範圍，可讀寫帳號下 D1 資料庫；若介面允許更細限制，選最小範圍。不要授予 Workers、DNS、帳號管理或建立其他 Token 的權限。
2. GitHub h-s017/reservation → Settings → Environments → New environment，建議名稱 d1-production。限制 Deployment branches 為 main，在 Required reviewers 選 HANA 管理者（若一人維護，勿啟用 Prevent self-review，否則無法自行批准）。啟用時需要有權限的管理者。
3. 在該 environment 的 Environment secrets 新增 CLOUDFLARE_D1_API_TOKEN（Cloudflare 提供的新 Token）及 CLOUDFLARE_ACCOUNT_ID（Cloudflare 帳號 ID，不是 D1 database ID）。直接貼入 GitHub Secrets，不送到聊天室、不儲存到 repo。
4. GitHub Actions → D1 production migration → Run workflow，選 main、指定 migration、mode=check。這會只查詢課程及場次統計，不修改資料。不顯示個資、Token 或訂單內容。
5. 檢查結果後，用 mode=apply，confirmation 欄填寫 APPLY 0014_practice_30ml.sql。若有環境保護，按 GitHub 的 Review deployments 批准。成功後以正式預約網頁驗證 30ml 日期頁。

## 安全與日後擴充

- 手動觸發，main 限制，獨立環境，contents: read，並行互斥。預設 check。正式 API 只接受已定義的資料庫 UUID、SQL 檔名與固定 SHA256；不接受任意 SQL 或路徑。
- 0014 只新增 Standard Work 30ml/NT$1,350 與對應場次，保留既有價格、訂單及名額。可重複執行，既有場次不覆寫；如有衝突或無可預約日期，停止。
- 不把個資、原始 API 回應、Token 寫入日誌；不會自動付款或建立訂單。
- 新增後續遷移時必須先做離線資料庫測試，另經程式碼審查擴充核准檔案/校驗值與對應前後驗證；不要改成可輸入任意遠端 SQL。
- 如果 API 回傳錯誤或 post-check 未通過，先確認正式資料狀態，再決定是否重試，不要直接重做整套歷史 migration。
