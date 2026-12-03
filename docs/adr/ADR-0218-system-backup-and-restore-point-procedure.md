# ADR-0218: Procedura Kopii Zapasowej Całego Systemu i Punktu Przywracania (`restore-point-20261203`)

**Status:** Zaakceptowano i wdrożono  
**Data:** 2026-12-03  
**Obszar:** `scripts/backup-system-postgres.js`, `.gitignore`, punkt przywracania Git + kopia lokalna

## 1. Kontekst
Od sierpnia 2026 (`restore-point-20260807`, `db_backup_supabase.sql` z 2026-08-17) nie wykonywano pełnego punktu przywracania systemu obejmującego aktualny kod, konfigurację, zasoby statyczne oraz rozbudowaną bazę PostgreSQL/Supabase (**50 tabel** schematu `public`, **39 374 rekordy**, w tym `pgvector`, enumy, pola `jsonb`, tablice `_text` i ciężkie kolumny TOAST w `Product`). Dodatkowo host Windows nie posiadał lokalnie zainstalowanego klienta `pg_dump`.

## 2. Decyzja architektoniczna
1. **Ochrona `.gitignore`:** Wyczyszczono zaległe bajty `0x00` (NUL) w `.gitignore` i dodano regułę `backups/` obok `db_backup_*.sql` i `.env`, aby zablokować przypadkowe wypchnięcie danych produkcyjnych lub sekretów na GitHub.
2. **Skrypt wielokrotnego użytku [`scripts/backup-system-postgres.js`](../../scripts/backup-system-postgres.js):**
   - Działa na istniejącym `@prisma/client` bez doinstalowywania zewnętrznych zależności.
   - Pobiera metadane schematu, klucze główne, enumy, indeksy i sekwencje do `schema_snapshot.json`.
   - Strumieniuje pełny zrzut SQL (`INSERT ... ON CONFLICT DO NOTHING;` w transakcji z `SET session_replication_role = 'replica'`) oraz pliki per-tabela `tables/<Nazwa>.ndjson`.
   - Używa bezpiecznej paginacji po kluczu głównym i małych paczek (`20` dla tabel TOAST takich jak `Product` i `KnowledgeDocument`, `100` dla średnich, `500` dla pozostałych), eliminując timeouty oraz poprawnie serializując `vector`, `USER-DEFINED`, `jsonb`, `ARRAY`, `timestamptz`.
   - Weryfikuje zgodność liczby zrzuconych wierszy z `COUNT(*)` dla każdej z 50 tabel i zapisuje sumy kontrolne SHA-256 w `manifest.json`.
3. **Pełny punkt przywracania:**
   - Lokalny pakiet w `backups/restore-point-20261203/` (poza Git): zrzut SQL + NDJSON + `schema_snapshot.json` + `manifest.json`, pełny offline `git bundle` (`repo-full-20261203.bundle`), archiwum konfiguracji/zasobów (`config-and-assets-20261203.tar.gz`), `SHA256SUMS.txt` oraz `RESTORE_INSTRUCTIONS.md`.
   - Tag Git `restore-point-20261203` wypchnięty na `origin`.

## 3. Weryfikacja
- Zrzut bazy `scripts/backup-system-postgres.js`: **`50/50` tabel**, **`39 374 / 39 374` rekordów**, `integrityVerified: true`, `SQL = 3 627 538 161 B` (`~3.38 GiB`), `SHA-256 = df335f81de7dc26bcb768a5ee19f117a29a1e4405dd582d43a3f3dedad306dbe`.
- `git check-ignore -v backups/test.sql db_backup_20261203.sql .env`: wszystkie chronione ścieżki są ignorowane przez Git.
