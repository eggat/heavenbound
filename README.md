# Heavenbound

[開啟 Heavenbound 正式網站](https://eggat.github.io/heavenbound/)

Heavenbound 提供繁體中文的作品車號查詢與車友推薦。輸入車號即可檢視作品標題及縮圖，再開啟 nhentai、Wnacg、JM 或 Pixiv。支援手動選站與 N、W、JM、P 前綴。自動判斷時，六位以內走 N 站，七位走 JM，八位以上走 Pixiv。W 站請加 W 前綴或手動選擇。相同號碼可在不同平台各有一筆推薦。

推薦公開給所有訪客瀏覽。正式站新增及投票可使用站內帳密或 GitHub 登入，伺服器以帳號去重，第三個不同帳號投「不推薦」時會在同一筆資料庫交易中移除該項推薦。管理員可直接下架推薦。下架後可重新推薦，票數重新計算。同一平台的同一車號同時只會顯示一筆。同一人使用多個帳號仍可能各投一票。站內帳密不要求提供電子郵件。新密碼為 8 至 72 字元，只接受英文字母、數字與半形符號。目前無自助重設密碼。縮圖取自作品來源。來源若暫時封鎖或回傳驗證頁，卡片會顯示「縮圖暫無」，並保留作品連結。深淺色偏好儲存在目前瀏覽器。

## 本機預覽

雙擊「開啟預覽.cmd」，或在此資料夾執行 `node preview.mjs`，接著開啟 <http://127.0.0.1:8787/>。需要 Node.js 24 以上版本。本機測試模式使用 SQLite，右上角可以切換三個測試帳號。資料在 `.preview/`，且未納入 Git。

## GitHub Pages

將專案推送至 GitHub 後，在 Settings → Pages 選 Deploy from a branch，再選 `main` 與 `/docs`。可參考 [GitHub Pages 官方說明](https://docs.github.com/en/pages/getting-started-with-github-pages/configuring-a-publishing-source-for-your-github-pages-site)。

## 啟用正式站的推薦

1. 在 Supabase 建立專案，於 SQL Editor 執行 `supabase/schema.sql`。
2. 在 GitHub 建立 OAuth App，Homepage URL 填正式網站。Authorization callback URL 填 Supabase GitHub Provider 畫面所列的 callback URL。
3. 在 Supabase Authentication → Sign In / Providers 啟用 GitHub，把 OAuth App Client ID 與 Client Secret 填入 Supabase。保留新使用者登入功能，並設定 Authentication → URL Configuration 的 Site URL 與 Redirect URL 為正式網站的根路徑（含結尾斜線）。參見 [Supabase GitHub 登入說明](https://supabase.com/docs/guides/auth/social-sign-in/auth-github)。
4. 在 `docs/assets/config.mjs` 填入 Supabase Project URL 及 Publishable Key，再推送。OAuth Client Secret 和 Supabase Secret Key 只放在後端設定。
5. 開啟正式網站，使用 GitHub 登入後新增推薦，重新整理確認保留。使用不同 GitHub 帳號測試投票。

## 部署縮圖解析函式

作品標題與 N 站及 W 站的封面由 Supabase Edge Function 解析。從 `supabase/functions/ride-covers/index.ts` 部署 `ride-covers`，並關閉該函式的 Verify JWT with legacy secret，讓公開推薦區的訪客也能看到封面。來源無法提供標題時，推薦者可以補填。JM 查詢會在來源無法提供標題時使用推薦區已公開的對應標題。庫內不儲存使用者上傳的圖片。若使用其他 GitHub Pages 網域，請同步更新函式中的 `allowedOrigins`。

站內註冊由 ride-register 提供，部署時須停用該函式的舊版 JWT 驗證。保留 Supabase 電子郵件確認，只有註冊函式會建立已確認的站內帳號。管理員以 `ride_private.admin_account` 名單中的使用者 UUID 判定。只有最高權限管理員可在帳號選單新增或撤銷其他管理員的權限，無法撤銷自己的權限或最高權限管理員的權限。一般管理員可以直接下架推薦作品。資料庫會記錄作品下架及權限變更的操作者與時間，操作紀錄限最高權限管理員查看。

最高權限管理員也能在帳號選單查看登入日誌。資料庫在成功建立登入工作階段時記錄帳號、登入方式與時間，登出後仍保留紀錄。啟用時會補入仍保留的工作階段，以及其他帳號最後一次登入的已知時間，並在介面標示歷史紀錄。啟用前的完整登入歷史無法回溯。
