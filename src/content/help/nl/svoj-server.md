# Eigen server

«Eigen server» is geen tweede kopie van de Ugolok-site. De app blijft dezelfde. Berichten, bestanden, gesprekken en meldingen kunnen naar jouw machine gaan.

Er volgen twee teksten. De korte is voor wie alleen wil weten wat dit is. Die met stappen is voor wie de server zelf neerzet. De stappen beschrijven deze versie.

## Als je alleen nieuwsgierig bent

Ugolok kun je gebruiken via de officiële servers, of je zet er zelf een neer. De site en de app blijven dezelfde. Op jouw machine draaien de diensten waar berichten, bestanden, gesprekken en meldingen doorheen gaan.

De koppelcode drukt het installatieprogramma op jouw server af. Je plakt hem in een versie waarin deze «eigen server» er al in zit. Open de gewone app op ugolok.tech daar niet voor, tot dit pakket in een release zit: de officiële release is nog 0.0.47 en bevat dit pakket niet. De interface blijft dezelfde. In deze versie gaan berichten, bestanden, gesprekken en meldingen na het koppelen via jouw server. De app vult de adressen voor relay en bestanden zelf in. Een koppeling van een oudere versie verhuist niet vanzelf: plak de code opnieuw wanneer zowel de app als de server deze versie zijn.

Bestanden die je uploadt na het koppelen, liggen op de schijf van jouw server. De officiële bestandsopslag van Ugolok blijft: de officiële Ugolok gebruikt die nog.

Op het adres van jouw server staat geen aparte Ugolok-site. Een 404, of een pagina die geen Ugolok is, is de bedoeling. Het is geen storing.

### Als de officiële site onbereikbaar wordt

De server houdt de berichten en bestanden die al via hem lopen. De app in de browser opent nog steeds vanaf de officiële site. Als juist die site wordt geblokkeerd, kan de webversie niet opengaan, ook als jouw server leeft. Een app die al op de telefoon staat heeft een grotere kans: de schil staat al op het apparaat, en de gegevens gaan naar jouw server.

Houd de server op je eigen domein, niet als subdomein van de officiële site. Als de hele zone `ugolok.tech` wordt afgesneden, kunnen namen als `something.ugolok.tech` mee uitvallen.

Met mensen die ook op deze server zijn aangesloten, praat je daar. Om zoals gewoonlijk te praten met mensen op de officiële Ugolok en op andere van zulke servers, moeten de servers met elkaar verbonden zijn. Dat heet federatie. Federatie vervangt de app niet als de site niet opengaat. Deze installatie zet federatie niet aan.

## Als je de server zelf neerzet

Eén opdracht. Je zet je domein en het publieke IP erin. Het script opent niet het paneel waar het domein is gekocht en maakt geen DNS-records. De berichtenserver wordt niet op de machine gebouwd: er worden kant-en-klare images gedownload. Meldingen start `agent/compose/setup-push.sh`: ntfy en je eigen push-brug, zonder Google en zonder webhooks.

### Wat je vooraf nodig hebt

- Een computer op internet met een publiek IP (een VPS). Het systeem is Ubuntu of Debian, amd64: een gewone 64-bits server.
- Een eigen domein, niet onder `ugolok.tech`.
- Toegang tot het paneel waar dat domein is gekocht.
- Drie namen op dat IP: het domein zelf, `relay.<domein>` en `files.<domein>`.

Een kaal IP is geen vervanging voor een domein. Het certificaat voor een beveiligde verbinding wordt op een naam uitgegeven. Een kaal adres krijgt een zelfondertekend certificaat, en de app, vooral op Android, antwoordt vaak met «Failed to fetch».

Een server met alleen een IP is niet gemaakt. Je hebt een eigen domein nodig, niet in de zone `ugolok.tech`.

Vóór de pakketten en vóór de images kijkt het installatiescript naar de machine. Als MemTotal niet boven 512 MiB uitkomt of als er minder dan 1859795 KiB vrij is, stopt het in het Russisch en installeert het niets. 512 MiB is het plafond van één Blossom in de acceptatietest met een bestand van 300 MiB, geen productnorm en niet de grootte van het eiland. 1859795 KiB is de som van 05.12.2026: unieke lagen van de officiële images, Go 1.26.5, Docker-pakketten en een kopie van de repository. Dat is de grootte van de bestanden, geen belofte over hoeveel gesprek erin past. Het script controleert het aantal kernen niet.

### 1. Zet DNS

Maak in het paneel van de registrar drie A-records. Alle drie wijzen naar het publieke IP van je VPS:

- het domein zelf, bijvoorbeeld `example.com`;
- de naam voor berichten, `relay.example.com`;
- de naam voor bestanden, `files.example.com`.

Zet je eigen domein in de plaats van `example.com`. Maak geen extra naam voor een kopie van de site: de site staat niet op de server.

De records moeten DNS-only zijn: grijze wolk, zonder proxy. Een oranje wolk of een andere proxy verwisselt het adres. Het is niet genoeg dat het domein resolvet. Elk van de drie namen moet antwoorden met het publieke IP van je VPS, niet met een proxy-adres.

Wacht tot de records naar de server wijzen. Dat is vaak minuten, soms uren. Het installatieprogramma controleert de drie namen vóór het een certificaat vraagt. Wijst er minstens één niet naar het opgegeven IP, dan stopt het script en zegt het welke regels je moet maken. Het certificaat wordt dan nog niet aangevraagd. Dezelfde opdracht start je opnieuw wanneer DNS al de goede kant op wijst.

### 2. Start de installatie

Als er om een wachtwoord wordt gevraagd, is dat sudo op de server, niet een wachtwoord van Ugolok.

Eén opdracht. Zet je domein en publieke IP erin:

```bash
echo 'Если спросит пароль — это sudo на сервере, не пароль Уголка.' && curl -fsSL https://raw.githubusercontent.com/devugolok/ugolok/dev/install-ugolok.sh | sudo bash -s -- --domain example.com --ip 203.0.113.10
```

De code van de diensten haalt het script van de open mirror `github.com/devugolok/ugolok`, tak `dev`. De Ugolok-site wordt niet op de server gezet.

Staat de repository al op de machine, dan doet `sudo ./agent/install.sh` vanuit de wortel hetzelfde. Het script vraagt domein en IP als je die niet als argumenten meegaf.

Daarna vraagt het script in gewone tekst wat nog ontbrak in de opdracht:

- het domein dat je kocht, zonder `https://`;
- het publieke IP uit het VPS-paneel;
- de publieke sleutel van wie de server neerzet. Dat is de lange sleutel in Ugolok: Profiel, het blok «Jouw identificatie». Het is geen wachtwoord en geen herstelzin. De geheime sleutel mag je niet invoeren. Het veld mag leeg blijven en later worden ingevuld. Zolang het leeg is, verschijnt het kanaal «Problemen en oplossingen» niet.

Het script installeert zelf de ontbrekende programma’s, onder meer Docker. Kant-en-klare images voor berichten en bestanden downloadt het, het bouwt ze niet. Daarna start `setup-push` de meldingen. Op het scherm staat een koppelcode. Is die omhoog geschoven, dan staat dezelfde regel in het log van de dienst:

```bash
journalctl -u ugolok-agent
```

Van buiten is de agent bereikbaar op jouw domein, poort 443, met een gewoon certificaat. Poort 8443 luistert alleen binnen de server, voor de proxy. In de browser hoef je `https://IP:8443` niet te openen en een waarschuwing over een zelfondertekend certificaat niet te accepteren. Als je `https://example.com` opent en 404 ziet, is dat de bedoeling.

Staat de firewall op de VPS aan, open dan voor gesprekken `3478/tcp`, `3478/udp` en UDP `49152–65535`.

### 3. Koppel de app

Open de gewone app op ugolok.tech niet tot dit pakket in een release zit: daar staat nog versie 0.0.47. Je hebt een versie nodig waarin deze «eigen server» er al in zit. Het adres van je eigen server niet als site openen.

Instellingen → Netwerk → «Eigen server». Plak de koppelcode en druk op verbinden.

Na het koppelen zet de app zelf de relay aan voor lezen en schrijven (`wss://relay.example.com`), maakt de bestandsopslag actief (`https://files.example.com`), vraagt gesprekken bij de eigen TURN en registreert meldingen op `https://relay.example.com/push`. Deze adressen hoef je niet met de hand in te vullen. Stuurt de server een adres niet mee, dan laat het scherm zien waar je het zelf plakt.

Loskoppelen haalt de relay- en bestandsadressen die de app zelf heeft toegevoegd uit de Netwerklijsten en zet de vorige bestandsserver terug. Een adres dat je eerder zelf op de lijst zette, blijft. Instellingen op de server zelf veranderen niet.

### 4. Wat er daarna gebeurt

Nieuwe berichten gaan via jouw relay. Nieuwe bestanden worden op jouw server geschreven. Gesprekken van deze versie gaan via je eigen coturn. Meldingen van nieuwe berichten gaan via je eigen brug.

Wordt de officiële site onbereikbaar, dan blijft de server werken. De client moet nog wel ergens vandaan openen. Een al geïnstalleerde app is de veiligere weg. Praten met mensen op de officiële Ugolok en op andere servers is federatie. Deze installatie zet die niet aan, en ze vervangt de app niet als de site niet opengaat.
