# FOREX ENGINE PRO — pakiet przygotowania do podłączenia

Data przygotowania: 2026-12-17
Status: INTEGRATION CANDIDATE — NIE JEST AUTORYZOWANY DO HANDLU

## Cel
To jest odizolowana kopia źródłowa przygotowana do dalszej integracji AI CORE 1.6 z Live Execution. Oryginalne archiwa pozostają nietknięte. Nie wykonano połączenia z GitHub, Railway ani OANDA.

## Źródło i pochodzenie
- Bazowy kod: `FOREX_ENGINE_PRO_CLOSE_REMEDIATION_2026-12-09.zip`.
- AI CORE: `ai-core/package.json` wskazuje wersję 1.6.0.
- Pakiet zawiera poprawki zamknięć i adapter transakcyjny z prac z 9 grudnia.
- Nie znaleziono w dostępnej Bibliotece nowszego archiwum kodu FOREX ENGINE PRO niż 9 grudnia 2026. To ograniczenie źródeł, nie dowód, że wdrożony Railway ma tę samą wersję.

## Co już znajduje się w kopii
- AI CORE decision authority oraz read-only decision cycle.
- Strict command contract, dispatcher, durable command ledger i OANDA execution adapter.
- Live snapshot / authority / execution host adapters.
- OANDA close confirmation, close intent recovery, reconciliation runtime.
- PostgreSQL/SQLite transactional adapter.
- Ochrona fail-closed dla brakujących danych brokera w części legacy hosta.

## Krytyczne blokady przed jakimkolwiek podłączeniem
1. `index.js` nadal wywołuje legacy `strategy()` i `manageTrades()`. AI CORE nie jest jedynym decydentem.
2. `createLiveAIAuthority` i `createLiveExecutionHost` są modułami opt-in, a nie złożonym i uruchamianym composition root procesu.
3. Trwały close-intent/recovery runtime nie jest zamontowany w `index.js`; wymagane funkcje nie są eksportowane z `telemetry/index.js`.
4. Pełny, account-bound risk provider nie jest zweryfikowany na rzeczywistych metadanych instrumentów i świeżych kursach konwersji OANDA.
5. Nie potwierdzono dokładnego commitu wdrożonego na Railway ani zgodności kopii źródłowej z produkcją.
6. Nie przeprowadzono end-to-end OANDA Practice testu. Brak potwierdzenia partial fills, timeout/reconciliation, restart recovery, broker rejects i emergency handling.
7. Nie potwierdzono wiarygodnego pomiaru całego wolumenu Railway dla limitu 3 GB.

## Zasady bezpieczeństwa
- `OANDA_ENV` w istniejącym kodzie domyślnie wskazuje Practice, ale zmienna środowiskowa może wybrać Live. Nie wdrażać tej kopii.
- Nie włączaj `AI_CORE_LIVE_AUTHORITY_ENABLED`, `AI_CORE_EXECUTION_ENABLED` ani innych flag wykonawczych w środowisku produkcyjnym.
- Nie uruchamiaj migracji na produkcyjnej bazie.
- Nie umieszczaj kluczy OANDA, tokenów ani haseł w archiwum.
- Nie ponawiaj automatycznie niejednoznacznych zleceń. Status UNKNOWN wymaga reconciliation.
- W razie braku/nieświeżości snapshotu blokuj nowe wejścia; zarządzanie już otwartymi pozycjami musi pozostać objęte odrębnym, sprawdzonym protokołem ochronnym.

## Kolejność doprowadzenia do gotowości
A. Ustalić aktualny commit Railway i porównać go z tą kopią.
B. Zbudować jeden composition root: snapshot → jeden AI CORE runtime → strict command → dispatcher → OANDA adapter.
C. Przenieść decyzje wejścia/wyjścia/SL/TP do AI CORE; legacy logika może zostać tylko jako telemetria, nie jako fallback decyzyjny.
D. Podłączyć durable OPEN i CLOSE intents, broker transaction receipts, startup reconciliation i audyt.
E. Zweryfikować FX conversion, instrument metadata, margin, daily loss, drawdown i gross exposure na tych samych wersjonowanych snapshotach.
F. Uruchomić testy mockowane, potem pełny OANDA Practice lifecycle po osobnej zgodzie.
G. Sprawdzić telemetry, memory/knowledge writes, retencję i limit storage.
H. Dopiero po raporcie PASS przygotować oddzielny plan wdrożenia. Live trading wymaga osobnej zgody.

## Walidacja wykonana 17 grudnia 2026
- Zestaw `node --test ai-core/tests/*.test.js ai-core/tests/execution/*.test.js ai-core/tests/integrations/*.test.js ai-core/execution/tests/*.test.js`: **238 PASS / 3 FAIL**.
- Trzy niezaliczone testy to `live-close-integration`: Live nie używa jeszcze trwałego `commitTradeClose`, `telemetry/index.js` nie eksportuje funkcji close-intent wymaganych przez Live, a startup recovery nie jest uruchamiany przed główną pętlą.
- Testy jednostkowe i kontraktowe pozostałych modułów AI CORE / execution przeszły. Nie wykonano testu OANDA ani PostgreSQL/Railway.
- Nie należy interpretować 238 PASS jako testu całego systemu lub potwierdzenia gotowości handlowej.

## Wynik
Pakiet porządkuje i zachowuje istniejący kod jako kandydat integracyjny. Nie jest gotowym do uruchomienia botem ani zgodą na podłączenie rachunku. Obecny stan nie pozwala uczciwie oznaczyć AI CORE jako jedynego decydenta ani systemu jako Live-ready.
