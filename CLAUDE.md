@AGENTS.md

## Hata defteri
- Oturum başında `hata-defteri` skill'ini yükle ve işe uyan dersleri ara.
- Teslim/commit öncesi: `python3 <hata-defteri>/scripts/preflight.py src tests supabase` — HATA varsa commit etme.
- Çözülen her hatayı 5 soruyla (ne, kök neden, çözüm, önlem, dönüşüm) kaydet.

## Bu proje
- Senkron mantığı `src/lib/sync/engine.ts`; her değişiklikte `npm test` ve tercihen mutasyonla
  (bir kuralı bozup testin düştüğünü görerek) doğrula.
- Uçtan uca testler `npm run test:e2e` (test derlemesi, sahte YouTube + sahte arka uç).
  Zamanlamaya duyarlı testleri `--repeat-each` ile tekrar çalıştırmadan "kararlı" deme.
- RLS değişikliklerinde `npm run test:db` (yalnızca yerel, boş bir PostgreSQL'e karşı).
