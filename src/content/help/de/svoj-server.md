# Eigener Server

„Eigener Server“ ist keine zweite Kopie der Ugolok-Website. Die App bleibt dieselbe. Nachrichten, Dateien, Anrufe und Benachrichtigungen können auf deine Maschine gehen.

Zwei Texte. Der kurze sagt, was das ist. Der lange sagt, wie du den Server in diesem Build aufsetzt.

## Wenn du nur verstehen willst

Ugolok läuft über die offiziellen Server oder über deinen eigenen. Website und App bleiben gleich. Auf deiner Maschine laufen die Dienste für Nachrichten, Dateien, Anrufe und Benachrichtigungen.

Den Pairing-Code druckt der Installer auf deinem Server. Du fügst ihn in einer Version ein, in der „Dein eigener Server“ schon da ist. Das gewöhnliche Programm auf ugolok.tech nimm dafür noch nicht: das offizielle Release ist noch 0.0.47, und dieses Paket ist darin nicht. Die Oberfläche bleibt dieselbe. In diesem Build gehen nach dem Koppeln Nachrichten, Dateien, Anrufe und Benachrichtigungen über deinen Server. Die App trägt die Adressen für Relay und Dateien selbst ein. Eine Kopplung aus einem älteren Build zieht nicht von allein um: den Code noch einmal einfügen, wenn App und Server dieser Build sind.

Dateien, die du nach dem Koppeln hochlädst, liegen auf der Platte deines Servers. Der offizielle Speicher von Ugolok bleibt: das offizielle Ugolok benutzt ihn weiter.

Unter der Adresse deines Servers gibt es keine eigene Ugolok-Website. Eine 404 oder eine Seite, die nicht Ugolok ist, ist so gedacht. Der Server ist nicht kaputt.

### Wenn die offizielle Website nicht erreichbar ist

Der Server behält Nachrichten und Dateien, die schon über ihn laufen. Die Browser-App öffnet sich weiter von der offiziellen Website. Wird genau die gesperrt, kann die Webversion zu bleiben, obwohl dein Server läuft. Eine schon installierte App auf dem Telefon hat bessere Chancen: die Hülle ist schon da, die Daten gehen zu deinem Server.

Halte den Server auf deiner eigenen Domain, nicht als Subdomain der offiziellen Website. Wird die ganze Zone `ugolok.tech` gesperrt, können Namen wie `something.ugolok.tech` mit ihr ausfallen.

Mit Menschen, die auch an diesem Server hängen, sprichst du dort. Der gewohnte Austausch mit Menschen auf dem offiziellen Ugolok und auf anderen Servern braucht eine Verbindung der Server. Das heißt Föderation. Föderation ersetzt die App nicht, wenn die Website nicht aufgeht. Diese Installation schaltet die Föderation nicht ein.

## Wenn du den Server selbst aufsetzt

Es gibt einen Befehl. Du setzt deine Domain und die öffentliche IP ein. Das Skript öffnet nicht das Panel, in dem die Domain gekauft wurde, und legt keine DNS-Einträge an. Der Nachrichtenserver wird auf der Maschine nicht gebaut: es werden fertige Images geladen. Benachrichtigungen startet `agent/compose/setup-push.sh`: ntfy und deine eigene Push-Brücke, ohne Google und ohne Webhooks.

### Was du vorher brauchst

- Einen Rechner im Internet mit öffentlicher IP (ein VPS). System Ubuntu oder Debian, amd64.
- Eine eigene Domain, nicht unter `ugolok.tech`.
- Zugang zum Panel, in dem die Domain gekauft wurde.
- Drei Namen auf diese IP: die Domain selbst, `relay.<Domain>` und `files.<Domain>`.

Eine nackte IP ersetzt keine Domain. Das Zertifikat für die sichere Verbindung wird auf einen Namen ausgestellt. Eine nackte Adresse bekommt ein selbstsigniertes Zertifikat, und die App, besonders auf Android, antwortet oft mit „Failed to fetch“.

Ein Server nur mit IP ist nicht umgesetzt. Es braucht eine eigene Domain, nicht aus der Zone `ugolok.tech`.

Vor den Paketen und vor den Images prüft der Installer die Maschine. Wenn MemTotal nicht über 512 MiB liegt oder weniger als 1859795 KiB frei sind, bricht er auf Russisch ab und installiert nichts. 512 MiB ist die Obergrenze eines einzelnen Blossom im Abnahmelauf mit einer Datei von 300 MiB, keine Produktnorm und nicht die Größe der Insel. 1859795 KiB ist die Summe vom 05.12.2026: eindeutige Schichten der offiziellen Images, Go 1.26.5, die Docker-Pakete und eine Kopie des Repositorys. Das ist die Größe der Dateien, kein Versprechen, wie viel Schriftwechsel hineinpasst. Die Zahl der Kerne prüft das Skript nicht.

### 1. DNS setzen

Im Panel des Registrars drei A-Einträge anlegen. Alle zeigen auf die öffentliche IP deines VPS:

- die Domain selbst, zum Beispiel `example.com`;
- der Name für Nachrichten, `relay.example.com`;
- der Name für Dateien, `files.example.com`.

Statt `example.com` deine Domain. Keinen Namen für eine Kopie der Website: die Website liegt nicht auf dem Server.

Die Einträge müssen DNS-only sein: graue Wolke, ohne Proxy. Eine orange Wolke oder ein anderer Proxy tauscht die Adresse aus. Es reicht nicht, dass die Domain auflöst. Jeder der drei Namen muss mit der öffentlichen IP deines VPS antworten, nicht mit einer Proxy-Adresse.

Warten, bis die Einträge auf den Server zeigen. Oft Minuten, manchmal Stunden. Der Installer prüft die drei Namen, bevor er ein Zertifikat anfordert. Zeigt einer nicht auf die angegebene IP, bleibt das Skript stehen und sagt, welche Zeilen anzulegen sind. Das Zertifikat wird dann nicht angefordert. Denselben Befehl noch einmal starten, wenn das DNS schon stimmt.

### 2. Installation starten

Fragt das System nach einem Passwort, ist das sudo auf dem Server, nicht ein Ugolok-Passwort.

Ein Befehl. Domain und öffentliche IP einsetzen:

```bash
echo 'Если спросит пароль — это sudo на сервере, не пароль Уголка.' && curl -fsSL https://raw.githubusercontent.com/devugolok/ugolok/dev/install-ugolok.sh | sudo bash -s -- --domain example.com --ip 203.0.113.10
```

Den Dienst-Code holt das Skript vom offenen Spiegel `github.com/devugolok/ugolok`, Zweig `dev`. Die Ugolok-Website wird nicht auf den Server gelegt.

Liegt das Repository schon auf der Maschine, macht `sudo ./agent/install.sh` aus dem Wurzelverzeichnis dasselbe. Das Skript fragt Domain und IP, wenn du sie nicht übergeben hast.

Danach fragt das Skript im Klartext, was in dem Befehl fehlte:

- die gekaufte Domain, ohne `https://`;
- die öffentliche IP aus dem VPS-Panel;
- den öffentlichen Schlüssel der Person, die den Server betreibt. Das ist der lange Schlüssel in Ugolok: Profil, Block „Dein Bezeichner“. Das ist kein Passwort und keine Wiederherstellungsphrase. Den geheimen Schlüssel nicht eingeben. Das Feld darf leer bleiben. Solange es leer ist, erscheint der Kanal „Probleme und Lösungen“ nicht.

Das Skript installiert fehlende Programme, darunter Docker. Fertige Images für Nachrichten und Dateien werden geladen, nicht gebaut. Danach startet setup-push die Benachrichtigungen. Auf dem Bildschirm steht ein Pairing-Code. Ist er nach oben gerutscht, steht dieselbe Zeile im Dienstprotokoll:

```bash
journalctl -u ugolok-agent
```

Von außen ist der Agent auf deiner Domain, Port 443, mit einem gewöhnlichen Zertifikat. Port 8443 hört nur innerhalb des Servers, für den Proxy. `https://IP:8443` im Browser nicht öffnen und keine Warnung über ein selbstsigniertes Zertifikat annehmen. Siehst du unter `https://example.com` eine 404, ist das so gedacht.

Ist die Firewall des VPS an, für Anrufe `3478/tcp`, `3478/udp` und UDP `49152–65535` öffnen.

### 3. Die App verbinden

Öffne nicht das gewöhnliche Programm auf ugolok.tech, solange dieses Paket nicht im Release ist: dort steht noch Version 0.0.47. Du brauchst eine Version, in der „Dein eigener Server“ schon da ist. Die Adresse deines Servers nicht als Website öffnen.

Einstellungen → Netz → „Eigener Server“. Den Pairing-Code einfügen und verbinden.

Nach dem Koppeln schaltet die App das Relay für Lesen und Schreiben ein (`wss://relay.example.com`), macht den Dateispeicher aktiv (`https://files.example.com`), holt Anrufe vom eigenen TURN und registriert Benachrichtigungen unter `https://relay.example.com/push`. Diese Adressen tippst du nicht von Hand. Schickt der Server eine Adresse nicht, zeigt der Bildschirm, wohin du sie setzen kannst.

Trennen nimmt die Relay- und Dateiadressen, die die App selbst hinzugefügt hat, aus den Netzlisten und holt den vorherigen Dateiserver zurück. Eine Adresse, die du vorher selbst eingetragen hast, bleibt. Die Einstellungen auf dem Server selbst ändern sich nicht.

### 4. Was danach passiert

Neue Nachrichten gehen über dein Relay. Neue Dateien liegen auf deinem Server. Anrufe dieses Builds gehen über dein coturn. Benachrichtigungen über neue Nachrichten gehen über deine Brücke.

Wird die offizielle Website unerreichbar, arbeitet der Server weiter. Der Client muss sich trotzdem irgendwo öffnen. Eine schon installierte App ist der sicherere Weg. Der Austausch mit Menschen auf dem offiziellen Ugolok und auf anderen Servern ist Föderation. Diese Installation schaltet sie nicht ein und ersetzt die App nicht, wenn die Website nicht aufgeht.
