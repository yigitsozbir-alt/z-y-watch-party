# Z&Y — *Two hearts. One screen.*

Yiğit ve Zümra'nın iki ayrı iPhone'dan aynı YouTube videosunu aynı anda
izlediği, yalnızca ikisine açık bir web uygulaması.

- Özel oda: yalnızca iki kişi girebilir (Supabase Auth + RLS).
- YouTube bağlantısı yapıştır, video iki telefonda da açılsın.
- Oynat / duraklat / ileri-geri sarma senkronu (bizim düğmeler **ve** YouTube'un kendi kontrolleri).
- Gerçek zamanlı sohbet, emoji tepkileri, çevrimiçi / son görülme durumu.
- Sayfa yenilenince video ve konum korunur; bağlantı kopunca yeniden bağlanır ve yakalar.
- iPhone otomatik oynatmayı engellerse tek dokunuşluk "… ile izlemeye katıl" düğmesi.

Video doğrudan YouTube'dan oynar; sunucu video taşımaz. Supabase yalnızca küçük
oynatma olaylarını, sohbeti ve tepkileri taşır.

## Nasıl çalışıyor (kısaca)

| Parça | Dosya |
|---|---|
| Senkron motoru (çerçeveden bağımsız, birim testli) | `src/lib/sync/engine.ts` |
| Supabase bağlantısı (Auth, özel Realtime kanalı, kalıcı durum) | `src/lib/supabase-backend.ts` |
| Veritabanı, RLS, Realtime yetkileri | `supabase/migrations/20261217150000_zy_init.sql` |
| Ekranlar | `src/components/*` |

- Odanın tek bir ortak durumu var: `{video, oynuyor mu, konum, sunucu-saatine göre zaman, olay kimliği}`.
  Her işlem yeni bir olay kimliğiyle yeni bir durum üretir; en yeni durum kazanır
  (last-writer-wins). Böylece iki telefon her zaman aynı duruma yakınsar.
- **Yankı / döngü önleme:** görülen olay kimlikleri atılır, kendi cihazından gelen yayınlar atılır,
  motorun kendi komutlarından sonra oynatıcı geri bildirimleri kısa süre "kullanıcı isteği" sayılmaz.
  Bu sürede yalnızca odanın konumundan *uzaklaşan* bir sıçrama (kullanıcının sarması) ve
  gerçek oynatmadan sonra gelen bir duraklatma kullanıcıya sayılır.
- **Saat:** telefonların saati farklı olabilir; uygulama sunucu saatiyle farkı ölçer (`zy_now_ms`)
  ve tüm zamanlamayı ona göre yapar. Saat eşitlenmeden oynatıcı kurulmaz.
- **Periyodik kontrol:** 250 ms'de bir sapma ölçülür; 1 sn'den fazla sapma iki kez üst üste görülürse
  oynatıcı odanın konumuna alınır. 15 sn'de bir veritabanındaki durumla karşılaştırılır.
- Yeni katılan / sayfayı yenileyen cihaz durumu veritabanından ve diğer telefondan alır.

## Güvenlik

- Giriş: Supabase Auth e-posta + şifre. Uygulamada kişi adını seçer, **erişim kodu** = o kişinin
  Supabase şifresidir (Supabase'de bcrypt ile saklanır, deneme sayısı sınırlıdır).
- Oda üyeliği: `room_members` tablosundaki iki e-posta. Üyelik yalnızca **onaylı**, silinmemiş,
  banlanmamış hesaplar için geçerlidir.
- RLS üç tabloda da açık; yabancı bir hesap ya da anonim kullanıcı hiçbir satırı göremez/yazamaz.
  Mesajın gönderen bilgisi sunucuda tetikleyiciyle yazılır (taklit edilemez).
- Realtime kanalı `room:zy` **özel** kanaldır; yayın ve presence `realtime.messages` üzerindeki
  RLS kurallarıyla yalnızca iki üyeye açıktır.
- İstemcide yalnızca herkese açık anon/publishable anahtar vardır. `service_role` anahtarı hiçbir yerde kullanılmaz.
- Güvenlik başlıkları: `frame-ancestors 'none'`, `X-Frame-Options: DENY`, `nosniff`, HSTS, Permissions-Policy.

## Kurulum

### 1. Supabase

1. [supabase.com](https://supabase.com) → yeni proje (bölge olarak size yakın olanı seçin, ör. Frankfurt).
2. **SQL Editor** → `supabase/migrations/20261217150000_zy_init.sql` dosyasının tamamını yapıştırıp çalıştırın.
   (CLI kullanıyorsanız: `supabase link` sonra `supabase db push`.)
3. **Authentication → Users → Add user → Create new user**, iki kez:
   - `yigit@zy.example.com` — şifre: Yiğit'in erişim kodu — **Auto Confirm User** işaretli
   - `zumra@zy.example.com` — şifre: Zümra'nın erişim kodu — **Auto Confirm User** işaretli

   Erişim kodu en az 6 karakter olmalı; tahmin edilemeyecek, 10+ karakterlik bir şey seçin.
   `zy.example.com` gerçek bir alan adı değildir, e-posta gönderilmez; kodu değiştirmek için
   aynı ekrandan şifreyi güncellemeniz yeterli. Gerçek e-posta kullanmak isterseniz
   `room_members` tablosundaki adresleri ve aşağıdaki isteğe bağlı ortam değişkenlerini de değiştirin.
4. **Authentication → Sign In / Providers**: *Allow new users to sign up* → **kapalı**.
5. **Realtime → Settings**: *Allow public access* → **kapalı** (yalnızca özel kanallar çalışsın).
6. **Project Settings → API**: Project URL ve anon (ya da publishable) anahtarı kopyalayın.

### 2. Ortam değişkenleri

`.env.example` dosyasına bakın.

| Değişken | Zorunlu | Açıklama |
|---|---|---|
| `NEXT_PUBLIC_SUPABASE_URL` | evet | `https://<ref>.supabase.co` |
| `NEXT_PUBLIC_SUPABASE_ANON_KEY` | evet* | anon anahtar (*ya da `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY`) |
| `NEXT_PUBLIC_ZY_YIGIT_EMAIL` | hayır | varsayılan `yigit@zy.example.com` |
| `NEXT_PUBLIC_ZY_ZUMRA_EMAIL` | hayır | varsayılan `zumra@zy.example.com` |

Değişkenler yoksa uygulama "Yapılandırma eksik" ekranı gösterir.

### 3. Yerelde çalıştırma

```bash
npm install
cp .env.example .env.local   # değerleri doldurun
npm run dev                  # http://localhost:3000
```

Aynı Wi-Fi'deki telefondan denemek için: `npm run dev -- -H 0.0.0.0` ve telefonda
`http://<bilgisayarın-IP>:3000`.

### 4. Vercel'e dağıtım

1. Vercel → **Add New → Project** → bu GitHub deposunu içe aktarın (Framework: Next.js, ayarlar varsayılan).
2. **Environment Variables**: yukarıdaki değişkenleri ekleyin (Production + Preview).
3. **Deploy**. Node 20.9 veya üstü gerekir (Vercel varsayılanı uygundur).
4. İsteğe bağlı: Supabase → Authentication → URL Configuration → *Site URL* olarak Vercel adresini yazın.

Telefonda: Safari'de Vercel adresini açın → kişinizi seçin → erişim kodunu girin.
Paylaş → *Ana Ekrana Ekle* ile uygulama gibi açılır.

## Testler

```bash
npm run typecheck && npm run lint
npm test                 # senkron motoru + YouTube bağlantı ayrıştırıcı (Vitest)
npm run test:e2e         # iki "telefon" ile uçtan uca testler (Playwright, test derlemesi)
npm run test:db          # RLS / yetki testleri — yalnızca BOŞ, yerel bir PostgreSQL'e karşı
```

- `test:e2e`, `NEXT_PUBLIC_ZY_TEST_MODE=1` ile ayrı bir derleme (`.next-test`) kurar. Bu derlemede
  YouTube ve Supabase yerine tarayıcı içinde çalışan sahte bir oynatıcı ve sahte bir arka uç
  kullanılır (test erişim kodu `1234`). Bu kod gerçek derlemeye girmez.
- `test:db`, `zy_rls_test` adlı bir veritabanını silip yeniden kurar; Supabase projenize
  **bağlamayın**. Örnek: `PGHOST=/var/run/postgresql PGUSER=postgres npm run test:db`.

## Bilinen sınırlar

- Gerçek iPhone / Safari, gerçek YouTube ve gerçek bir Supabase projesiyle henüz denenmedi
  (geliştirme ortamında bu servislere erişim yoktu). Uçtan uca testler Chromium'da iPhone 13
  öykünmesiyle, sahte oynatıcı ve sahte arka uçla çalıştı; SQL, Supabase'in auth/realtime
  şemalarını taklit eden yerel PostgreSQL 16'da doğrulandı.
- Bazı videoların sahibi gömülü oynatmayı kapatır (YouTube hata 101/150); uygulama bunu söyler.
- iOS, otomatik oynatmaya izin vermezse ilk oynatma için bir dokunuş gerekir.
- iOS arka plandaki sekmede videoyu durdurur; uygulamaya dönünce oda konumuna geri senkronlanır.
