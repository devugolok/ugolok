# Własny serwer

«Własny serwer» to nie druga kopia strony Ugoloka. Aplikacja zostaje ta sama. Wiadomości, pliki, połączenia i powiadomienia mogą iść na twoją maszynę.

Dwa teksty. Krótki mówi, co to jest. Długi mówi, jak stawia się serwer w tej wersji.

## Jeśli chcesz tylko zrozumieć

Ugoloka można używać przez oficjalne serwery albo postawić własny. Strona i aplikacja zostają te same. Na twojej maszynie działają usługi wiadomości, plików, połączeń i powiadomień.

Kod parowania wypisuje instalator na twoim serwerze. Wklejasz go w wersji, w której ten «własny serwer» już jest. Zwykłej aplikacji na ugolok.tech do tego nie otwieraj, póki pakiet nie wejdzie do wydania: oficjalne wydanie to nadal 0.0.47 i tego pakietu w nim nie ma. Interfejs zostaje ten sam. W tej wersji po sparowaniu wiadomości, pliki, połączenia i powiadomienia idą przez twój serwer. Aplikacja sama wpisuje adresy relay i plików. Sparowanie zrobione starszą wersją samo się nie przenosi: wklej kod jeszcze raz, gdy aplikacja i serwer są już tą wersją.

Pliki, które wyślesz po sparowaniu, leżą na dysku twojego serwera. Oficjalny magazyn Ugoloka zostaje: korzysta z niego oficjalny Ugolok.

Pod adresem twojego serwera nie ma osobnej strony Ugoloka. Błąd 404 albo strona, która nie jest Ugolokiem, jest zamierzony. Serwer nie jest zepsuty.

### Jeśli oficjalna strona przestanie się otwierać

Serwer trzyma wiadomości i pliki, które już przez niego idą. Aplikacja w przeglądarce nadal otwiera się z oficjalnej strony. Jeśli zablokują właśnie ją, wersja webowa może się nie otworzyć, nawet gdy twój serwer żyje. Już zainstalowana aplikacja w telefonie ma większą szansę: powłoka już jest u ciebie, a dane idą na twój serwer.

Trzymaj serwer na własnej domenie, nie jako poddomenę oficjalnej strony. Jeśli odetną całą strefę `ugolok.tech`, nazwy w rodzaju `something.ugolok.tech` mogą zniknąć razem z nią.

Z ludźmi, którzy też są podłączeni do tego serwera, rozmawiasz na nim. Żeby rozmawiać jak zwykle z ludźmi oficjalnego Ugoloka i innych serwerów, serwery muszą być połączone. To nazywa się federacją. Federacja nie zastępuje aplikacji, gdy strona się nie otwiera. Ta instalacja federacji nie włącza.

## Jeśli stawiasz serwer sam

Jest jedno polecenie. Wstawiasz w nie swoją domenę i publiczne IP. Skrypt nie wchodzi do panelu, w którym kupiono domenę, i sam nie tworzy rekordów DNS. Serwer wiadomości nie jest budowany na maszynie: ściągane są gotowe obrazy. Powiadomienia podnosi `agent/compose/setup-push.sh`: ntfy i twój most push, bez Google i bez webhooków.

### Co trzeba wcześniej

- Maszynę w internecie z publicznym IP (VPS). System Ubuntu albo Debian, amd64.
- Własną domenę, nie pod `ugolok.tech`.
- Dostęp do panelu, w którym kupiono tę domenę.
- Trzy nazwy na to IP: sama domena, `relay.<domena>` i `files.<domena>`.

Gołe IP nie zastępuje domeny. Certyfikat bezpiecznego połączenia jest wystawiany na nazwę. Goły adres dostaje certyfikat samopodpisany, a aplikacja, zwłaszcza na Androidzie, często odpowiada «Failed to fetch».

Serwer tylko z IP nie jest zrobiony. Potrzebna jest własna domena, nie ze strefy `ugolok.tech`.

Przed pakietami i przed obrazami instalator patrzy na maszynę. Jeśli MemTotal nie jest większy niż 512 MiB albo wolnego miejsca jest mniej niż 1859795 KiB, zatrzymuje się po rosyjsku i nic nie instaluje. 512 MiB to sufit jednego Blossom w próbie odbiorczej pliku 300 MiB, nie norma produktu i nie rozmiar wyspy. 1859795 KiB to suma z 05.12.2026: unikalne warstwy oficjalnych obrazów, Go 1.26.5, pakiety Dockera i kopia repozytorium. To rozmiar plików, nie obietnica, ile korespondencji się zmieści. Skrypt nie sprawdza liczby rdzeni.

### 1. Wpisz DNS

W panelu rejestratora utwórz trzy rekordy A. Wszystkie wskazują publiczne IP twojego VPS:

- sama domena, na przykład `example.com`;
- nazwa wiadomości, `relay.example.com`;
- nazwa plików, `files.example.com`.

Zamiast `example.com` wstaw swoją domenę. Nie rób nazwy na kopię strony: strony na serwerze nie ma.

Rekordy mają być DNS-only: szara chmura, bez proxy. Pomarańczowa chmura i inne proxy podmieniają adres. Nie wystarczy, że domena się rozwiązuje. Każda z trzech nazw musi odpowiadać publicznym IP twojego VPS, a nie adresem proxy.

Poczekaj, aż rekordy zaczną wskazywać serwer. Często to minuty, czasem godziny. Instalator sprawdza trzy nazwy, zanim poprosi o certyfikat. Jeśli choć jedna nie patrzy na podane IP, skrypt staje i pisze, jakie wiersze utworzyć. Certyfikat w tej chwili nie jest proszony. To samo polecenie uruchamiasz jeszcze raz, gdy DNS już patrzy tam, gdzie trzeba.

### 2. Uruchom instalację

Jeśli zapyta o hasło, to sudo na serwerze, nie hasło Ugoloka.

Jedno polecenie. Wstaw swoją domenę i publiczne IP:

```bash
echo 'Если спросит пароль — это sudo на сервере, не пароль Уголка.' && curl -fsSL https://raw.githubusercontent.com/devugolok/ugolok/dev/install-ugolok.sh | sudo bash -s -- --domain example.com --ip 203.0.113.10
```

Kod usług skrypt bierze z otwartego lustra `github.com/devugolok/ugolok`, gałąź `dev`. Strona Ugoloka na serwer nie jest stawiana.

Jeśli repozytorium już leży na maszynie, to samo robi `sudo ./agent/install.sh` z jego korzenia. Skrypt zapyta o domenę i IP, jeśli ich nie podałeś.

Dalej, czego nie było w poleceniu, skrypt pyta zwykłym tekstem:

- domena, którą kupiłeś, bez `https://`;
- publiczne IP z panelu VPS;
- klucz publiczny tego, kto stawia serwer. To długi klucz z Ugoloka: Profil, blok «Twój identyfikator». To nie hasło i nie fraza odzyskiwania. Tajnego klucza nie wpisuj. Pole można zostawić puste. Póki jest puste, kanał «Problemy i rozwiązania» się nie pojawi.

Skrypt sam dołoży brakujące programy, wśród nich Docker. Gotowe obrazy wiadomości i plików ściąga, a nie buduje. Potem setup-push podnosi powiadomienia. Na ekranie będzie kod parowania. Jeśli odjechał w górę, ten sam wiersz jest w dzienniku usługi:

```bash
journalctl -u ugolok-agent
```

Z zewnątrz agent jest na twojej domenie, port 443, ze zwykłym certyfikatem. Port 8443 słucha tylko wewnątrz serwera, dla proxy. W przeglądarce nie otwieraj `https://IP:8443` i nie przyjmuj ostrzeżenia o samopodpisanym certyfikacie. Jeśli otworzysz `https://example.com` i zobaczysz 404, tak ma być.

Jeśli zapora VPS jest włączona, dla połączeń otwórz `3478/tcp`, `3478/udp` i UDP `49152–65535`.

### 3. Podłącz aplikację

Nie otwieraj zwykłej aplikacji na ugolok.tech, póki ten pakiet nie wejdzie do wydania: tam jest nadal wersja 0.0.47. Potrzebna jest wersja, w której «własny serwer» już jest. Adresu swojego serwera jako strony nie otwieraj.

Ustawienia → Sieć → «Własny serwer». Wklej kod parowania i połącz.

Po sparowaniu aplikacja sama włącza relay do czytania i zapisu (`wss://relay.example.com`), robi aktywnym magazyn plików (`https://files.example.com`), prosi o połączenia swój TURN i rejestruje powiadomienia na `https://relay.example.com/push`. Tych adresów nie wpisujesz ręcznie. Jeśli serwer adresu nie podał, ekran pokaże, gdzie wkleić go ręcznie.

Odłączenie zabiera z list Sieć adresy relay i plików, które aplikacja dodała sama, i przywraca poprzedni serwer plików. Adres, który sam wcześniej wpisałeś na listę, zostaje. Ustawienia na samym serwerze się nie zmieniają.

### 4. Co dalej

Nowe wiadomości idą przez twój relay. Nowe pliki zapisują się na twoim serwerze. Połączenia tej wersji idą przez twój coturn. Powiadomienia o nowych wiadomościach idą przez twój most.

Jeśli oficjalna strona stanie się niedostępna, serwer pracuje dalej. Klient i tak musi się skądś otworzyć. Pewniejsza jest już zainstalowana aplikacja. Rozmowa z ludźmi oficjalnego Ugoloka i innych serwerów to federacja. Ta instalacja jej nie włącza i nie zastępuje aplikacji, gdy strona się nie otwiera.
