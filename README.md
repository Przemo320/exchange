# Exchange Rates Server

Serwer pośredniczący dla aplikacji **Exchange Rates**, który:
- pobiera kursy **raz na 1 godzinę** z darmowego API bez klucza **`open.er-api.com`** (wszystkie 32 waluty, z fallbackiem do **`api.frankfurter.dev`**),
- zapisuje historię i cache w **SQLite** (lokalnie, bez dodatkowych usług) albo **PostgreSQL / Neon** (`DATABASE_URL`),
- po każdej aktualizacji oblicza wahania **dla każdej waluty po stronie serwera** i tworzy alerty (`ALERT_THRESHOLD_PCT`, domyślnie `1.0%`, cooldown `6h`),
- wysyła powiadomienia **FCM push** na temat `currency_<KOD>` (np. `currency_EUR`, `currency_USD`), jeśli ustawiono `FIREBASE_SERVICE_ACCOUNT`,
- udostępnia REST API dla aplikacji mobilnej oraz lekki panel statusu pod `/`.

## Endpointy

| Ścieżka | Opis |
|---|---|
| `GET /` | Panel statusu, aktualna tabela kursów i ostatnie alerty |
| `GET /ping` | Lekki healthcheck dla Render (`OK`) |
| `GET /health` | Status serwera, źródło danych, czas ostatniego/kolejnego pobrania |
| `GET /api/rates` | Aktualne kursy (baza `PLN`) + zmiana `change24hPct` |
| `GET /api/history/:code?base=PLN&days=14` | Historia kursów krzyżowych (np. `/api/history/EUR?base=USD`) |
| `GET /api/alerts?codes=EUR,USD&since=0` | Wykryte duże wzrosty/spadki dla wybranych (ulubionych) walut |
| `POST /api/admin/fetch` | Ręczne odświeżenie (wymaga `Authorization: Bearer <ADMIN_TOKEN>`) |

## Uruchomienie lokalne

Wymaga Node.js 22.13+ (korzysta z wbudowanego `node:sqlite`).

```powershell
cd F:\Aplikacja\exchangerates-server
npm start
```

Testy:

```powershell
npm test
```

## Wdrożenie na Render + Neon

1. Utwórz Web Service na Render (Node 22 albo dołączony `Dockerfile`), ustaw `Health Check Path` na `/ping`.
2. Ustaw zmienne środowiskowe (wzór w `.env.example`):
   - `DATABASE_URL` — adres PostgreSQL (Neon, z `-pooler`)
   - `FETCH_INTERVAL_MS=3600000` (1 godzina = tylko 24 zapytania/dobę niezależnie od liczby użytkowników)
   - `ALERT_THRESHOLD_PCT=1.0` (próg dużego wzrostu/spadku w %)
   - `ALERT_COOLDOWN_MS=21600000` (6h przerwy przed kolejnym alertem dla tej samej waluty i kierunku)
   - `ADMIN_TOKEN` — własny tajny ciąg znaków (opcjonalnie, do ręcznego wymuszenia odświeżenia)
   - `FIREBASE_SERVICE_ACCOUNT` — opcjonalny JSON konta usługi Firebase do wysyłki pushów FCM w tle
3. Podłącz adres wdrożonego serwera w aplikacji Flutter:
   ```powershell
   flutter build apk --release --dart-define=EXCHANGE_SERVER_URL=https://twoj-serwer.onrender.com
   ```
   *(lub wpisz adres w stałej `kDefaultExchangeServerUrl` w `exchangerates/lib/currency_data.dart`).*

## Atrybucja danych

Zgodnie z wymogiem darmowego planu ExchangeRate-API serwer i aplikacja zawierają informację `Rates by ExchangeRate-API` (`https://www.exchangerate-api.com`).
