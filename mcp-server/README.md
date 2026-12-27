# سرور MCP پروژه‌بان — Projeban MCP Server

<div dir="rtl">

**ساختهٔ تورج محسنی — [torajmohseni.ir](https://torajmohseni.ir)**

این پوشه سرور ابری پروژه‌بان است: یک Cloudflare Worker با پایگاه‌دادهٔ D1 که دو کار می‌کند:

1. داده‌های اپ پروژه‌بان (پروژه‌ها، فازها، تسک‌ها، ایده‌ها، تقویم، لینک‌ها و گاوصندوق) را بین گوشی و ابر همگام می‌کند.
2. یک سرور MCP دارد تا دستیار هوش مصنوعی‌ات (Claude و هر کلاینت MCP دیگر) مستقیم داخل پروژه‌بان کار کند: پروژه و تسک بسازد، برنامهٔ روزت را بچیند و حتی محتوای اینستاگرام هر پروژه را زمان‌بندی کند. در حال حاضر **۶۴ ابزار MCP** دارد.

هر کس سرور خودش را روی اکانت Cloudflare خودش بالا می‌آورد؛ داده‌ها روی اکانت خودت می‌مانند و هیچ‌کس دیگری به آن‌ها دسترسی ندارد. برای ورود نیازی به OAuth نیست: اولین کسی که توکن را «claim» کند صاحب سرور می‌شود و فقط هش توکن ذخیره می‌شود.

## پیش‌نیازها

- یک اکانت رایگان [Cloudflare](https://dash.cloudflare.com/sign-up)
- [Node.js](https://nodejs.org) نسخهٔ ۱۸ یا بالاتر روی کامپیوترت
- اپ پروژه‌بان روی گوشی (از [صفحهٔ ریلیزها](https://github.com/ersan0874/projeban-releases/releases) دانلودش کن)

## قدم ۱ — گرفتن کد و نصب ابزارها

```sh
git clone https://github.com/ersan0874/projeban-releases.git
cd projeban-releases/mcp-server
npm install
```

## قدم ۲ — وصل شدن به Cloudflare

```sh
npx wrangler login
```

مرورگر باز می‌شود و اجازه می‌دهی. بعد دو مقدار زیر را از داشبورد Cloudflare بردار:

- **Account ID**: در داشبورد، سمت راست صفحهٔ اصلی اکانتت نوشته شده.
- **API Token**: از My Profile ← API Tokens ← Create Token؛ دسترسی‌های `Workers Scripts: Edit` و `D1: Edit` و `Account Settings: Edit` را بده.

بعد آن‌ها را در ترمینال ست کن (مقدارهای خودت را جایگزین کن):

```sh
export CLOUDFLARE_ACCOUNT_ID="شناسهٔ اکانت تو"
export CLOUDFLARE_API_TOKEN="توکن تو"
```

> این توکن را مثل رمز نگه دار؛ جایی منتشرش نکن.

## قدم ۳ — انتشار سرور

```sh
npm run deploy
```

این دستور خودش همه‌چیز را انجام می‌دهد: پایگاه‌دادهٔ D1 به اسم `projeban` را پیدا یا درست می‌کند، جدول‌ها را می‌سازد (migrationها)، اگر اکانتت زیردامنهٔ workers.dev ندارد یکی ثبت می‌کند و Worker را منتشر می‌کند. آخر کار آدرس سرورت را چاپ می‌کند، چیزی شبیه:

```
https://projeban.<subdomain>.workers.dev
```

همین دستور را هر وقت نسخهٔ تازه‌ای آمد دوباره بزن؛ داده‌هایت سر جایشان می‌مانند.

## قدم ۴ — وصل کردن اپ پروژه‌بان

1. در اپ برو به **تنظیمات ← همگام‌سازی** (بخش MCP / سرور ابری).
2. آدرس سرور را که در قدم ۳ گرفتی وارد کن و وصل شو.
3. اپ خودش یک توکن امن می‌سازد و سرور را به نام تو claim می‌کند؛ از این لحظه فقط تو صاحب سروری. داده‌های گوشی‌ات با سرور همگام می‌شوند و آدرس MCP تو داخل اپ نشان داده می‌شود، به این شکل:

```
https://projeban.<subdomain>.workers.dev/t/<token>/mcp
```

> این آدرس مثل رمز است، چون توکن داخلش است. فقط به دستیار هوش مصنوعی خودت بده.

اگر دستی claim کردی (بدون اپ)، این‌طوری است؛ توکن باید حداقل ۳۲ حرف باشد:

```sh
curl -X POST https://projeban.<subdomain>.workers.dev/api/claim \
  -H 'Content-Type: application/json' \
  -d "{\"token\":\"$(openssl rand -hex 24)\"}"
```

## قدم ۵ — وصل کردن دستیار هوش مصنوعی

- **claude.ai**: Settings ← Connectors ← Add custom connector؛ آدرس MCP قدم ۴ را بده و بخش OAuth را خالی بگذار.
- **Claude Code**:

```sh
claude mcp add --transport http projeban https://projeban.<subdomain>.workers.dev/t/<token>/mcp
```

- هر کلاینت MCP دیگری که Streamable HTTP پشتیبانی کند هم با همین آدرس وصل می‌شود؛ یا با آدرس بدون توکن (`.../mcp`) و هدر `Authorization: Bearer <token>`.

## قدم ۶ — تست

از دستیارت بپرس: «پروژه‌های پروژه‌بانم را لیست کن». اگر لیست پروژه‌ها آمد، همه‌چیز درست وصل شده. سلامت سرور را هم می‌توانی در مرورگر ببینی: آدرس سرور را باز کن، باید `{"ok":true,"name":"projeban","claimed":true}` ببینی.

## نکته‌ها و عیب‌یابی

- **منطقهٔ زمانی**: تاریخ‌ها با `TIMEZONE` در `wrangler.jsonc` حساب می‌شوند (پیش‌فرض `Asia/Tehran`). عوضش کردی، دوباره `npm run deploy` بزن.
- **`not claimed` (خطای 503)**: هنوز هیچ توکنی claim نشده؛ قدم ۴ را انجام بده.
- **`unauthorized` (خطای 401)**: توکن اشتباه است. اگر توکن را گم کردی، ردیف `token_hash` را از جدول `meta` پاک کن و دوباره claim کن:

```sh
npx wrangler d1 execute projeban --remote --command "DELETE FROM meta WHERE key='token_hash'"
```

- **`already claimed` (خطای 409)**: سرور قبلاً claim شده؛ با همان توکن قبلی وصل شو یا طبق بالا ریستش کن.
- **اینستاگرام**: ابزارهای اینستاگرام هر پروژه از داخل اپ وصل می‌شوند (کلید سرویس اینستاگرام را خود اپ روی سرور خودت ذخیره می‌کند؛ در کد و آدرس MCP دیده نمی‌شود).
- **گاوصندوق رمزها**: رمزها فقط وقتی از اپ اشتراکشان را روشن کنی به سرور می‌رسند و دیدن/تغییرشان تأیید روی گوشی می‌خواهد.
- **توسعهٔ محلی**:

```sh
npx wrangler d1 migrations apply projeban --local
npm run dev   # http://127.0.0.1:8787
```

## سازنده

ساختهٔ **تورج محسنی** — [torajmohseni.ir](https://torajmohseni.ir) · اپ پروژه‌بان و ریلیزهایش: [projeban-releases](https://github.com/ersan0874/projeban-releases)

</div>

---

## English summary

**Built by Toraj Mohseni — [torajmohseni.ir](https://torajmohseni.ir)**

The Projeban cloud server: a Cloudflare Worker + D1 database that (1) syncs the Projeban app's data and (2) exposes an MCP endpoint (64 tools: projects, tasks, calendar, vault, per-project Instagram) for Claude and other MCP clients. You deploy your own instance on your own Cloudflare account; your data stays yours. No OAuth — the first token to claim the server owns it, and only the token hash is stored.

```sh
git clone https://github.com/ersan0874/projeban-releases.git
cd projeban-releases/mcp-server
npm install
npx wrangler login
export CLOUDFLARE_ACCOUNT_ID="<your account id>"
export CLOUDFLARE_API_TOKEN="<token with Workers Scripts:Edit, D1:Edit, Account Settings:Edit>"
npm run deploy   # creates the D1 database, applies migrations, deploys, prints your URL
```

Then open the Projeban app → Settings → Sync, enter your server URL (`https://projeban.<subdomain>.workers.dev`); the app generates a token, claims the server, and shows your MCP URL (`.../t/<token>/mcp` — treat it like a password). Add that URL as a custom connector in claude.ai (OAuth empty), or `claude mcp add --transport http projeban <url>` in Claude Code. Verify by asking your assistant to list your Projeban projects. Time zone is the `TIMEZONE` var in `wrangler.jsonc` (default `Asia/Tehran`).
