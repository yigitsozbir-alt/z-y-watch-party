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
| Oynatıcı sözleşmesi (`MediaPlayerAdapter`) ve YouTube oynatıcısı | `src/lib/media/` |
| Veritabanı, RLS, Realtime yetkileri | `supabase/migrations/20261217150000_zy_init.sql` |
| Ekranlar | `src/components/*` |
| Gecikme ölçümü (`?debug=1`) | `src/lib/debug/measure.ts`, `src/components/DebugPanel.tsx` |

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

1. [supabase.com](https://supabase.com) → yeni proje (bölge olarak size yakın olanı seçin, ör. Central EU / Frankfurt).
   Ücretsiz planda, sahibi ya da yöneticisi olduğunuz tüm organizasyonlarda toplam **2 aktif proje**
   sınırı vardır (duraklatılmış projeler sayılmaz). Ücretsiz projeler 7 gün boyunca az kullanılırsa
   duraklatılır; panelden **Resume project** ile yeniden açılır.
2. **İki giriş adresini seçin.** Supabase Auth `example.com` gibi örnek/test alan adlarını kabul etmez
   (*"Example and test domains are currently not supported"*), bu yüzden koddaki varsayılan
   `yigit@zy.example.com` / `zumra@zy.example.com` gerçek projede çalışmaz. Gerçek alan adlı iki adres
   kullanın (uygulama hiç e-posta göndermez). Adresler sayfanın JavaScript'inde görünür; bu iş için
   ayrı adresler tercih edin. Aynı iki adres **üç yerde** aynı olmalı: `room_members` tablosu,
   Supabase Auth kullanıcıları ve `NEXT_PUBLIC_ZY_YIGIT_EMAIL` / `NEXT_PUBLIC_ZY_ZUMRA_EMAIL`.
3. **SQL Editor** → `supabase/migrations/20261217150000_zy_init.sql` dosyasının tamamını yapıştırın,
   `room_members` ekleme satırındaki iki adresi kendi adreslerinizle değiştirip çalıştırın.
   (CLI kullanıyorsanız: `supabase link` sonra `supabase db push`.) Adresleri değiştirmeden
   çalıştırdıysanız SQL Editor'da düzeltin:

   ```sql
   update public.room_members set email = 'YIGIT_ADRESI' where room_id = 'zy' and slot = 'yigit';
   update public.room_members set email = 'ZUMRA_ADRESI' where room_id = 'zy' and slot = 'zumra';
   ```
4. **Authentication → Users → Add user → Create new user**, iki kez:
   - Yiğit'in adresi — şifre: Yiğit'in erişim kodu — **Auto Confirm User** işaretli
   - Zümra'nın adresi — şifre: Zümra'nın erişim kodu — **Auto Confirm User** işaretli

   Erişim kodu en az 6 karakter olmalı; tahmin edilemeyecek, 10+ karakterlik bir şey seçin.
   Kodu değiştirmek için aynı ekrandan şifreyi güncellemeniz yeterli.
5. **Authentication → Sign In / Providers**: yeni kullanıcı kaydına izin veren ayar
   (*Allow new users to sign up*) → **kapalı**.
6. **Realtime → Settings**: *Allow public access* → **kapalı** (yalnızca özel kanallar çalışsın).
7. **Project Settings → API Keys**: Project URL ve **publishable** anahtarı (`sb_publishable_...`)
   kopyalayın. Eski `anon` anahtarı yalnızca 2026 sonuna kadar çalışır; yeni kurulumda kullanmayın.
8. **Advisors → Security Advisor**'a bakın. `zy_my_slot`, `zy_is_member`, `zy_whoami`, `zy_touch`
   için "SECURITY DEFINER fonksiyonu oturum açmış kullanıcı çalıştırabilir" uyarısı çıkabilir: bilinçli,
   her biri yalnızca çağıranın kendi üyeliğini okur ya da günceller. Başka bir uyarı çıkarsa yayına
   almadan önce bakın.

### 2. Ortam değişkenleri

`.env.example` dosyasına bakın.

| Değişken | Zorunlu | Açıklama |
|---|---|---|
| `NEXT_PUBLIC_SUPABASE_URL` | evet | `https://<ref>.supabase.co` |
| `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY` | evet | publishable anahtar (`sb_publishable_...`) |
| `NEXT_PUBLIC_SUPABASE_ANON_KEY` | hayır | eski anon anahtar; yalnızca publishable yoksa okunur (2026 sonunda kalkıyor) |
| `NEXT_PUBLIC_ZY_YIGIT_EMAIL` | evet* | Yiğit'in giriş adresi (*yoksa `example.com` varsayılanı kullanılır, gerçek projede çalışmaz) |
| `NEXT_PUBLIC_ZY_ZUMRA_EMAIL` | evet* | Zümra'nın giriş adresi |

Değişkenler derleme sırasında sayfaya gömülür: Vercel'de **ilk dağıtımdan önce** ekleyin, sonradan
değiştirirseniz yeniden dağıtın. Değişkenler yoksa uygulama "Yapılandırma eksik" ekranı gösterir.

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
2. **Environment Variables**: yukarıdaki değişkenleri ekleyin (Production + Preview), Deploy'dan **önce**.
3. **Deploy**. Node sürümü `package.json` içinde `22.x` olarak sabittir; Vercel onu kullanır.
4. Vercel üretim adresini `main` dalından kurar: bu çalışma `main`'e birleştirilmiş olmalı
   (ya da Vercel'de üretim dalını değiştirin).
5. Önizleme adresleri, Vercel'in *Deployment Protection* ayarı açıksa Vercel girişi ister;
   telefonlarda üretim adresini kullanın.
6. İsteğe bağlı: Supabase → Authentication → URL Configuration → *Site URL* olarak Vercel adresini yazın.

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

## Gecikme ölçümü (`?debug=1`)

İki telefonda da adresin sonuna `?debug=1` ekleyip (ör. `https://<site>/?debug=1`) giriş yapın.
Sohbet sütununda **Ölçüm** görünümü açılır (**Sohbet** düğmesiyle geri dönülür). Her oynat /
durdur / konum değişikliği bir satırdır:

| Alan | Anlamı |
|---|---|
| giriş→gönderim | dokunuştan yayına. YouTube'un kendi düğmesiyle duraklatmada ~400 ms bekleme bilerek var: sarma sırasındaki kısa duraklamaları gerçek duraklatmadan ayırır |
| ağ | yayından karşı telefona. Sunucu saatiyle ölçülür, saat eşitleme hatasını içerir; "tek yön ≈" değeriyle karşılaştırın |
| motor | karşı telefonda alındıktan oynatıcıya giden ilk komuta |
| oynatıcı | komuttan oynatıcının yeni durumu göstermesine (YouTube'un kendi payı) |
| toplam | dokunuştan karşı telefonun görüntüsüne |

- Gidiş-dönüş süresi 2 sn'de bir ölçülür; karşı telefon yalnızca onda da `?debug=1` açıksa cevap
  verir. Açık değilse yalnızca bu telefonun payı görünür.
- **Kopyala (JSON)** tüm kayıtları panoya alır (cihaz kimliği ve saat okumaları olmadan); pano
  izni yoksa metin seçilebilir bir kutuda gösterilir.
- Hiçbir şey sunucuya kaydedilmez: ölçüm mesajları yalnızca odanın kanalından (`dbg` yayını)
  gider. `?debug=1` olmadan ölçüm kodu hiç çalışmaz.

## Bilinen sınırlar

- Gerçek iPhone / Safari, gerçek YouTube oynatımı ve supabase.com'daki bir projeyle henüz
  denenmedi. Uçtan uca testler Chromium'da iPhone 13 öykünmesiyle, sahte oynatıcı ve sahte arka
  uçla çalıştı. Migration, RLS ve Realtime yetkilendirmesi ayrıca yerel Supabase yığınında
  (`supabase start`: Postgres 17, Auth, PostgREST, Realtime) gerçek istemciyle doğrulandı; üretim
  derlemesi bu yığına bağlanıp iki tarayıcıda giriş, çevrimiçi durumu, sohbet, tepki, yenileme ve
  yeniden bağlanma denendi. Video akışına o ortamdan erişilemediği için oynatmanın kendisi denenmedi.
- Bağlantı aniden koparsa (uçak modu, tünel) karşı taraf yaklaşık 1 dakika daha "çevrimiçi"
  görünebilir: Realtime sunucusu kopan bağlantıyı bu sürede fark eder. Sekme kapatılınca durum
  hemen değişir (yerel yığında ölçüldü: ~60 sn ve ~0,1 sn).
- Gecikme düzeltmeleri (`LATENCY` anahtarları, `src/lib/sync/engine.ts`) sahte oynatıcıyla
  ölçüldü; gerçek iPhone ve YouTube'da `?debug=1` ile ölçülmeli. Daha sıkı sapma düzeltmesi (P3b)
  her düzeltme kısa bir yeniden arabelleğe alma demek olduğu için ölçülene kadar kapalı.
- Bazı videoların sahibi gömülü oynatmayı kapatır (YouTube hata 101/150); uygulama bunu söyler.
- Ücretsiz Supabase projesi 7 gün az kullanılırsa duraklatılır; o zaman giriş yapılamaz, panelden
  yeniden açmak gerekir.
- iOS, otomatik oynatmaya izin vermezse ilk oynatma için bir dokunuş gerekir.
- iOS arka plandaki sekmede videoyu durdurur; uygulamaya dönünce oda konumuna geri senkronlanır.
