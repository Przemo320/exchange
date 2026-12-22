# Exchange Rates 2.1 Free • Render i Neon

Strona, aplikacja Flutter i widżet Androida odczytują kursy z **https://exchangerates.passionateprogrammers.pl**. Jedna tabela zawiera 31 walut obcych i PLN. Tylko backend kontaktuje się z dostawcą kursów. Zmiana waluty, przeliczenie kwoty, otwarcie wykresu i przycisk „Odśwież” korzystają z zapisanych danych.

## Jeśli masz już serwer 2.0

1. Załóż konto [exchangerates.dev Free](https://exchangerates.dev/free-plan), potwierdź e-mail i skopiuj klucz z panelu. Wybierz Free bez karty.
2. W Render w zakładce **Environment** dodaj `EXCHANGERATES_API_KEY`. Zachowaj `DATABASE_URL` z bazy tego serwera. Nowa wersja ignoruje stare `OXR_APP_ID`. Klucza nie wklejaj do aplikacji, kodu ani repozytorium.
3. Wgraj zawartość ZIP do repozytorium serwera i wdróż aktualizację. Zachowaj domenę i działający harmonogram. Jeśli nie masz harmonogramu, włącz go według punktu 5. Nie musisz przebudowywać aplikacji 2.0.
4. Sprawdź [stan usługi](https://exchangerates.passionateprogrammers.pl/health). Pierwsza synchronizacja respektuje godzinę od ostatniej próby wcześniejszej wersji. Do tego czasu nowa wersja nie wystawia bieżącej tabeli z poprzedniego źródła. Archiwalne wykresy i alerty pozostają w tej samej bazie do końca okresu przechowywania. Jeśli chcesz zacząć z pustą historią, użyj osobnej bazy.

## 1. Przygotuj bazę

1. W [Neon](https://console.neon.tech) utwórz **osobny projekt Free** dla Exchange Rates. Dobierz region blisko serwera, np. Frankfurt. Nie kopiuj danych logowania z Pokera ani Casino.
2. Wybierz **Connect**, włącz **Connection pooling** i skopiuj pełny adres PostgreSQL z nazwą hosta zawierającą `-pooler`. Zachowaj parametry TLS.
3. Adres jest wartością `DATABASE_URL`. Wklej go wyłącznie w konfiguracji Render. Serwer utworzy tabele sam. Nie musisz uruchamiać skryptu SQL.

## 2. Wdróż serwer

W osobnym repozytorium GitHub umieść **zawartość rozpakowanego folderu serwera**. Na najwyższym poziomie muszą być `package.json`, `render.yaml`, `src/`, `public/`, `test/` i ukryty katalog `.github/workflows/`. Kod Fluttera jest oddzielnym projektem.

**Nowa usługa** — otwórz [Render](https://dashboard.render.com), wybierz **New → Blueprint**, wskaż repozytorium i uzupełnij `DATABASE_URL` oraz `EXCHANGERATES_API_KEY`. W drugim polu podaj klucz z [exchangerates.dev Free](https://exchangerates.dev/free-plan). Dołączony plik ustawia Node, plan Free, region Frankfurt, domenę i kontrolę działania. Wygeneruje też opcjonalny token administratora.

**Istniejąca usługa** — podłącz repozytorium do tej usługi i ustaw poniższe wartości. Jeśli używasz podfolderu repozytorium, ustaw Root Directory na folder z package.json.

| Pole w Render | Wartość |
| --- | --- |
| Runtime | Node |
| Build Command | `npm ci --omit=dev --ignore-scripts && npm test` |
| Start Command | `npm start` |
| Health Check Path | `/ping` |
| NODE_VERSION | `24` |
| DATABASE_URL | adres z Neon |
| EXCHANGERATES_API_KEY | klucz z panelu exchangerates.dev |
| ADMIN_TOKEN | opcjonalny długi losowy sekret do kontroli przez POST |
| ALERT_THRESHOLD_PCT | `1.0` |
| ALERT_COOLDOWN_MS | `21600000` |

Render ustawia PORT. Zmienne podaj bez zewnętrznych cudzysłowów. Stare `SELF_PING` i `FETCH_INTERVAL_MS` nie są wykorzystywane. Zmienna `FIREBASE_SERVICE_ACCOUNT` jest opcjonalna. Klient korzysta z lokalnych powiadomień i endpointu alertów, bez subskrypcji FCM w tle.

## 3. Kursy za 0 zł

Serwer używa wyłącznie **exchangerates.dev**. Nie łączy się z API NBP ani Open Exchange Rates. Dostawca sam dobiera źródła, w tym dane rynkowe i kursy banków centralnych. Bez klucza serwer nie pobiera kursów.

- Co 60 minut serwer pobiera jedną tabelę **Live** w USD. Dla każdej waluty wylicza wartość jednej jednostki w PLN. Liczba użytkowników nie zmienia częstotliwości.
- Dostawca nie zapewnia notowań Live dla wszystkich walut. Jeśli brakuje kodów, serwer pobiera w tym samym cyklu ich kursy dzienne **Latest** względem PLN jednym dodatkowym zapytaniem. W tabeli WWW zobaczysz podpis „Dzienny” i datę. W aplikacji 2.0 źródło zawiera listę uzupełnionych kodów. Czas `sourceAt` dotyczy części Live. Przy kursie dziennym sprawdź `dailyDate`.
- W ciągu 24 godzin serwer rozpoczyna najwyżej 24 synchronizacje. To zwykle 24, a maksymalnie 48 wywołań przy jednej wspólnej bazie. [Free](https://exchangerates.dev/pricing) obejmuje 1000 zapytań dziennie bez karty i pozwala używać kursów we własnej aplikacji z reklamami. [Warunki](https://exchangerates.dev/faqs) pozwalają przechowywać i wyświetlać kursy w aplikacji. Nie udostępniaj ich jako niezależnego źródła danych dla innych podmiotów, nie odsprzedawaj dostępu ani nie twórz konkurencyjnego API. Kursy są orientacyjne.
- Po błędzie klucza, 429, przerwanym połączeniu lub niepoprawnej tabeli serwer zachowuje ostatnią kompletną tabelę. Kolejna próba nastąpi po godzinie. Bez wcześniejszych danych zwraca HTTP 503. Flaga `stale` obejmuje też opóźnienie źródła Live. Po zmianie błędnego klucza nadal obowiązuje termin kolejnej próby.
- Testy w paczce używają lokalnych odpowiedzi zgodnych z dokumentacją. Sprawdzenie aktualnego pokrycia Live wymaga prawdziwego klucza. W `/health` pole `dailyDates` zawiera kody i daty uzupełnień. Pusty obiekt przy 32 kursach oznacza pełne pokrycie Live.

## 4. Podłącz domenę

1. W Render otwórz **Settings → Custom Domains**. Jeżeli domeny nie dodał Blueprint, dodaj `exchangerates.passionateprogrammers.pl`.
2. W strefie DNS `passionateprogrammers.pl` ustaw rekord **CNAME** dla nazwy **exchangerates**. Celem jest dokładna nazwa hosta Twojej usługi skopiowana z Render, np. `nazwa-uslugi.onrender.com`. Pomiń protokół i ścieżkę. Sprawdź ewentualne konflikty rekordów tylko dla tej subdomeny.
3. Kliknij **Verify** w Render i poczekaj na działający HTTPS. Aplikacja oraz widżet mają ten adres wpisany na stałe.

## 5. Włącz godzinowe sprawdzanie na Render Free

Darmowa usługa [zasypia po 15 minutach bez ruchu](https://render.com/docs/free). W uśpionym procesie zegar Node nie działa. Zastosuj **jeden** z poniższych sposobów.

- **GitHub Actions**. W repozytorium wybierz **Settings → Secrets and variables → Actions → Variables → New repository variable**. Nadaj zmiennej nazwę `FX_SCHEDULER` i wartość `true`. Włącz Actions i sprawdź obecność pliku `.github/workflows/hourly.yml` na głównej gałęzi. Po uruchomieniu domeny wybierz **Actions → Exchange Rates – godzinowe sprawdzenie → Run workflow**. Harmonogram o 17. minucie każdej godziny wybudza serwer i sprawdza jego odpowiedź. Nie przechowuje klucza API ani danych Neon. [GitHub](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#schedule) może opóźniać zadania lub w publicznym repozytorium wyłączyć je po 60 dniach bez aktywności. Uwzględnij limit minut swojego planu.
- **Zewnętrzny harmonogram**, np. [cron-job.org](https://cron-job.org/en/faq/). Ustaw GET na `https://exchangerates.passionateprogrammers.pl/ping` raz na godzinę, np. o minucie 17. Nie podawaj żadnego hasła. Pierwsze żądanie może przekroczyć czas oczekiwania usługi monitorującej. Wynik pobierania weryfikuj przez `/health`.
- **Stale działająca instancja Render**. Wystarczy wbudowany harmonogram. Zostaw `FX_SCHEDULER` wyłączone.

Gdy serwer się uruchamia, sprawdza termin ostatniej próby. Jeśli minęła godzina, aktualizuje kursy. W przeciwnym razie ustawia zegar na pozostały czas. Przy spóźnionym włączeniu nie odtwarza pominiętych godzin. Harmonogram na darmowym hostingu nie gwarantuje synchronizacji co do minuty. Render rozlicza godziny darmowych usług łącznie w obrębie workspace. Przy innych działających projektach sprawdź wykorzystanie limitu.

## 6. Sprawdź wdrożenie

Otwórz [stan serwera](https://exchangerates.passionateprogrammers.pl/health). Prawidłowy wynik ma `ok: true`, `database: "postgresql"`, `currencyCount: 32`, `fetchIntervalMs: 3600000`. Po pierwszym udanym pobraniu pola `provider` i `source` powinny wskazywać `exchangerates.dev`.

W zakładce **Serwer** widać datę notowania, czas pobrania i następny termin. Kilka odświeżeń strony w tej samej godzinie powinno pozostawić `lastAttemptAt` bez zmian. Po następnym cyklu zweryfikuj, że wzrosło również `lastFetchedAt`. Znaczniki czasu w API są podane w milisekundach od epoki Unix.

| Zapytanie | Wynik |
| --- | --- |
| `GET /ping` | Lekki test procesu bez zapytania do bazy |
| `GET /health` | Stan aktualizacji i konfiguracji, bez sekretów |
| `GET /api/rates` | Tabela. Pole mid oznacza liczbę PLN za jednostkę waluty. Pole stale sygnalizuje dane archiwalne. |
| `GET /api/history/EUR?base=USD&days=14` | Ostatnie dzienne notowania EUR w USD, maksymalnie 45 |
| `GET /api/history/EUR?base=PLN&interval=hourly` | Pomiary z ostatnich 24 godzin dostępnych w bazie |
| `GET /api/alerts?codes=EUR,USD&since=0` | Alerty wybranych walut wobec PLN |
| `POST /api/admin/fetch` | Opcjonalne sprawdzenie terminu, nagłówek `Authorization: Bearer <ADMIN_TOKEN>`. Nie omija blokady, także po restarcie. |

Zmiana 24 h i alerty wymagają tabeli tego samego dostawcy sprzed doby z tolerancją 30 minut. Do tego czasu wyświetla się kreska. Historia powstaje stopniowo. Kursy przechowywane są przez 45 dni, alerty przez 30 dni. Odczyt w aplikacji i na stronie działa bez konta. Ścieżki odczytu są dostępne przez internet i służą wyłącznie do obsługi Twoich klientów aplikacji. Nie publikuj ich jako samodzielnej usługi z kursami.

## Lokalnie

Node.js 24. W katalogu serwera uruchom poniższe polecenia. Bez `DATABASE_URL` lokalnie powstaje SQLite w `data/`. Na Render wymagany jest PostgreSQL. Zakładając wdrożenie na tej samej bazie Exchange Rates 1.0, nowa wersja zachowa historię i uzupełni schemat. Zmiana adresu bazy nie przenosi starych danych.

```sh
npm ci --ignore-scripts
npm test
npm start
```

Otwórz [localhost](http://localhost:3000). Testy używają odpowiedzi testowych i lokalnych baz. Dodatkowy test PostgreSQL uruchamia się po ustawieniu `TEST_DATABASE_URL` na pustą lokalną bazę o nazwie `exchange_test`. Nigdy nie używaj do testów bazy produkcyjnej.

## Dokumentacja

[Neon Free](https://neon.com/docs/introduction/plans) · [Render Blueprint](https://render.com/docs/blueprint-spec) · [DNS w Render](https://render.com/docs/configure-other-dns) · [Notowania Live](https://exchangerates.dev/docs/currency/live/) · [Kursy dzienne](https://exchangerates.dev/docs/currency/latest/) · [Warunki użytkowania](https://lavrox.com/legal/acceptable-use)

Strona korzysta z ikon i flag aplikacji oraz ujednoliconego ciemnego stylu (`#121212` / `#1e1e1e` / `#333333` / `#fed700`) z czcionką systemową (`system-ui`), spójnego z aplikacją Flutter oraz stronami River Poker i Casino.
